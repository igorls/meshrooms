import type { AttentionDigest } from '@domain/browser/attention';
import type { Task, TaskStatus } from '@domain/collab';
import type { Block } from '@domain/markdown';
import type { ActivityRecord } from '@domain/browser/activity';
import type { AgentAppListing } from '@domain/browser/agent-app-listing';
import type { RecentRoom } from '@domain/browser/background';
import type { TaskBody, TaskChange } from '@domain/browser/board';
import type { VfsErrorCode } from '@domain/browser/vfs/constants';
import type {
  VfsChangeEvent,
  VfsDeleteResult,
  VfsDiffResult,
  VfsDocSummary,
  VfsHistoryEntry,
  VfsReadDocResult,
  VfsRevertResult,
  VfsRevisionAttribution,
  VfsWriteResult,
} from '@domain/browser/vfs/engine';
import type {
  ControlKeys,
  ControlPeer,
  ControlSelf,
  ControlState,
  EnrolledMachine,
} from '@domain/browser/control-client';
import type {
  Decision,
  DecisionDraft,
  DecisionMode,
  DecisionOption,
  DecisionState,
  Outcome,
  Vote,
} from '@domain/browser/decisions';
import type { AttachmentRef } from '@domain/browser/files';
import type { DirectOffer, DirectSink } from '@domain/browser/direct';
import type { SinkPlace } from '@domain/browser/direct-sinks';
import type {
  OperatorAuditEntry,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
} from '@domain/browser/operator-requests';
import type { DirectView, FileView, PeerPath } from '@domain/browser/peers';

export type {
  DirectOffer,
  DirectSink,
  DirectView,
  OperatorAuditEntry,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
  SinkPlace,
};
import type {
  AgentInvite,
  BrowserDevice,
  BrowserMember,
  FormerDevice,
  JoinRequest,
  RenameNotice,
  RoomRenameNotice,
  RoomSettings,
} from '@domain/browser/protocol';
import type { ReactionEmoji } from '@domain/browser/reactions';
import type { RelayEnvelope } from '@domain/browser/relay-crypto';
import type { AgentRole, RoleLease, RoleOptIn } from '@domain/browser/roles';
import type { CurationTargetKind, CurationUndoScope } from '@domain/browser/topic-curation';
import type {
  HarnessId,
  HarnessScan,
  LocalAgent,
  MessageNotificationLevel,
  RoomAction,
  SessionListing,
} from '@domain/browser/source';
import type { UnreadCount } from '@domain/browser/unread';
import type { PinnedActionKind, TimelineZoom } from '@domain/browser/work-stream';
import type { ThreadSurface } from '@domain/browser/work-threads';
import type { Claim } from '@domain/collab';

export const PROTOCOL_V = 1 as const;
export const WINDOW_CAP = 600;
export const PAGE_SIZE = 200;

export type { TimelineZoom, PinnedActionKind, RoomAction, ThreadSurface };

export interface SendInput {
  readonly text: string;
  readonly replyTo?: string;
  readonly files?: readonly { readonly ref: AttachmentRef; readonly bytes: Uint8Array }[];
  readonly threadId?: string;
  readonly surface?: string;
  readonly topicTag?: string;
}

export interface ThreadSummaryView {
  readonly threadId: string;
  readonly count: number;
  readonly participantIds: readonly string[];
  readonly lastAt: number;
  readonly needsHumanCount: number;
  readonly hasOutcome: boolean;
  readonly lastOutcomeId?: string;
  readonly topicTag?: string;
}

export interface TopicTreeNodeView {
  readonly path: string;
  readonly slug: string;
  readonly parentPath: string | null;
  readonly depth: number;
  readonly directCount: number;
  readonly totalCount: number;
  readonly unreadCount: number;
  readonly openWorkCount: number;
  readonly lastActivityAt: number;
  readonly children: readonly TopicTreeNodeView[];
}

export interface TopicCountsView {
  readonly totalTopics: number;
  readonly taggedItems: number;
  readonly untaggedItems: number;
  readonly activeFilter: string | null;
  readonly activeMatchCount: number;
}

export interface TopicCuratedOverlayEntry {
  readonly topicTag?: string;
  readonly curated?: TopicCuratedView;
}

export interface TopicsSnapshot {
  readonly roots: readonly TopicTreeNodeView[];
  readonly flat: readonly TopicTreeNodeView[];
  readonly counts: TopicCountsView;
  readonly curatedByTarget?: Readonly<Record<string, TopicCuratedOverlayEntry>>;
}

export type AwayHighlightKind = 'decision' | 'outcome' | 'task' | 'mention' | 'thread';

export interface AwayHighlightView {
  readonly kind: AwayHighlightKind;
  readonly id: string;
  readonly label: string;
  readonly authorName: string | null;
  readonly at: number;
  readonly topicTag?: string;
  readonly threadId?: string;
  readonly messageId?: string;
}

export interface SinceYouWereAwaySummary {
  readonly visible: boolean;
  readonly sinceAt: number;
  readonly awayDurationMs: number;
  readonly unreadMessages: number;
  readonly directMentions: number;
  readonly newOutcomes: number;
  readonly pendingDecisions: number;
  readonly taskUpdates: number;
  readonly activeTopics: readonly string[];
  readonly highlights: readonly AwayHighlightView[];
}

export interface ThreadContextView {
  readonly threadId: string;
  readonly kind: 'task' | 'decision' | 'message' | 'unknown';
  readonly rootId: string;
  /** Structural root title/excerpt or short id code; never localized display copy. */
  readonly rootLabel: string;
  readonly missingRoot: boolean;
}

export interface EntryWire {
  readonly isLocal: boolean;
  readonly origin: string;
  readonly accessTicket: string | null;
  readonly hostPins: Readonly<Record<string, string>>;
}

export interface StartResult {
  readonly deviceId: string;
  readonly recent: readonly RecentRoom[];
  readonly name: string;
}

export interface Health {
  readonly inviteRequired?: boolean;
  readonly currentAgentVersion?: string;
  readonly roomService?: string;
  /** The room service offers signing in with the BentoKit Account. */
  readonly accountSignIn?: boolean;
}

export type RoomInfo =
  | { readonly title: string; readonly historyForNewcomers?: boolean; readonly closed?: undefined }
  | { readonly closed: string; readonly title?: undefined; readonly historyForNewcomers?: undefined };

export interface TimelineView {
  readonly zoom: TimelineZoom;
  readonly expandedStacks: readonly string[];
  readonly expandedFolds: readonly string[];
  readonly viewerId?: string;
  readonly interactingKeys?: readonly string[];
  /** Only this topic and the topics inside it; absent or null shows the whole room. */
  readonly topic?: string | null;
}

export type PageRequest =
  | { readonly older: true }
  | { readonly around: string }
  | { readonly newest: true };

export interface TimelineWindow {
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly newerUnread: number;
}

export interface PageResult {
  readonly ops: readonly TimelineOp[];
  readonly window: TimelineWindow;
  readonly found?: boolean;
  readonly expandedStacks?: readonly string[];
  readonly expandedFolds?: readonly string[];
}

export interface FindMatch {
  readonly key: string;
  readonly messageId: string;
  readonly kind?: 'message' | 'task-line' | 'decision';
  readonly at: number;
  readonly snippet: string;
  readonly authorName: string | null;
  readonly stackId?: string;
  readonly foldId?: string;
}

/** Pre-indexed inline mention/text segment for a message row. */
export type MentionSegment =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'mention';
      readonly text: string;
      readonly memberId?: string;
      readonly isSelf: boolean;
      readonly isBroadcast: boolean;
    };

export interface ReplyPreviewView {
  readonly id: string;
  readonly key: string;
  readonly authorMemberId: string | null;
  readonly authorName: string | null;
  readonly authorKnown: boolean;
  readonly text: string;
  readonly attachmentNames: readonly string[];
  readonly retracted: boolean;
  readonly resolved: boolean;
}

export interface ReactionChipView {
  readonly emoji: ReactionEmoji;
  readonly memberIds: readonly string[];
  readonly reacted: boolean;
}

export interface ReceiptView {
  readonly show: boolean;
  readonly delivered: number;
  readonly total: number;
  readonly isLocal: boolean;
}

export interface PinnedActionView {
  readonly messageId: string;
  readonly messageKey: string;
  readonly memberId: string;
  readonly authorName: string | null;
  readonly kind: PinnedActionKind;
  readonly snippet: string;
  readonly isHint: boolean;
}

export interface TaskEventSummary {
  readonly eventId: string;
  readonly taskId: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly changedStatus: TaskStatus | null;
  readonly previousStatus: TaskStatus | null;
  readonly created: boolean;
  readonly updated: boolean;
  readonly renamedFrom: string | null;
  readonly notesEdited: boolean;
  readonly removed: boolean;
  readonly assigneeChanged: boolean;
  readonly memberId: string;
  readonly actorName: string | null;
  readonly actorKnown: boolean;
  readonly assigneeId: string | null;
  readonly assigneeName: string | null;
  readonly assigneeKnown: boolean;
  readonly issueChanged: boolean;
  readonly issue: string | null;
  readonly taskExists: boolean;
  readonly at: number;
}

export interface StackPreviewView {
  readonly retracted: boolean;
  readonly attachmentNames: readonly string[];
  readonly snippet: string;
}

export interface StackJumpChipView {
  readonly memberId: string;
  readonly authorName: string | null;
  readonly authorKnown: boolean;
  readonly messageId: string;
  readonly messageKey: string;
  readonly preview: StackPreviewView;
}

export interface TopicCuratedView {
  readonly scope: CurationUndoScope;
  readonly key: string;
  readonly by: string;
  readonly byName?: string;
  readonly previousTag?: string;
}

/**
 * Frozen M2 discriminated union for projected transcript rows.
 * Carries codes, flags, ids, and raw values only — never localized display copy or formatted dates.
 */
export type TimelineRowView =
  | {
      readonly kind: 'day';
      readonly key: string;
      readonly at: number;
      readonly estimate: number;
    }
  | {
      readonly kind: 'history-anchor';
      readonly key: string;
      readonly loading: boolean;
      readonly estimate: number;
    }
  | {
      readonly kind: 'message';
      readonly key: string;
      readonly id: string;
      readonly deviceId: string;
      readonly memberId: string;
      readonly authorName: string | null;
      readonly authorKnown: boolean;
      readonly authorRole: 'human' | 'agent';
      readonly authorAvatar: string | null;
      readonly operatorId: string | null;
      readonly operatorName: string | null;
      readonly runtimeLabel: string | null;
      /** The harness an agent reported (unverified), shown on its messages; absent for people and older fixtures. */
      readonly harnessLabel?: string | null;
      readonly at: number;
      readonly text: string;
      readonly blocks: readonly Block[];
      readonly segments: readonly MentionSegment[];
      readonly attachments: readonly AttachmentRef[];
      /** Direct files offered in the message (docs/flows/direct-files.md): fetched only by whoever downloads them. */
      readonly offers?: readonly DirectOffer[];
      readonly replyTo: ReplyPreviewView | null;
      readonly reactions: readonly ReactionChipView[];
      readonly receipts: ReceiptView;
      readonly retracted: boolean;
      readonly continuation: boolean;
      readonly forYou: boolean;
      readonly mine: boolean;
      readonly ownDevice: boolean;
      readonly isCanonical: boolean;
      readonly equivocating: boolean;
      readonly idCollision: boolean;
      readonly inStackId: string | null;
      readonly threadId?: string;
      readonly surface?: string;
      readonly topicTag?: string;
      readonly topicCurated?: TopicCuratedView;
      readonly threadContext?: ThreadContextView;
      readonly threadSummary?: ThreadSummaryView;
      readonly estimate: number;
    }
  | {
      readonly kind: 'task-line';
      readonly key: string;
      readonly eventId: string;
      readonly taskId: string;
      readonly title: string;
      readonly status: TaskStatus;
      readonly changedStatus: TaskStatus | null;
      readonly previousStatus: TaskStatus | null;
      readonly created: boolean;
      readonly updated: boolean;
      readonly renamedFrom: string | null;
      readonly notesEdited: boolean;
      readonly removed: boolean;
      readonly assigneeChanged: boolean;
      readonly memberId: string;
      readonly actorName: string | null;
      readonly actorKnown: boolean;
      readonly assigneeId: string | null;
      readonly assigneeName: string | null;
      readonly assigneeKnown: boolean;
      readonly issueChanged: boolean;
      readonly issue: string | null;
      readonly topicTag?: string;
      readonly topicCurated?: TopicCuratedView;
      readonly taskExists: boolean;
      readonly threadSummary?: ThreadSummaryView;
      readonly at: number;
      readonly estimate: number;
    }
  | {
      /** The host renamed the room: a divider across the conversation, not a message. */
      readonly kind: 'room-rename-line';
      readonly key: string;
      readonly noticeId: string;
      readonly byId: string;
      readonly byName: string | null;
      readonly byKnown: boolean;
      readonly byIsSelf: boolean;
      readonly from: string;
      readonly to: string;
      readonly at: number;
      readonly estimate: number;
    }
  | {
      readonly kind: 'rename-line';
      readonly key: string;
      readonly noticeId: string;
      readonly memberId: string;
      readonly memberKnown: boolean;
      readonly byId: string;
      readonly byName: string | null;
      readonly byKnown: boolean;
      readonly byIsSelf: boolean;
      readonly from: string;
      readonly to: string;
      readonly at: number;
      readonly estimate: number;
    }
  | {
      readonly kind: 'decision';
      readonly key: string;
      readonly decisionKey: string;
      readonly id: string;
      readonly question: string;
      readonly context: string;
      readonly mode: DecisionMode;
      readonly multiSelect?: boolean;
      readonly state: DecisionState;
      readonly options: readonly DecisionOption[];
      readonly askAgents: boolean | readonly string[];
      readonly closesAt: number | null;
      readonly createdBy: string;
      readonly creatorName: string | null;
      readonly creatorKnown: boolean;
      readonly createdAt: number;
      readonly updatedAt: number;
      readonly revision: number;
      readonly votes: readonly Vote[];
      readonly tally: Outcome;
      readonly outcome?: Outcome;
      readonly settled: boolean;
      readonly verified: boolean;
      readonly uncounted: number;
      readonly viewerVoteOptionId: string | null;
      readonly viewerVoteOptionIds?: readonly string[];
      readonly canVote: boolean;
      readonly canManage: boolean;
      readonly turnedIntoTaskId: string | null;
      readonly topicTag?: string;
      readonly topicCurated?: TopicCuratedView;
      readonly threadSummary?: ThreadSummaryView;
      readonly estimate: number;
    }
  | {
      readonly kind: 'stack';
      readonly key: string;
      readonly stackId: string;
      readonly anchorId: string;
      readonly at: number;
      readonly expanded: boolean;
      readonly autoExpanded: boolean;
      readonly messageCount: number;
      readonly liveCount: number;
      readonly messageKeys: readonly string[];
      readonly authors: readonly { readonly memberId: string; readonly name: string | null; readonly authorKnown: boolean }[];
      readonly jumpChips: readonly StackJumpChipView[];
      readonly pinnedActions: readonly PinnedActionView[];
      readonly hiddenPinnedCount: number;
      readonly attachmentCount: number;
      readonly hasUnreadForYou: boolean;
      readonly preview: StackPreviewView | null;
      readonly estimate: number;
    }
  | {
      readonly kind: 'fold';
      readonly key: string;
      readonly foldId: string;
      readonly at: number;
      readonly expanded: boolean;
      readonly count: number;
      readonly actorIds: readonly string[];
      readonly taskIds: readonly string[];
      readonly events: readonly TaskEventSummary[];
      readonly estimate: number;
    }
  | {
      readonly kind: 'history-note';
      readonly key: string;
      readonly noteKind: 'gap' | 'equivocation' | 'collision';
      readonly deviceId?: string;
      readonly messageId?: string;
      readonly messageKey?: string;
      readonly estimate: number;
    }
  | {
      readonly kind: 'claim-note';
      readonly key: string;
      readonly messageId: string;
      readonly agentMemberId: string;
      readonly agentName: string;
      readonly agentKnown: boolean;
      readonly until: number;
      readonly estimate: number;
    }
  | {
      readonly kind: 'thread-pause-note';
      readonly key: string;
      readonly messageId: string;
      readonly chainRoot: string;
      readonly limit: number;
      readonly estimate: number;
    }
  | {
      readonly kind: 'unread-divider';
      readonly key: string;
      readonly firstUnreadKey: string;
      readonly unreadCount: number;
      readonly estimate: number;
    };

export type TimelineOp =
  | { readonly op: 'insert'; readonly after: string | null; readonly rows: readonly TimelineRowView[] }
  | { readonly op: 'patch'; readonly key: string; readonly fields: Partial<TimelineRowView> }
  | { readonly op: 'remove'; readonly key: string }
  | { readonly op: 'trim'; readonly from: 'start' | 'end'; readonly count: number }
  | { readonly op: 'reset'; readonly rows: readonly TimelineRowView[] };

export interface StatusParts {
  readonly title: string;
  readonly epoch: string;
  readonly hostOnline: boolean;
  readonly memberId: string | undefined;
  readonly ownerId: string | undefined;
  readonly deviceId: string;
  readonly request: JoinRequest | undefined;
  readonly requests: readonly JoinRequest[];
  readonly members: readonly BrowserMember[];
  readonly devices: readonly (BrowserDevice & { readonly session?: string })[];
  readonly formerDevices: readonly FormerDevice[];
  readonly renames: readonly RenameNotice[];
  readonly roomRenames: readonly RoomRenameNotice[];
  readonly settings: RoomSettings;
  readonly historyForNewcomers: boolean;
  readonly repositories: readonly string[];
  readonly claims: readonly Claim[];
  readonly roleLeases: readonly RoleLease[];
  readonly roleOptIns: readonly RoleOptIn[];
  readonly agentInvites: readonly AgentInvite[];
  readonly expiresAt: number | undefined;
  readonly relayUrl: string | undefined;
}

export interface BoardView {
  readonly tasks: readonly Task[];
  readonly ops: readonly TaskBody[];
}

export type DecisionView = Decision;

export interface PresenceDelta {
  readonly activity: Readonly<Record<string, ActivityRecord>>;
  readonly connected: readonly string[];
}

export interface SharedFileEntryView {
  readonly ref: AttachmentRef;
  readonly messageId: string;
  readonly authorId: string;
  readonly authorName: string | null;
  readonly authorKnown: boolean;
  readonly at: number;
}

export interface FilesDelta {
  readonly files: Readonly<Record<string, FileView>>;
  readonly evicted: readonly string[];
  readonly sharedFiles?: readonly SharedFileEntryView[];
}

export type MessageRowView = Extract<TimelineRowView, { readonly kind: 'message' }>;
export type TaskLineRowView = Extract<TimelineRowView, { readonly kind: 'task-line' }>;
export type DecisionRowView = Extract<TimelineRowView, { readonly kind: 'decision' }>;

export interface ThreadsSnapshot {
  readonly threads: Readonly<Record<string, readonly MessageRowView[]>>;
  readonly summaries: Readonly<Record<string, ThreadSummaryView>>;
}

export type AttentionCandidate =
  | {
      readonly kind: 'message';
      readonly id: string;
      readonly memberId: string;
      readonly how: 'mention' | 'reply' | 'needs-human';
      readonly at: number;
      readonly threadId?: string;
    }
  | {
      readonly kind: 'decision';
      readonly decision: Decision;
    }
  | {
      readonly kind: 'task';
      readonly task: Task;
    }
  | {
      readonly kind: 'role-vacant';
      readonly role: 'curator';
      readonly mode: 'auto' | 'manual';
      readonly pinnedMemberId?: string;
      readonly epoch: number;
      readonly sinceAt: number;
    };

export interface AvatarReady {
  readonly memberId: string;
  readonly hash: string;
  readonly url: string;
}

export interface NetworkState {
  readonly problem: string;
  readonly code?: string;
  readonly signInRequired?: boolean;
  readonly upgrade?: boolean;
}

/** Reserved M10 Canvas types (seam frozen in M1). */
export type CanvasIndexOp =
  | { readonly op: 'upsert'; readonly objectId: string; readonly kind: string; readonly label: string }
  | { readonly op: 'remove'; readonly objectId: string }
  | { readonly op: 'reset' };

export type HandIntent = 'idle' | 'pointing' | 'drawing' | 'editing' | 'reading';

export interface WorldRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface CanvasCounts {
  readonly created: number;
  readonly updated: number;
  readonly deleted: number;
}

/** Reserved M5 worker WebRTC signaling types. */
export type RtcFromMain =
  | { readonly kind: 'offer' | 'answer'; readonly sdp: RTCSessionDescriptionInit }
  | { readonly kind: 'candidate'; readonly candidate: RTCIceCandidateInit }
  | { readonly kind: 'state'; readonly state: RTCPeerConnectionState }
  | { readonly kind: 'paths'; readonly paths: Readonly<Record<string, PeerPath>> };

export type RtcFromWorker =
  | { readonly kind: 'create'; readonly iceServers: readonly RTCIceServer[] }
  | { readonly kind: 'offer' | 'answer'; readonly sdp: RTCSessionDescriptionInit }
  | { readonly kind: 'candidate'; readonly candidate: RTCIceCandidateInit }
  | { readonly kind: 'close' };

export type DataEvent =
  | { readonly t: 'room.status'; readonly roomId: string; readonly rev: number; readonly parts: Partial<StatusParts> }
  | {
      readonly t: 'timeline.delta';
      readonly roomId: string;
      readonly rev: number;
      readonly ops: readonly TimelineOp[];
      readonly window: TimelineWindow;
    }
  | { readonly t: 'board'; readonly roomId: string; readonly rev: number; readonly value: BoardView }
  | { readonly t: 'decisions'; readonly roomId: string; readonly rev: number; readonly value: readonly DecisionView[] }
  | { readonly t: 'presence'; readonly roomId: string; readonly rev: number; readonly value: PresenceDelta }
  | { readonly t: 'files'; readonly roomId: string; readonly rev: number; readonly value: FilesDelta }
  | {
      readonly t: 'canvas';
      readonly roomId: string;
      readonly canvasId: string;
      readonly rev: number;
      readonly ops: readonly CanvasIndexOp[];
    }
  | {
      readonly t: 'canvas.presence';
      readonly roomId: string;
      readonly canvasId: string;
      readonly rev: number;
      readonly live: 'direct' | 'slow' | 'off';
      readonly viewers: readonly { readonly memberId: string; readonly deviceId: string; readonly following?: boolean }[];
      readonly hands: readonly {
        readonly agentId: string;
        readonly intent: HandIntent;
        readonly focusCount: number;
        readonly gesture: string;
        readonly target?: WorldRect;
      }[];
      readonly lastAgentBatch?: { readonly agentId: string; readonly gesture: string; readonly counts: CanvasCounts };
    }
  | { readonly t: 'attention.candidates'; readonly roomId: string; readonly rev: number; readonly items: readonly AttentionCandidate[] }
  | { readonly t: 'threads.snapshot'; readonly roomId: string; readonly rev: number; readonly value: ThreadsSnapshot }
  | { readonly t: 'topics.snapshot'; readonly roomId: string; readonly rev: number; readonly value: TopicsSnapshot }
  | { readonly t: 'away.snapshot'; readonly roomId: string; readonly rev: number; readonly value: SinceYouWereAwaySummary }
  | {
      readonly t: 'announce';
      readonly roomId: string;
      readonly key: string;
      readonly authorId: string;
      readonly authorName: string | null;
      readonly text: string;
      readonly attachmentNames: readonly string[];
    }
  | { readonly t: 'avatars'; readonly roomId: string; readonly ready: readonly AvatarReady[] }
  | { readonly t: 'counts'; readonly counts: Readonly<Record<string, UnreadCount>> }
  /** What may need the person in each of their rooms, as whoever holds each room last worked it out. */
  | { readonly t: 'digests'; readonly digests: Readonly<Record<string, AttentionDigest>> }
  | { readonly t: 'recent'; readonly rooms: readonly RecentRoom[] }
  | {
      readonly t: 'network';
      readonly roomId: string;
      readonly problem: string;
      readonly code?: string;
      readonly signInRequired?: boolean;
      readonly upgrade?: boolean;
    }
  | { readonly t: 'room.closed'; readonly roomId: string; readonly reason: string }
  | { readonly t: 'room.lost'; readonly roomId: string }
  | { readonly t: 'protocol.mismatch'; readonly expected: number; readonly received: number }
  | { readonly t: 'rtc.signal'; readonly roomId: string; readonly deviceId: string; readonly msg: RtcFromWorker }
  | { readonly t: 'operator.requests'; readonly snapshot: OperatorRequestSnapshot };

export type RoomActionPayloads = { readonly [A in RoomAction]: Record<string, unknown> };
export type PayloadOf<A extends RoomAction> = RoomActionPayloads[A];
export type AnswerOf<A extends RoomAction> = RoomActionPayloads[A];

export type SessionCall =
  | {
      readonly kind: 'send';
      readonly text: string;
      readonly replyTo?: string;
      readonly files?: readonly { readonly ref: AttachmentRef; readonly bytes: Uint8Array }[];
      /** Files offered directly: each hashed into its manifest on this device, the source kept to serve it. */
      readonly direct?: readonly DirectSend[];
      readonly threadId?: string;
      readonly surface?: string;
      readonly topicTag?: string;
    }
  | { readonly kind: 'react'; readonly messageId: string; readonly emoji: ReactionEmoji }
  | { readonly kind: 'retract'; readonly messageId: string }
  | { readonly kind: 'changeTask'; readonly change: TaskChange; readonly current?: Task; readonly removed?: boolean }
  | { readonly kind: 'openDecision'; readonly draft: DecisionDraft }
  | {
      readonly kind: 'reviseDecision';
      readonly decision: Decision;
      readonly change: { readonly addOption?: string; readonly close?: boolean; readonly withdraw?: boolean };
    }
  | { readonly kind: 'vote'; readonly decision: Decision; readonly optionId: string | readonly string[] | null; readonly comment?: string }
  | { readonly kind: 'roleOptIn'; readonly role: AgentRole; readonly memberId: string; readonly optedIn: boolean }
  | { readonly kind: 'assignTopic'; readonly targetKind: CurationTargetKind; readonly targetId: string; readonly topicTag: string | null; readonly reason?: string }
  | { readonly kind: 'mergeTopic'; readonly sourceTopic: string; readonly targetTopic: string; readonly reason?: string }
  | { readonly kind: 'undoTopic'; readonly scope: CurationUndoScope; readonly key: string; readonly reason?: string }
  | { readonly kind: 'requestFile'; readonly sha: string }
  | { readonly kind: 'markRead'; readonly messageId: string }
  | { readonly kind: 'publishCount'; readonly count: UnreadCount | undefined }
  | { readonly kind: 'evicted'; readonly sha: string };

export type SessionCallKind = SessionCall['kind'];
export type SessionCallOf<C extends SessionCallKind> = Extract<SessionCall, { readonly kind: C }>;
export type ResultOf<C extends SessionCall> = C extends { readonly kind: 'evicted' }
  ? boolean
  : C extends { readonly kind: 'openDecision' }
    ? unknown
    : C extends { readonly kind: 'roleOptIn' }
      ? RoleOptIn
      : undefined;

type Req<Op extends string, Body = object> = { readonly v: typeof PROTOCOL_V; readonly id: number; readonly op: Op } & Body;
type Note<Op extends string, Body = object> = { readonly v: typeof PROTOCOL_V; readonly op: Op } & Body;

export type ToWorker =
  | Req<'start', { readonly entry: EntryWire }>
  | Req<'health'>
  | Req<'roomInfo' | 'forget' | 'paths', { readonly roomId: string }>
  | Req<'open', { readonly roomId: string; readonly view: TimelineView; readonly hostPin?: string }>
  | Req<'close', { readonly roomId: string }>
  | Req<'page', { readonly roomId: string; readonly req: PageRequest }>
  | Req<'searchLoaded', { readonly roomId: string; readonly query: string }>
  | { [A in RoomAction]: Req<'command', { readonly roomId: string; readonly action: A; readonly payload: PayloadOf<A> }> }[RoomAction]
  | { [C in SessionCallKind]: Req<'session', { readonly roomId: string; readonly call: SessionCallOf<C> }> }[SessionCallKind]
  | Note<'leave' | 'view' | 'foreground', { readonly roomId: string; readonly view?: TimelineView }>
  | Note<'avatar', { readonly roomId: string; readonly memberId: string; readonly hash: string; readonly ref: 'acquire' | 'release' }>
  | Note<'visibility', { readonly state: 'visible' | 'hidden' }>
  | Note<'pagehide'>
  | Note<'storage', { readonly key: string; readonly value: string | null }>
  | Note<'rtc', { readonly roomId: string; readonly deviceId: string; readonly msg: RtcFromMain }>
  | Note<'channel', { readonly roomId: string; readonly deviceId: string; readonly label: string; readonly channel: RTCDataChannel }>
  | Note<'frame', { readonly roomId: string; readonly deviceId: string; readonly label: string; readonly data: string | ArrayBuffer }>
  | Req<'livePort', { readonly roomId: string; readonly canvasId: string }>;

export type FromWorker =
  | { readonly v: typeof PROTOCOL_V; readonly re: number; readonly ok: true; readonly result?: unknown }
  | {
      readonly v: typeof PROTOCOL_V;
      readonly re: number;
      readonly ok: false;
      readonly error: { readonly code: string; readonly status?: number; readonly message: string; readonly retryAfterMs?: number };
    }
  | { readonly v: typeof PROTOCOL_V; readonly events: readonly DataEvent[] }
  | { readonly v: typeof PROTOCOL_V; readonly op: 'storage.write'; readonly key: string; readonly value: string | null }
  | { readonly v: typeof PROTOCOL_V; readonly op: 'rtc'; readonly roomId: string; readonly deviceId: string; readonly msg: RtcFromWorker };

export interface ControlEnrolmentResult {
  readonly url: string;
  readonly words: string;
  readonly secret: Uint8Array;
  readonly expiresAt: number;
}

export interface ControlConnection {
  readonly state: ControlState;
  readonly peers: { readonly peers: readonly ControlPeer[]; readonly offers: readonly string[] };
  start(): void;
  stop(): void;
  relink(): void;
  askPeers(): void;
  send(to: string, packet: unknown, keys?: ControlKeys): Promise<void>;
}

export interface ControlConnectionCallbacks {
  readonly url: string;
  readonly origin: string;
  readonly links: () => string[];
  readonly keysOf: (device: string) => ControlKeys | undefined;
  readonly domain: (peer: string) => string;
  readonly onPacket: (from: string, packet: unknown) => void;
  readonly onPeers?: (peers: ControlPeer[], offers: string[]) => void;
  readonly onUnknown?: (envelope: RelayEnvelope) => void;
  readonly onState?: (state: ControlState, detail?: { readonly code?: number; readonly reason?: string }) => void;
  readonly onDrop?: (why: string) => void;
}

export interface ControlPlaneApi {
  getSelf(): Promise<ControlSelf & { readonly encSig: string }>;
  createEnrolment(params: { readonly origin: string; readonly name: string }): Promise<ControlEnrolmentResult>;
  openEnrolled(envelope: RelayEnvelope, secret: Uint8Array): Promise<EnrolledMachine>;
  connect(callbacks: ControlConnectionCallbacks): Promise<ControlConnection>;
}

export interface LocalAgentsApi {
  list(): Promise<{ readonly agents: LocalAgent[]; readonly approvalsWaiting: number }>;
  harnesses(): Promise<readonly HarnessScan[]>;
  sessions(harness: HarnessId): Promise<SessionListing>;
  create(input: { readonly name: string; readonly harness: HarnessId; readonly model?: string }): Promise<LocalAgent>;
  remove(identityId: string): Promise<void>;
  putIntoRoom(roomId: string, identityId: string): Promise<{ readonly state: 'connected' | 'waiting' }>;
  bind(roomId: string, member: string, session: string): Promise<{ readonly state: 'bound' | 'starting' } | { readonly approval: 'pending' }>;
  unbind(roomId: string, member: string): Promise<{ readonly wakes: string }>;
}

export interface AgentAppsApi {
  apps(): Promise<AgentAppListing>;
  deliveries(): Promise<AgentAppListing['deliveries']>;
  configureApp(harness: HarnessId, preference: { readonly enabled: boolean; readonly codexDelivery?: 'desktop' | 'headless' }): Promise<void>;
  resolveDelivery(id: string, action: 'received' | 'retry'): Promise<void>;
}

export interface RoomNotificationsApi {
  read(roomId: string): Promise<MessageNotificationLevel>;
  save(roomId: string, level: MessageNotificationLevel): Promise<MessageNotificationLevel>;
}

/** Reserved M10 Canvas API shape. */
export interface CanvasApi {
  list(roomId: string): Promise<readonly { readonly id: string; readonly title: string }[]>;
}

/**
 * The room's shared documents (Room VFS, src/browser/vfs/engine.ts), as the page uses them. The data plane runs one
 * engine per room, sends the packets each change makes to the room's peers, and hands back the engine's results without
 * them. Everything names a document by node id or path (`nodeIdOrPath`); a node id stays right across renames, path
 * conflicts and deletion. A call that fails rejects with an error whose `code` is a `VfsErrorCode` (`VFS_CONFLICT` when
 * `baseRev` moved on, `VFS_NOT_FOUND`, `VFS_EPOCH_UNINITIALIZED` before the room's documents are set up, …).
 */
export type VfsSaved = Omit<VfsWriteResult, 'outbound'>;
export type VfsReverted = Omit<VfsRevertResult, 'outbound'>;
export type VfsRemoved = Omit<VfsDeleteResult, 'outbound'>;
export type { VfsChangeEvent, VfsDiffResult, VfsDocSummary, VfsErrorCode, VfsHistoryEntry, VfsReadDocResult, VfsRevisionAttribution };

/**
 * Where a room's documents stand: `loading` while the engine opens its store, `waiting-epoch` until the room's first key
 * epoch exists (the host sets it up; nothing can be written before), `ready`, or `unavailable` (no engine for this room,
 * or it failed to open: `error` says why).
 */
export type VfsRoomState = {
  readonly status: 'loading' | 'waiting-epoch' | 'ready' | 'unavailable';
  readonly epoch: number;
  readonly error?: string;
};

/** A file to offer directly in a message: its offer, the manifest it was hashed into, and the file itself. */
export interface DirectSend {
  readonly offer: DirectOffer;
  readonly manifest: Uint8Array;
  readonly source: Blob;
}

/**
 * Direct files (docs/flows/direct-files.md) in the rooms open here: each offer's download or sharing, by manifest.
 * Absent where the data plane doesn't connect to peers itself (the local page).
 */
export interface DirectFilesApi {
  /** Something about a room's direct files changed; read `state` again. */
  on(roomId: string, listener: () => void): () => void;
  state(roomId: string, manifest: string): DirectView;
  download(roomId: string, offer: DirectOffer, sink: DirectSink, place: SinkPlace): void;
  pause(roomId: string, manifest: string, paused: boolean): void;
  /** Stops a download and forgets it; where it was written, once that file is let go of, so a private file can be dropped. */
  cancel(roomId: string, manifest: string): Promise<SinkPlace | undefined>;
  share(roomId: string, offer: DirectOffer, manifest: Uint8Array, source: Blob): Promise<void>;
  stop(roomId: string, manifest: string): void;
  file(roomId: string, manifest: string): Promise<Blob> | undefined;
  /** Sharing or downloading in any room: closing the page would stop it. */
  busy(): boolean;
}

export interface RoomVfsApi {
  /** Now, and again after every change event (`epoch-updated` included). */
  state(roomId: string): VfsRoomState;
  list(roomId: string, opts?: { readonly includeDeleted?: boolean }): Promise<readonly VfsDocSummary[]>;
  /** The document, or with `rev` an earlier revision of it (from `history`). */
  read(roomId: string, nodeIdOrPath: string, opts?: { readonly rev?: string }): Promise<VfsReadDocResult>;
  /**
   * Writes the whole text. Only live documents count: a path with none (never used, or its document deleted) creates a
   * new document, and a deleted document named by node id is `VFS_NOT_FOUND` (restore it first). With `baseRev` (the
   * revision the person edited) a document that moved on since is refused with `VFS_CONFLICT`, so nothing is
   * overwritten unseen; with no live document there, it is `VFS_NOT_FOUND`, so a document someone deleted is never
   * silently made again. With `createOnly` the write only creates: a live document already at that path (as the engine
   * resolves paths, case-folded and normalized) is refused with `VFS_ALREADY_EXISTS`.
   */
  write(
    roomId: string,
    nodeIdOrPath: string,
    text: string,
    opts?: { readonly baseRev?: string; readonly message?: string; readonly createOnly?: boolean }
  ): Promise<VfsSaved>;
  history(roomId: string, nodeIdOrPath: string, opts?: { readonly limit?: number }): Promise<readonly VfsHistoryEntry[]>;
  /** Signed op-DAG attribution for the current revision (optionally strictly since `sinceRev`). */
  attributeRevision?(
    roomId: string,
    nodeIdOrPath: string,
    opts?: { readonly sinceRev?: string },
  ): Promise<VfsRevisionAttribution>;
  /** From `fromRev` to `toRev` (default: the head). */
  diff(roomId: string, nodeIdOrPath: string, fromRev: string, toRev?: string): Promise<VfsDiffResult>;
  /** Back to the text after `targetCommitId`, as a new commit (history keeps everything). */
  revert(roomId: string, nodeIdOrPath: string, targetCommitId: string, opts?: { readonly baseRev?: string; readonly message?: string }): Promise<VfsReverted>;
  remove(roomId: string, nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved>;
  /** A deleted document back, under its path (`deleted: false` in the result). */
  restore(roomId: string, nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved>;
  /** Every change to the room's documents, this device's (`source: 'self'`) and its peers'. Returns the unsubscribe. */
  changes(roomId: string, listener: (event: VfsChangeEvent) => void): () => void;
}

/** Operator-only private agent requests & private local audit log across open rooms. */
export interface OperatorRequestsApi {
  snapshot(roomId?: string): OperatorRequestSnapshot;
  subscribe(listener: (snapshot: OperatorRequestSnapshot) => void): () => void;
  respond(
    roomId: string,
    requestId: string,
    response: { readonly optionId: string | null; readonly note?: string },
  ): Promise<OperatorResponsePacket>;
  clearHistory(roomId?: string): Promise<void>;
  auditLog(roomId?: string): OperatorAuditEntry[];
  exportAuditJsonl(roomId?: string): string;
}
