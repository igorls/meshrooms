import { assignmentWakes, authorWakes, mentionedIds, wakes, type Task } from '../collab';
import type { Message, Participant } from '../room';
import { COMPACT_AT, MAX_TASK_OPS, capLiveTasks, compactBoard, foldBoard, mayAddTask, taskBody, validTaskBody, withinRevisionJump, type TaskBody, type TaskChange, type TaskPacket, syncChunks } from './board';
import { DEFAULT_ROOM_SETTINGS, deviceId as deriveDeviceId, keyRotationDue, signerOf, verify, type BrowserDevice, type FormerDevice, type MessageVisibility, type RoomStatus } from './protocol';
import { forgetRemovedDesktopApp } from './desktop-join';
import { BrowserApi } from './client';
import { workspaceGate, workspaceView } from './roster-workspace';
import {
  COMPACT_DECISIONS_AT, MAX_DECISION_OPS, admissible, castVote, compactDecisions, decisionOpKey, nextVoteRevision, openDecision, reviseDecision, validDecisionBody, validVoteBody,
  type Decision, type DecisionBody, type DecisionPacket, type VoteBody,
} from './decisions';
import { DIRECT_CHANNEL_ID, DIRECT_CHANNEL_LABEL, DirectTransfers, LOW_WATER as DIRECT_LOW_WATER, Pieces, isDirectPacket, offerText, validManifest, validOffers, type BinaryChannel, type DirectOffer, type DirectSink, type DirectState } from './direct';
import { dropPrivate, placeFile, type SinkPlace } from './direct-sinks';
import { FileTransfers, IMAGE_TYPES, LOW_WATER, MAX_MESSAGE_ATTACHMENTS, attachmentText, autoFetchFiles, isFilePacket, isSha256, retainedFiles, shownText, validAttachments, type AttachmentRef, type TransferState } from './files';
import {
  COMPACT_REACTIONS_AT, MAX_PENDING_PER_MEMBER, MAX_PENDING_REACTIONS, MAX_REACTION_OPS, capReactions, compactReactions, currentRevision,
  foldReactions, isReactionEmoji, mayHoldPending, memberReacted, validReactionBody,
  type ReactionChip, type ReactionEmoji, type ReactionPacket,
} from './reactions';
import { addRetractions, applyRetractions, isRetracted, mayRetract, opKey, retractedStub, retractionSyncChunks, validRetractBody, type RetractBody, type RetractPacket } from './retractions';
import { FenceError, StorageError, decryptWithEncKey, identity, isPlainObject, read, readArray, readRecord, sign, update, type Fence } from './storage';
import { isActivityPacket, receiveActivity, validActivityPacket, type ActivityRecord } from './activity';
import { awaitingDelivery, MAX_STORED_MESSAGES, windowHistory } from './history';
import {
  analyzeHistory, buildHistoryHave, canonicalMessageKeys, HISTORY_ACCEPT_ENTRIES_BURST,
  HISTORY_ACCEPT_ENTRIES_PER_MINUTE, HISTORY_ROUND_TIMEOUT_MS, HISTORY_SERVE_BURST, HISTORY_SERVE_PER_MINUTE,
  historyChunks, isHistoryHavePacket, isHistoryPacket, MAX_HISTORY_ROUND_TIMEOUTS, MAX_HISTORY_ROUNDS,
  maxSeqByDevice, maxSeqForDevice, currentAudienceUntil, mayServeMessage, memberJoinedAt, mergeHistoryMessages, messageKey, nextAuthorSeq,
  PeerRateLimiter, RELAY_HISTORY_RETRY_MS, rosterSeen, selectHistoryEntries, validHistoryFields, type ServeOptions, withinSeqJump, type HistoryAnalysis, type HistoryCursor, type HistoryHavePacket, type HistoryPacket,
} from './history-sync';
import { domainError } from './errors';
type StateBoundary = typeof import('./state-boundary');
import {
  CANVAS_LIVE_CHANNEL_ID, CANVAS_LIVE_CHANNEL_LABEL, CONNECT_TIMEOUT_MS, FILE_CHANNEL_LABEL, IncomingGate, MAX_DATA_PACKET_CHARS, PACE_LOW_WATER, PRIMARY_CHANNEL_LABEL, Resync, SYNC_REQUEST, SendQueue,
  answerMatchesOffer, dedupeSignals, evaluatePeerHealth, isCanvasPacketKind, isCanvasVolatilePacketKind, isLiveOpenPeer, isSyncRequest, isUnknownOuterPacketKind, sdpIceUfrag,
  type PeerHealthState, type SyncRequest,
} from './pacer';
import { PEER_HELLO_TIMEOUT_MS, PeerHello, peerHelloKey } from './peer-hello';
import { QuotaDrops, ReceiveQuota, VFS_SERVE_BURST_UNITS, VFS_SERVE_UNITS_PER_MINUTE, VfsServeCostLimiter, type QuotaKind } from './quota';
import {
  bindingHolds, createdRoomKey, isLocalRemoval, MAX_LOCAL_ROSTER_HISTORY, NO_ROSTER_CLAIM, UNPUBLISHED_NOTICE_AFTER, packetSender, ROSTER_STALE_MS, rosterMemberView, TrustedDevices,
  exclusionsOf, NO_EXCLUSIONS, type Exclusions, type LocalRemoval, type MemberBinding, type RosterClaim,
} from './roster-trust';
import { HOST_PIN, JOIN_KEY, newJoinKey, roomLinkFragment, verifyJoinProof } from './join-proof';
import {
  canonicalJson, hashRosterBody, parseHostPin, type DeviceCapability,
  type DecryptedRelayEnvelope, type RelayEnvelope, type RelayLane, type RosterEntry, type SignedRoster,
} from './relay-crypto';
import { pinRelayUrl, RelayClient, type RelayClientOptions, type SendPacketOptions } from './relay-client';
import { RelayReplayGuard } from './relay-replay';
import { VFS_PROTOCOL_VERSION, VfsError } from './vfs/constants';
import { utf8Bytes } from './vfs/envelope';
import {
  VFS_RELAY_SEND_OPTS, assertVfsRelaySafeOptions, isVfsHavePacket, isVfsKeyEpochPacket,
  isVfsKeyGrantPacket, isVfsKeyWrapPacket, isVfsOpsPacket, isVfsPacketKind, isVfsRecordPacket,
  vfsPacketRelayLane,
  type VfsHavePacket, type VfsOpsPacket, type VfsPacket,
} from './vfs/wire';
import { paddedRelayWireBytes, VfsRelayBudget, VfsSyncTracker, type VfsRelayBudgetLane } from './vfs/pacing';
import type { VfsRoomEngine, VfsSignerInfo, VfsSignerLookup } from './vfs/engine';
const isVfsRejection = (err: unknown): boolean =>
  err instanceof VfsError || (err instanceof Error && (err as { code?: unknown }).code === 'VFS_UNAUTHORIZED');
import { loadReadPosition, mentionable, mentionsMember } from './unread';
import { validateThreadFields, type SendThreadOptions } from './work-threads';
import { isValidTopicTag } from './work-topics';
import type { CurationTargetKind, CurationUndoScope, TopicCurationOpBody, TopicCurationPacket, TopicCurationState } from './topic-curation';
import type { AuditRoomInput } from './audit-trail';
import type {
  OperatorAuditEntry,
  OperatorRequestAnyPacket,
  OperatorRequestCancelPacket,
  OperatorRequestCancelReason,
  OperatorRequestDraft,
  OperatorRequestPacket,
  OperatorRequestSnapshot,
  OperatorRequestStore,
  OperatorResponsePacket,
} from './operator-requests';

type OperatorRequestsMod = typeof import('./operator-requests');
type RosterCheckMod = typeof import('./roster-check');
type RosterPublishMod = typeof import('./roster-publish');
type RosterGossipMod = typeof import('./roster-gossip');
type RosterCheck = import('./roster-publish').RosterCheck;
type Admission = import('./roster-publish').Admission;
const isOperatorRequestOuterKind = (kind: unknown): boolean =>
  kind === 'operator-request' || kind === 'operator-response' || kind === 'operator-request-cancel';

export type { SendThreadOptions };

/** `replyTo`, `attachments`, `visibility`, `seq`, `audienceUntil`, `audienceRoster`, `threadId`, `surface` and `topicTag` are optional so older browsers keep verifying and storing these packets. */
type MessageBody = {
  kind: 'message'; roomId: string; id: string; deviceId: string; memberId: string; text: string; at: number;
  replyTo?: string; attachments?: AttachmentRef[]; visibility?: MessageVisibility; seq?: number; audienceUntil?: number; audienceRoster?: number;
  threadId?: string; surface?: string; topicTag?: string;
  /** Direct files (docs/flows/direct-files.md): offered, fetched only on request. Older devices ignore the field. */
  offers?: DirectOffer[];
};
const isId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
type ReceiptBody = { kind: 'receipt'; roomId: string; id: string; deviceId: string };
type Packet = { body: MessageBody | ReceiptBody | TaskPacket['body'] | DecisionBody | VoteBody | ReactionPacket['body'] | RetractBody | TopicCurationOpBody; signature: string };
export type SavedMessage = { packet: Packet & { body: MessageBody }; targets: string[]; receipts: string[]; retracted?: true; receivedAt?: number; replicated?: true };

/**
 * A room as `src/collab.ts`'s wake rules read it: this browser's messages, members and settings. Relay wake targets and the
 * room's "agents paused" notices both read it, so the page shows the same loop guard the wakes obey.
 */
export function roomViewOf(status: Pick<RoomStatus, 'members' | 'settings' | 'claims'>, messages: SavedMessage[]) {
  const participants: Participant[] = (status.members ?? []).map(m => ({
    id: m.id, name: m.name, role: m.role ?? 'human', state: 'remote', detail: '',
    ...(m.operatorId ? { operatorId: m.operatorId } : {}),
  }));
  const floor = status.settings?.floor ?? 'humans-first';
  const agentAssignmentsWake = !!status.settings?.agentAssignmentsWake;
  const agentLoopGuard = status.settings?.agentLoopGuard;
  const canonicalKeys = canonicalMessageKeys(messages);
  const history: Message[] = messages.map(({ packet: { body }, retracted }) => {
    const author = participants.find(p => p.id === body.memberId);
    const text = retracted ? 'Message deleted' : shownText(body);
    const mentions = mentionedIds(text, participants);
    const collidingCopy = canonicalKeys.get(body.id) !== messageKey(body.deviceId, body.id);
    return {
      id: body.id, authorId: body.memberId, author: author?.name ?? 'Former member', role: author?.role ?? 'human',
      text, time: new Date(body.at).toISOString(), deviceId: body.deviceId,
      ...(collidingCopy ? { collidingCopy: true as const } : {}),
      ...(retracted ? { deleted: true } : {}),
      ...(body.replyTo ? { replyTo: body.replyTo } : {}),
      ...(body.threadId ? { threadId: body.threadId } : {}),
      ...(body.surface ? { surface: body.surface } : {}),
      ...(body.topicTag ? { topicTag: body.topicTag } : {}),
      ...(mentions.length ? { mentions } : {}),
    };
  });
  return { floor, agentAssignmentsWake, ...(agentLoopGuard ? { agentLoopGuard } : {}), participants, messages: history, claims: status.claims ?? [] };
}
/**
 * `sent`: when each outbox message was last sent on this connection, so an unconfirmed one isn't resent every tick.
 * `queue` paces this device's board, decisions and reactions onto the channel; `resync` answers the peer's requests for them.
 */
type Peer = {
  pc: RTCPeerConnection; session: string; channel?: RTCDataChannel; fileChannel?: RTCDataChannel;
  /** The pre-negotiated binary channel for direct files, and whether the peer said it takes them. */
  directChannel?: RTCDataChannel; direct?: boolean;
  /** Negotiated unreliable binary channel (`meshrooms-canvas-live-v1`, id 1001) created ONLY when `canvasHook` is attached. */
  canvasLiveChannel?: RTCDataChannel;
  /** Verified canvas capability advertised by this peer's `canvas-live-hello` (`01` §6.2, `02` §4.3). */
  canvasCapable?: boolean; canvasLiveCapable?: boolean; canvasSchema?: number;
  started: number; unhealthySince?: number; openedOnce?: boolean; offerSent?: boolean;
  iceKey?: string; remoteUfrag?: string;
  sent: Map<string, number>; queue?: SendQueue; resync: Resync;
  /**
   * The connection's hello (peer-hello.ts). Until it binds, `channel` and `fileChannel` stay unset, so nothing here sends
   * on the connection or takes from it; `bindPrimary` and `bindFiles` set them once it does. `helloChannel` is the
   * primary channel meanwhile, read only for the connection's health.
   */
  hello?: PeerHello; bound?: boolean; bindPrimary?: () => void; bindFiles?: () => void; helloChannel?: RTCDataChannel;
};

/** Optional Canvas protocol seam attached lazily by Canvas-capable rooms (`01` §6.2, `02` §4.3). */
export type CanvasPeerHook = {
  /** Verifies an inbound `canvas-live-hello` packet. */
  onHello: (
    peerId: string,
    packet: unknown,
    meta: { fromRelay: boolean; publicKey: string; localFp?: string; remoteFp?: string },
  ) => Promise<void> | void;
  /** Handles any other `canvas-*` packet once the peer is authenticated. */
  onPacket: (peerId: string, memberId: string, packet: unknown, fromRelay: boolean) => Promise<void> | void;
  /** Handles an inbound binary live cursor/presence frame from the unreliable `meshrooms-canvas-live-v1` DataChannel. */
  onLiveFrame?: (peerId: string, memberId: string, frame: ArrayBuffer) => void;
  /** Invoked when a peer primary channel opens while the canvas hook is attached. */
  onPeerConnected?: (peerId: string) => void;
  /** Invoked when a peer connection closes so live cursor sessions for that peer clear immediately. */
  onPeerDisconnected?: (peerId: string) => void;
  /** Invoked when a passive guest acknowledges Canvas support without waking full Canvas. */
  onPeerCapable?: (peerId: string) => void;
};

const extractSdpFp = (sdp: string | undefined): string | undefined =>
  typeof sdp === 'string' ? /(?:^|\r?\n)a=fingerprint:([^\r\n]+)/i.exec(sdp)?.[1]?.trim().toLowerCase() : undefined;
/** An unconfirmed message is sent to a WebRTC peer again after this long. */
const RESEND_MS = 5000;
/** Relay resends back off per message & target: 5 s -> 30 s -> 5 min (C17). */
export const RELAY_RESEND_BACKOFF_MS = [5_000, 30_000, 300_000] as const;
/** Unanswered WebRTC offers back off per remote device session so relay-only peers don't loop `POST /api/lobby`. */
export const WEBRTC_OFFER_BACKOFF_MS = [30_000, 120_000, 300_000, 600_000] as const;
/** Buffered write interval for lite background rooms. */
export const LITE_BUFFER_FLUSH_MS = 10_000;
/** How long an active peer file pull keeps WebRTC open in lite background mode when idle. */
const FILE_PULL_GRACE_MS = 30_000;
/** A direct download kept across reloads: the offer, where it is written, the pieces committed, and its manifest. */
type DirectRecord = { offer: DirectOffer; place: SinkPlace; bits: Uint8Array; manifest?: Uint8Array };
const isDirectRecord = (v: unknown, key: string): v is DirectRecord => isPlainObject(v) && validOffers([v.offer]) && (v.offer as DirectOffer).manifest === key
  && v.bits instanceof Uint8Array && isPlainObject(v.place) && (v.manifest === undefined || v.manifest instanceof Uint8Array);
/** What the page shows for a direct file here. `resumable`: saved from an earlier visit, waiting for Resume. */
export type DirectView = {
  download?: DirectState | { state: 'resumable'; received: number; size: number; speed: number; sources: number; reason?: string };
  sharing?: { uploads: number }; place?: SinkPlace;
};
/** A manifest, fetched and served like an attachment of the message that offers it. */
const manifestRefOf = (offer: DirectOffer): AttachmentRef => ({ id: offer.id, name: 'manifest', type: 'application/octet-stream', size: offer.pieces * 32, sha256: offer.manifest });
/** Online hosts periodically re-sign the roster so cold cloud senders have fresh host-authenticated membership. */
export const ROSTER_REFRESH_MS = 5 * 60_000;
/** A file of this room as this browser sees it: a blob URL once verified and stored, else how fetching goes. */
export type FileView = { url?: string; type?: string; transfer?: TransferState };
/** Stored files by hash, with the type sniffed from their bytes. */
type FileIndex = Record<string, { size: number; type: string }>;
/** Out-of-order reactions whose message hasn't arrived within this window are evicted as stale. */
export const PENDING_REACTION_TTL_MS = 5 * 60_000;
/** Max concurrent out-of-transaction `vfs-have` serve tasks across all peers (B1). */
const VFS_SERVE_MAX_CONCURRENT = 4;
/** Bounded outbound relay backlog for VFS frames paused by `VfsRelayBudget` or chat priority. */
const VFS_RELAY_QUEUE_MAX = 128;
/** Minimum interval between periodic relay `vfs-have` probes to the same peer. */
const VFS_RELAY_RETRY_MS = 15_000;
/** Bounded cooldown before retrying a paused relay-only peer so it never stalls at `nextRetryAt = Infinity` (M1). */
const VFS_PAUSED_RETRY_BASE_MS = 30_000;
const VFS_PAUSED_RETRY_MAX_MS = 120_000;
/** TTL for matching inbound `vfs-ops` pages against outbound `vfs-have` probes (R2-B1). */
const VFS_PENDING_HAVE_TTL_MS = 60_000;
/** Initial backoff interval between active `vfs-have` key-grant probes to the same human peer (doubles up to 5 min). */
const VFS_KEY_PROBE_BASE_MS = 10_000;
const VFS_KEY_PROBE_MAX_MS = 300_000;
/** Short TTL for reusing recently minted on-demand `vfs-key-grant` packets per (device, encVersion, roster, epochs). */
const VFS_GRANT_CACHE_TTL_MS = 60_000;
const VFS_GRANT_CACHE_MAX = 64;
/** High-priority VFS control/sync packets prioritized ahead of `vfs-record` bursts on the relay. */
const isVfsControlPacket = (packet: VfsPacket): boolean =>
  packet.kind === 'vfs-key-epoch'
  || packet.kind === 'vfs-key-wrap'
  || packet.kind === 'vfs-key-grant'
  || packet.kind === 'vfs-have'
  || packet.kind === 'vfs-ops';
/** Priority rank inside `vfsRelayControlQueue`: key frames (0) > `vfs-ops` (1) > `vfs-have` (2). */
const vfsControlPriority = (packet: VfsPacket): 0 | 1 | 2 =>
  packet.kind === 'vfs-key-epoch' || packet.kind === 'vfs-key-wrap' || packet.kind === 'vfs-key-grant'
    ? 0
    : packet.kind === 'vfs-ops'
      ? 1
      : 2;
/** Hard caps for pre-attach lazy VFS frame buffers (never unbounded under flood). */
const VFS_BUFFERED_KEY_MAX_FRAMES = 64;
const VFS_BUFFERED_KEY_MAX_BYTES = 262_144;
const VFS_BUFFERED_DATA_MAX_FRAMES = 64;

/**
 * Estimates post-padding sealed `RelayEnvelope` wire bytes for `VfsRelayBudget` accounting (M4),
 * delegating to `paddedRelayWireBytes` in `src/browser/vfs/pacing.ts` as the single source of truth.
 */
export function estimatePaddedRelayWireBytes(packet: unknown, recipientCount = 1): number {
  return paddedRelayWireBytes(utf8Bytes(JSON.stringify(packet)).byteLength, recipientCount);
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string');
const isAttachmentRefShape = (value: unknown): value is AttachmentRef =>
  isPlainObject(value) && typeof value.id === 'string' && typeof value.name === 'string'
  && typeof value.type === 'string' && typeof value.size === 'number' && Number.isFinite(value.size)
  && typeof value.sha256 === 'string';
function isSavedMessage(value: unknown, roomId: string): value is SavedMessage {
  if (!isPlainObject(value) || !isPlainObject(value.packet) || typeof value.packet.signature !== 'string') return false;
  const b = value.packet.body;
  if (!isPlainObject(b) || b.kind !== 'message' || b.roomId !== roomId) return false;
  if (typeof b.id !== 'string' || typeof b.deviceId !== 'string' || typeof b.memberId !== 'string'
    || typeof b.text !== 'string' || typeof b.at !== 'number' || !Number.isFinite(b.at)) return false;
  if (b.replyTo !== undefined && typeof b.replyTo !== 'string') return false;
  if (b.attachments !== undefined && (!Array.isArray(b.attachments) || !b.attachments.every(isAttachmentRefShape))) return false;
  if (!validHistoryFields(b)) return false;
  if (!validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface })) return false;
  if (b.topicTag !== undefined && !isValidTopicTag(b.topicTag)) return false;
  if (value.receivedAt !== undefined && (typeof value.receivedAt !== 'number' || !Number.isFinite(value.receivedAt))) return false;
  if (value.replicated !== undefined && value.replicated !== true) return false;
  return isStringArray(value.targets) && isStringArray(value.receipts) && (value.retracted === undefined || value.retracted === true);
}
const isTaskPacket = (value: unknown, roomId: string): value is TaskPacket =>
  isPlainObject(value) && typeof value.signature === 'string' && validTaskBody(value.body, roomId);
const isDecisionPacket = (value: unknown, roomId: string): value is DecisionPacket =>
  isPlainObject(value) && typeof value.signature === 'string' && (validDecisionBody(value.body, roomId) || validVoteBody(value.body, roomId));
const isReactionPacket = (value: unknown, roomId: string): value is ReactionPacket =>
  isPlainObject(value) && typeof value.signature === 'string' && validReactionBody(value.body, roomId);
const isRetractPacket = (value: unknown, roomId: string): value is RetractPacket =>
  isPlainObject(value) && typeof value.signature === 'string' && validRetractBody(value.body, roomId);
/**
 * An admission this device made, which it certifies until the host's roster lists the device (see maybeCertify), and
 * which lets the roster host list a device its roster did not list before (maybePublishRoster): a request the host
 * admitted (`decided`), a device this person linked (`device`), or an agent link this person made (`agentLink`, with the
 * link's secret `key`), matched to the agent whose join proof checks out under that secret.
 *
 * Which key a request or a link's answer names, the room service reports. `bound` marks a key this device checked
 * itself: the agent proved it holds the link's secret (join-proof.ts), or the phone or desktop app it linked proved its
 * key under a key the service never saw (phone-pairing.ts verifiedPhoneLink, pairing.ts pairBindKey), or a typed code's
 * proof checked out (device-code.ts); never the words a person compared (pairingSas). Only bound admissions are
 * certified by a person who is not the host, and the host's own unbound ones (a request it admitted without a proof)
 * stand on its decision.
 * Only `decided` lets a device the roster revoked back in (maybePublishRoster).
 */
export type Vouch = { at: number; device?: { id: string; publicKey: string }; decided?: true; bound?: true; agentLink?: { name?: string; replaceMemberId?: string; key?: string; until: number };
  /**
   * Made while this device's verified roster named its member the host: it outlasts a roster that names this member
   * the host where none was held before, which drops any other admission not checked here (dropAdmissionsOnArrival).
   */
  asHost?: true;
  /**
   * The member the device was admitted as (roster-trust.ts MemberBinding): it is certified or listed only while the
   * service still lists it so. A new member's id is filled in the first time the device is seen as it.
   */
  member?: MemberBinding;
  /** The host shares the room's workspace with the member the device is admitted as (roster-workspace.ts), ticked at admission. */
  workspace?: true };
/** The host pin a room link this device makes carries: 32 hex characters of the host device's id (128 bits). */
const INVITE_PIN_LENGTH = 32;
const isStoredSignedRoster = (value: unknown, roomId: string): value is SignedRoster => {
  if (!isPlainObject(value) || typeof value.signature !== 'string' || !value.signature) return false;
  const b = value.body;
  return isPlainObject(b) && b.v === 1 && b.room === roomId
    && typeof b.version === 'number' && Number.isSafeInteger(b.version) && b.version >= 1
    && typeof b.prev === 'string' && typeof b.host === 'string'
    && typeof b.at === 'number' && Number.isSafeInteger(b.at) && b.at > 0
    && Array.isArray(b.devices) && Array.isArray(b.removed);
};
const isFileIndexEntry = (value: unknown, sha: string): value is { size: number; type: string } =>
  isSha256(sha) && isPlainObject(value) && typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0 && typeof value.type === 'string';
const isBlob = (value: unknown): value is Blob => typeof Blob !== 'undefined' && value instanceof Blob;
/** A stored file: a Blob, or its bytes where the browser refused the Blob (see storeFile). */
const isFileRecord = (value: unknown): value is Blob | ArrayBuffer => isBlob(value) || value instanceof ArrayBuffer;
/** Only verified raster images keep their type; anything else is opaque bytes. */
const fileBlobType = (type: string | undefined) => type && IMAGE_TYPES.includes(type) ? type : 'application/octet-stream';

export type PeerPath = 'direct' | 'turn' | 'relay';
/**
 * Whether a WebRTC connection's selected candidate pair goes through a TURN server (either end a `relay` candidate)
 * or straight between the devices. Chrome names the pair on the transport; Firefox marks it `selected`. Only when
 * neither says which pair is in use does a nominated, succeeded pair stand in for it.
 */
export function pathOf(stats: RTCStatsReport): 'direct' | 'turn' { return selectedPath(stats) ?? 'direct'; }
/**
 * The path of the candidate pair in use, or undefined when the report doesn't say (no selected or nominated pair, or
 * candidates without a type). Serving a direct file uses this and fails closed; the Mesh view may assume direct.
 */
export function selectedPath(stats: RTCStatsReport): 'direct' | 'turn' | undefined {
  let pairId: string | undefined, selected: any, nominated: any;
  stats.forEach((report: any) => { if (report.type === 'transport' && report.selectedCandidatePairId) pairId = report.selectedCandidatePairId; });
  stats.forEach((report: any) => {
    if (report.type !== 'candidate-pair') return;
    if (pairId ? report.id === pairId : report.selected) selected = selected ?? report;
    else if (!pairId && report.nominated && report.state === 'succeeded') nominated = nominated ?? report;
  });
  const pair = selected ?? nominated;
  if (!pair) return undefined;
  const local: any = stats.get(pair.localCandidateId), remote: any = stats.get(pair.remoteCandidateId);
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'turn';
  return local?.candidateType && remote?.candidateType ? 'direct' : undefined;
}
/** Real browser data channels; the lobby carries connection descriptions only. */
export class BrowserPeers {
  private peers = new Map<string, Peer>();
  private status?: RoomStatus;
  private messages: SavedMessage[] = [];
  /** Receipts recorded in memory but not yet written; they are written together, at most once a second (SYNC-7). */
  private receiptsDirty = false;
  private receiptTimer?: ReturnType<typeof setTimeout>;
  private serial: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private incoming = new IncomingGate();
  /** Live packets per member and kind (DEC-6); over-quota packets are dropped unstored, unrelayed and unconfirmed. */
  private quota: ReceiveQuota;
  /** Peers whose task, decision, reaction or history operations went over quota; asked for their state again after the burst. */
  private quotaDrops: QuotaDrops;
  private key: string;
  private boardKey: string;
  private ops: TaskPacket[] = [];
  private decisionKey: string;
  private decisionOps: DecisionPacket[] = [];
  private reactionKey: string;
  private reactionOps: ReactionPacket[] = [];
  /** Verified reactions whose message has not arrived yet; retried when that message is stored. */
  private pendingReactions: ReactionPacket[] = [];
  private pendingReactionAt = new Map<string, number>();
  private retractKey: string;
  private retractOps: RetractPacket[] = [];
  private curationKey: string;
  private curationOps: TopicCurationPacket[] = [];
  private curationLoaded = false;
  private curationMod?: typeof import('./topic-curation');
  private curationModPromise?: Promise<typeof import('./topic-curation')>;
  private seqKey: string;
  /** Highest author `seq` this device ever signed in this room, so evicted/deleted messages never reuse a sequence number. */
  private lastAuthorSeq = 0;
  /** Per-peer token buckets for serving `history-have` and accepting `history` entries, independent of request digests. */
  private historyServeLimiter: PeerRateLimiter;
  private historyAcceptLimiter: PeerRateLimiter;
  private historyRounds = new Map<string, number>();
  /** Per-peer server-side pagination cursor for multi-round history sync. */
  private historyCursors = new Map<string, HistoryCursor>();
  /** Peers for which the current history round had a rate-limit or quota drop (keeps start-of-round cursor for retry). */
  private historyRoundDropped = new Set<string>();
  /** Scheduled retry timestamps (ms) from serving peers' `retryAfterMs` hints or full send queues. */
  private historyRetryAt = new Map<string, number>();
  private historyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** In-flight `history-have` requests per peer for validating `retryAfterMs` hints and requester-side round timeouts. */
  private historyInFlight = new Map<string, { sentAt: number; expectReply: boolean; timeouts: number }>();
  private historyTimeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Online verified-roster peers we have sent a relay `history-have` to, mapped to the send timestamp for retry. */
  private relayHistorySynced = new Map<string, number>();
  /** Per-peer resync throttles for `SYNC_REQUEST` received over the E2E relay. */
  private relayResync = new Map<string, Resync>();
  private filesKey: string;
  private index: FileIndex = {};
  private refs = new Map<string, AttachmentRef>();
  /** Direct files: the engine, the manifests held here, downloads waiting for theirs, and where each download is written. */
  private direct: DirectTransfers;
  private manifests = new Map<string, Uint8Array>();
  private wantedManifests = new Map<string, { offer: DirectOffer; sink: DirectSink; held?: Pieces }>();
  private directPlaces = new Map<string, DirectRecord>();
  private directKey: string;
  private operatorRequestsKey: string;
  private readonly signFn: (value: unknown) => Promise<string>;
  private readonly selfPublicKey?: string;
  private operatorRequestsMod?: OperatorRequestsMod;
  private operatorRequestsModPromise?: Promise<OperatorRequestsMod>;
  /** The checks on what the room service sends about devices (roster-check.ts), loaded on first use: out of the first page load. */
  private rosterCheckModPromise?: Promise<RosterCheckMod>;
  /** The same module once loaded: a device holds a verified roster only after that (signerFor, serveOptions). */
  private rosterCheckMod?: RosterCheckMod;
  private rosterCheck(): Promise<RosterCheckMod> {
    // A load that failed (the page lost its connection) is tried again on the next call, not kept as a failure.
    return this.rosterCheckModPromise ??= import('./roster-check').then(m => (this.rosterCheckMod = m)).catch((error: unknown) => {
      this.rosterCheckModPromise = undefined;
      throw error;
    });
  }
  /** What a host's device signs (roster-publish.ts), loaded the first time this device signs a roster or certificate. */
  private rosterPublishModPromise?: Promise<RosterPublishMod>;
  private rosterPublish(): Promise<RosterPublishMod> {
    return this.rosterPublishModPromise ??= import('./roster-publish').catch((error: unknown) => {
      this.rosterPublishModPromise = undefined;
      throw error;
    });
  }
  /** Roster gossip and the host's own removals (roster-gossip.ts), loaded the first time a claim or a removal needs them. */
  private rosterGossipModPromise?: Promise<RosterGossipMod>;
  private rosterGossip(): Promise<RosterGossipMod> {
    return this.rosterGossipModPromise ??= import('./roster-gossip').catch((error: unknown) => {
      this.rosterGossipModPromise = undefined;
      throw error;
    });
  }
  private operatorRequestStore?: OperatorRequestStore;
  private operatorRequestsLoaded = false;
  private operatorRequestsChanged: (snapshot: OperatorRequestSnapshot) => void = () => {};
  private operatorRequestListeners = new Set<(snapshot: OperatorRequestSnapshot) => void>();
  private directListeners = new Set<() => void>();
  /** The direct-files engine winding down after `stop`, and the last save of its records: `close` waits for both. */
  private directClosed?: Promise<void>;
  private directSaved: Promise<unknown> = Promise.resolve();
  private retained = new Map<string, AttachmentRef>();
  /** Attachments explicitly requested by the person on demand (non-images, or images past the auto-fetch budget). */
  private requested = new Set<string>();
  private urls = new Map<string, string>();
  private fileSerial: Promise<unknown> = Promise.resolve();
  /** Set once this browser refused to keep a Blob in IndexedDB (see storeFile): files are kept as bytes from then on. */
  private blobsRefused = false;
  private files: FileTransfers;
  /** Latest ICE server list (including refreshed TURN credentials) from the coordinator (OPS-11). */
  private iceServers: RTCIceServer[] = [];
  private iceKey = '[]';
  /** Remote `ice-ufrag`s already consumed by retired connections for `${deviceId}:${session}` (stale answer guard). */
  private retiredUfrags = new Map<string, Set<string>>();
  /** Latest activity per agent device with an open channel; memory only, dropped when the channel closes. */
  private activity = new Map<string, ActivityRecord>();
  /** This engine's claim on the room's records in this browser (see claimFence). Nothing is written without one. */
  private fence?: Fence;
  /** A fenced write found that another tab claimed the room: this engine stopped for good. */
  private fencedOut = false;
  /**
   * Verified host-signed roster (authoritative recipient & signer set for E2E relay): the newest one verified, only if
   * every device it lists carries a capability at the required level (roster-crypto.ts, rosterUsable). A roster from a host
   * on an older release is kept as `rosterAnchor` only: this device then trusts nobody by it (pinned, no roster).
   */
  private verifiedRoster?: SignedRoster;
  /**
   * The newest verified host-signed roster, usable or not: the chain the next roster is checked against. Members' roles
   * for topic curation come from it too (a legacy roster lists them as well); no device is trusted by it.
   */
  private rosterAnchor?: SignedRoster;
  /** This device's own capability statement for its current encryption key, signed once per key (roster-publish.ts ownCapability). */
  private ownCap?: { key: string; cap: DeviceCapability };
  /** The key whose capability statement this device last sent the room service (roster-publish.ts publishOwnKey). */
  private capAskedFor?: string;
  private capCache = new Map<string, boolean>();
  /** Bounded local history of verified host-signed rosters (up to 64 versions, oldest -> newest). */
  private rosterHistoryKey: string;
  private rosterHistoryCache: SignedRoster[] = [];
  /** Highest roster version seen in a verified HOST-SIGNED roster; prevents rollback. Never raised from envelope metadata. */
  private highestRosterVersion = 0;
  /**
   * The rosters this device verified before cannot be read or do not verify, and it holds no host to pin (no link pin, no
   * kept host): it takes no roster from the room service until it joins again with a pinned link (verifyIncomingRoster).
   */
  private rosterLost = false;
  /** Whether the service's device list counts for nothing without a verified roster: a host pin, or lost rosters. */
  private anchoredWithoutRoster(): boolean { return !!this.pinnedHost || this.rosterLost || this.rosterFloorLost || this.rosterUnlisted; }
  /**
   * The host pin of a room link opened on this device in this very page load (not one kept from earlier): the only thing
   * that lets a device whose roster fell out of the history the room service keeps take the room's current roster again
   * (roster-check.ts reanchorRoster). Used once.
   */
  private freshPin?: string;
  /**
   * Whether this device ever held a marked roster (one with a head) for the room (`roster-marked:`): once it has, a
   * re-anchor never takes a legacy one. Unreadable, it counts as yes.
   */
  private everMarked = false;
  private rosterMarkedKey: string;
  /**
   * The room service's history no longer reaches the roster this device holds: it keeps that roster and takes the
   * room's current one only from a room link opened from the host (trust.relink).
   */
  private rosterRelink = false;
  /** Host only: the service served a roster under another key that this device ignored (StatusTrust.ignoredRoster). */
  private rosterIgnoredAsHost = false;
  /** Entries whose signatures checked out in a roster catch-up (verifyRoster `entryChecks`). */
  private readonly rosterEntryChecks = new Map<string, string | undefined>();
  /** The roster version a catch-up last tried to reach, and when: a failed one is tried again after ROSTER_CATCH_UP_RETRY_MS. */
  private rosterCatchUp?: { version: number; at: number; running?: boolean };
  /** The body hash of each roster this device verified, so that what it signs names one roster's version and hash together. */
  private readonly rosterHashes = new WeakMap<SignedRoster, string>();
  /**
   * A device the roster lists holds a newer roster than this one (its signed hello or relay envelope says so: roster
   * gossip, roster-trust.ts judgeClaim). This device catches up to it from the room service (catchUpToClaim) and holds
   * meanwhile (rosterHeld); `failed` says why the room service did not supply the rosters in between, and then the hold
   * closes direct connections too, until they verify.
   */
  private rosterBehind?: { claim: RosterClaim; from: string; at: number; running?: boolean; failed?: string };
  /** A device the roster lists holds another roster under this device's own version: held until a newer one verifies. */
  private rosterFork?: { version: number; from: string };
  /** A roster that verifies but is dated past this device's clock (roster-check.ts judgeIncomingRoster): held until one is accepted. */
  private rosterAhead?: number;
  /** Claims already checked against the host's key (roster-check.ts proveClaim), and when each device's unproven claim last sent this device to the room service. */
  private readonly claimProofs = new Map<string, boolean>();
  private readonly unprovenTries = new Map<string, number>();
  /** The last roster claim heard from each device the verified roster lists, judged again on each adoption (roster-gossip.ts). */
  private readonly heardClaims = new Map<string, RosterClaim>();
  /** Every device this device trusted under a roster it held: a removal the room service reports counts only for one (roster-publish.ts). */
  private readonly trustedBefore = new Set<string>();
  /**
   * The room service's roster does not list this device, and it holds none yet (roster-check.ts judgeIncomingRoster): it
   * trusts no device the service lists until the host's roster lists it.
   */
  private rosterUnlisted = false;
  /** Devices this device, as the room's host, asked the room service to remove (roster-publish.ts LocalRemoval). */
  private localRemovals: LocalRemoval[] = [];
  /**
   * The removals this device, as host, recorded cannot be read (a failed read, or a record that is not a list): until
   * they can, it holds (rosterHeld), signs no roster, and records no removal over them, since any of those could reach
   * or bring back a device it removed. Read again at each status (prepareStatus), as the bridge does.
   */
  private removalsUnreadable = false;
  /**
   * The rosters this device kept could not be read at load (a failed read, or a record that is not a list of them): while
   * it holds no roster, it removes no member as a whole (noteRemoval), whose devices it would take from them.
   */
  private rosterHistoryUnreadable = false;
  private localRemovalsKey: string;
  /**
   * The rosters this device signed as the room's host that the room service has not taken yet (`roster-unpublished:`,
   * roster-publish.ts): adopted when signed, kept before anything uses them, and delivered in order until the service
   * has them. `unpublishedTries` counts deliveries the service refused in a row; `unpublishedLost`, a record there that
   * cannot be read, after which this device signs nothing (it could not tell which versions it signed).
   */
  private unpublished: SignedRoster[] = [];
  private unpublishedKey: string;
  private unpublishedTries = 0;
  private unpublishedLost = false;
  /** Whether this device made the room (`room-created:`, written when it asked the service to): only then does it start a roster. */
  private createdKey: string;
  private createdHere = false;
  /** Relay envelopes (sender + id) already processed and persisted; a repeat is dropped as a replay. Persisted per room. */
  private relaySeen = new RelayReplayGuard();
  private relaySeenKey: string;
  /** Envelopes being processed right now, so a second copy of the same id cannot race the first. */
  private relayInflight = new Set<string>();
  /** File chunks and activity are not persisted state, so their replay record stays in memory (larger, to cover chunk bursts). */
  private relaySeenVolatile = new RelayReplayGuard(8192, 4096);
  /** Pinned host deviceId (or 16-hex prefix from `#h=` URL fragment, else TOFU on first verified roster). */
  private pinnedHost?: string;
  /** A host pin the room's link carried, kept per room (the address bar loses it at once). */
  private hostPinKey: string;
  /** The host the newest verified roster names, kept so a reload resumes the chain at it (seedRosterAnchor). */
  private anchorHostKey: string;
  /**
   * The highest roster version this device ever accepted for the room (`roster-high:`), kept beside the anchor host and
   * apart from the history: a history that is lost or no longer verifies does not lower the floor below it.
   */
  private rosterHighKey: string;
  /**
   * The floor cannot be known (the mark is unreadable, and no kept roster verifies): no roster is taken until a link
   * with a full host pin is opened (linkPinned), so an older roster the same host signed is not taken on its own.
   */
  private rosterFloorLost = false;
  /** Whether the host pin came with the link this page was opened from (not from storage). */
  private linkPinned = false;
  /** The host pin of the link this page was opened from, if any: used only where this device keeps no pin of its own. */
  private linkPin?: string;
  /**
   * Away past the history the room service keeps, the roster it serves is signed by another host than the one this
   * device holds the room under: a change of host it cannot check (trust.hostChanged), never taken from a room link.
   */
  private rosterHostChanged?: { anchored: string; served: string; link?: string };
  /**
   * The devices this device trusts (roster-trust.ts): the verified roster's and those certified against it. Once there
   * is a roster (or a host pin waiting for one), nothing the room service lists beyond them is a peer, recipient or signer.
   */
  private trustState = new TrustedDevices(undefined);
  /** The trusted devices for the roster held now: certified devices are dropped the moment the roster changes. */
  private get trust(): TrustedDevices {
    if (this.trustState.roster !== this.verifiedRoster || this.trustState.pinned !== this.anchoredWithoutRoster()) {
      this.trustState = new TrustedDevices(this.verifiedRoster, [], this.anchoredWithoutRoster());
    }
    return this.trustState;
  }
  private deviceKeyChecks = new Map<string, boolean>();
  private delegationVerdicts = new Map<string, string | true>();
  /** Trust problems already reported, so a status poll repeats none of them. */
  private trustNotices = new Set<string>();
  /** Devices this device admitted, or agent links it made, that it certifies until the host's roster lists them. */
  private vouches: Vouch[] = [];
  private vouchesKey: string;
  /** The secret of the room links this device makes (join-proof.ts), made the first time one is shared. */
  private joinKey?: string;
  private joinKeyKey: string;
  private proofVerdicts = new Map<string, boolean>();
  private certifying = false;
  /** Certificates sent (`device|roster version|encSig`), so one is sent once per roster. */
  private certified = new Set<string>();
  /** Optional WSS+HTTPS E2E relay client; started when `status.relayUrl` is advertised. */
  private relayClient?: RelayClient;
  private statusWatch?: { session: string; epoch?: string; cursor: number };
  /** When this engine first tried to connect to each device session (`device:session`), for connecting(). */
  private firstOffer = new Map<string, number>();
  /** Per `deviceId:session` backoff after unanswered WebRTC offers that never opened. */
  private offerBackoff = new Map<string, { attempts: number; nextAt: number }>();
  private pushedStatus?: RoomStatus;
  private onPushedStatus?: () => void;
  /** Per `(messageId, targetId)` relay resend tracking for 5 s -> 30 s -> 5 min backoff (C17). */
  private relayTargetSent = new Map<string, { at: number; attempts: number }>();
  /** Last known lobby session per remote device, to reset resend backoff when a target comes back online. */
  private lastDeviceSessions = new Map<string, string | undefined>();
  /** Cached `roomViewOf` + `computeRelayMeta` across resends/packets when history & wake context are unchanged (C17). */
  private roomViewCache?: { key: string; view: ReturnType<typeof roomViewOf> };
  private relayMetaCache = new Map<string, { wake?: string[]; hold?: true }>();
  private messageContentEpoch = 0;
  private historyAnalysisCache: { messages: readonly SavedMessage[]; analysis: HistoryAnalysis } | undefined;
  private statusWakeEpoch = 0;
  private lastStatusWakeSig = '';
  /** Cached `verifyEncBinding` results keyed by `id|enc|encVersion|encSig|publicKey` and last roster signature (C18). */
  private encBindingCache = new Map<string, boolean>();
  private lastRosterCheck?: RosterCheck;
  private rosterCheckStats = { encVerify: 0, canonicalCompare: 0 };
  /** Lite background room mode: no full history in memory, no object URLs, no history-have probes, buffered writes. */
  private readonly lite: boolean;
  private canvasHook?: CanvasPeerHook;
  private onCanvasFrameHint?: (probeOnly?: boolean) => boolean | void;
  private onCanvasRevocationHint?: () => Promise<void> | void;
  private pendingCanvasHellos: { id: string; packet: unknown; peer: Peer | undefined; fromRelay: boolean; publicKey: string }[] = [];
  private canvasCapablePeers = new Map<string, { schema: number; live: boolean }>();
  private passiveCanvasPeers = new Set<string>();

  /** Lazy wake hint invoked on `canvas-live-hello` (`probeOnly=true` checks persisted canvas marker without loading). */
  setCanvasFrameHint(hint: ((probeOnly?: boolean) => boolean | void) | undefined) {
    this.onCanvasFrameHint = hint;
    if (!hint) this.pendingCanvasHellos = [];
  }
  /** Lazy wake hint awaited on the room host right before rotating VFS epoch on member revocation. */
  setCanvasRevocationHint(hint: (() => Promise<void> | void) | undefined) {
    this.onCanvasRevocationHint = hint;
  }
  /** Attaches or detaches the Canvas capability hook (`01` §6.2, `02` §4.3). */
  setCanvasPeerHook(hook: CanvasPeerHook | undefined) {
    this.canvasHook = hook;
    if (!hook) {
      this.canvasCapablePeers.clear();
      this.pendingCanvasHellos = [];
      for (const peer of this.peers.values()) {
        try { peer.canvasLiveChannel?.close(); } catch { /* Already closed. */ }
        peer.canvasLiveChannel = undefined;
        peer.canvasCapable = false;
        peer.canvasLiveCapable = false;
      }
      return;
    }
    if (this.stopped || this.lite) return;
    const queued = this.pendingCanvasHellos;
    this.pendingCanvasHellos = [];
    for (const q of queued) {
      const validPeer = !q.fromRelay && q.peer && this.peers.get(q.id) === q.peer ? q.peer : undefined;
      const localFp = validPeer ? extractSdpFp(validPeer.pc.localDescription?.sdp) : undefined;
      const remoteFp = validPeer ? extractSdpFp(validPeer.pc.remoteDescription?.sdp) : undefined;
      void Promise.resolve(hook.onHello(q.id, q.packet, { fromRelay: q.fromRelay, publicKey: q.publicKey, localFp, remoteFp })).catch(() => {});
    }
    for (const [id, peer] of this.peers) {
      if (peer.channel?.readyState === 'open') hook.onPeerConnected?.(id);
    }
  }
  /** Snapshot of current room status + open WebRTC peer IDs/DTLS fingerprints for lazy Canvas. */
  canvasRoomMeta() {
    const open: { id: string; session: string; localFp?: string; remoteFp?: string }[] = [];
    for (const [id, peer] of this.peers) {
      const device = this.status?.devices?.find(d => d.id === id);
      if (
        peer.channel?.readyState === 'open'
        && (!this.status?.devices || !!device?.session)
        && peer.pc.connectionState !== 'disconnected'
        && peer.pc.connectionState !== 'failed'
        && peer.pc.connectionState !== 'closed'
        && peer.pc.iceConnectionState !== 'disconnected'
        && peer.pc.iceConnectionState !== 'failed'
        && peer.pc.iceConnectionState !== 'closed'
      ) {
        open.push({
          id,
          session: peer.session,
          localFp: extractSdpFp(peer.pc.localDescription?.sdp),
          remoteFp: extractSdpFp(peer.pc.remoteDescription?.sdp),
        });
      }
    }
    return { status: this.status, open };
  }
  /** Marks a peer's verified Canvas capability (or drops it on DTLS mismatch) and opens the unreliable live channel if supported. */
  markCanvasPeer(id: string, next: { capable?: boolean; live?: boolean; schema?: number; drop?: boolean }): boolean {
    const peer = this.peers.get(id);
    if (next.drop) {
      this.canvasCapablePeers.delete(id);
      this.passiveCanvasPeers.delete(id);
      if (peer) this.dropPeer(id, peer);
      return true;
    }
    if (!peer || !this.canvasHook || this.stopped) return false;
    if (next.capable) {
      this.canvasCapablePeers.set(id, { schema: next.schema ?? 1, live: !!next.live });
      peer.canvasCapable = true;
      peer.canvasLiveCapable = !!next.live;
      peer.canvasSchema = next.schema ?? 1;
      if (next.live && !peer.canvasLiveChannel) {
        try {
          const ch = peer.pc.createDataChannel(CANVAS_LIVE_CHANNEL_LABEL, {
            negotiated: true,
            id: CANVAS_LIVE_CHANNEL_ID,
            ordered: false,
            maxRetransmits: 0,
          });
          ch.binaryType = 'arraybuffer';
          peer.canvasLiveChannel = this.gated(ch);
          ch.onmessage = ev => {
            if (this.stopped || this.peers.get(id) !== peer || !peer.bound || !peer.canvasLiveCapable || !(ev.data instanceof ArrayBuffer)) return;
            const dev = packetSender(this.trust, this.status?.devices, id);
            if (dev && this.hasWorkspace() && this.workspacePeer(id)) this.canvasHook?.onLiveFrame?.(id, dev.memberId, ev.data);
          };
        } catch { /* WebRTC stack without negotiated channels falls back to no live binary lane. */ }
      }
    }
    return true;
  }
  /** True when `deviceId` has advertised Canvas capability via a verified `canvas-live-hello`. */
  peerSupportsCanvas(deviceId: string): boolean {
    return this.canvasCapablePeers.has(deviceId) || !!this.peers.get(deviceId)?.canvasCapable;
  }
  /** True when `deviceId` supports Canvas either actively or passively (panel closed, S-2). */
  peerKnowsCanvas(deviceId: string): boolean {
    return this.peerSupportsCanvas(deviceId) || this.passiveCanvasPeers.has(deviceId);
  }
  /** Exposes the verified roster / status signer lookup for Canvas record verification (`01` §6.1). */
  canvasSignerLookup(fromRelay: boolean): VfsSignerLookup {
    return this.vfsSignerLookup(fromRelay);
  }
  /** Sends a raw encrypted binary live frame over the unreliable `meshrooms-canvas-live-v1` WebRTC channel (`02` §4.2). */
  sendCanvasLiveFrame(frame: Uint8Array | ArrayBuffer, targetIds?: readonly string[]): boolean {
    if (!this.canvasHook || this.stopped) return false;
    const targets = targetIds ? new Set(targetIds) : undefined;
    const buf = frame instanceof ArrayBuffer ? frame : frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    let sent = false;
    for (const [id, peer] of this.peers) {
      if ((targets && !targets.has(id)) || !peer.bound || !peer.canvasLiveCapable || peer.canvasLiveChannel?.readyState !== 'open' || !this.workspacePeer(id)) continue;
      try { peer.canvasLiveChannel.send(buf as ArrayBuffer); sent = true; } catch { /* Best effort unreliable live frame. */ }
    }
    return sent;
  }
  /**
   * Sends a `canvas-*` packet ONLY to peers whose verified `canvas-live-hello` advertised Canvas capability (`01` §6.2).
   * Never sets `hold: true` or `wake` on relay (`01` §6.2). Returns true if sent to at least one peer.
   */
  sendCanvasPacket(packet: { kind: string }, targetIds?: readonly string[]): boolean {
    if (!this.canvasHook || this.stopped || !this.hasWorkspace()) return false;
    const isHello = packet.kind === 'canvas-live-hello';
    const encoded = JSON.stringify(packet);
    let sent = false;
    // Only devices that have the workspace (roster-workspace.ts).
    const targets = new Set((targetIds ?? [...this.peers.keys(), ...this.trust.entries.map(e => e.id)]).filter(id => this.workspacePeer(id)));
    for (const [id, peer] of this.peers) {
      if (!targets.has(id)) continue;
      if (!isHello && !this.peerSupportsCanvas(id)) continue;
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        try { peer.channel.send(encoded); sent = true; } catch { /* Best effort. */ }
      }
    }
    if (this.relayClient?.isConnected() && this.verifiedRoster) {
      const relayIds = this.trust.entries
        .filter(d => d.id !== this.deviceId && targets.has(d.id) && !this.hasLiveWebRtc(d.id) && (isHello || this.peerSupportsCanvas(d.id)))
        .map(d => d.id);
      if (relayIds.length > 0) {
        const recipients = this.relayRecipients(relayIds);
        if (recipients.length > 0) {
          try {
            this.relayClient.enqueuePacket(packet, {
              ...this.rosterStamp(this.verifiedRoster),
              lane: packet.kind.startsWith('canvas-block-') ? 'file' : 'primary',
              recipients,
            });
            sent = true;
          } catch { /* Best effort. */ }
        }
      }
    }
    return sent;
  }
  private readonly bufferFlushMs: number;
  private readonly onPageHide?: (listener: () => void) => () => void;
  private removePageHide?: () => void;
  private outbox: SavedMessage[] = [];
  private knownMessageKeys = new Set<string>();
  private knownAuthors = new Map<string, string>();
  private maxSeqByDevice = new Map<string, number>();
  private lastStoredMessageId?: string;
  private liteFileRefs = new Map<string, Array<{ ref: AttachmentRef; packet: { body: MessageBody }; retracted?: true; receivedAt?: number; replicated?: true }>>();
  /** A message signed against a roster was seen in lite mode, where messages are not kept in memory (serveOptions). */
  private liteRosterAudience = false;
  private pendingUnreadBodies?: Array<{ id: string; memberId: string; text: string; replyTo?: string }>;
  private liteUnreadIds = new Map<string, boolean>();
  private liteUnreadCount = 0;
  private liteMentionCount = 0;
  private bufferedMessages: SavedMessage[] = [];
  private bufferedReceiptUpdates = new Map<string, Set<string>>();
  private bufferedRelayReplays: Array<{ from: string; id: string }> = [];
  private bufferedRelayReplayKeys = new Set<string>();
  private bufferedRelayCursors: number[] = [];
  private bufferedOutgoingReceipts: Array<{ senderId: string; messageId: string; channel?: RTCDataChannel }> = [];
  private bufferTimer?: ReturnType<typeof setTimeout>;
  private lastFlushAt = 0;
  private opsLoaded = false;
  private decisionOpsLoaded = false;
  private reactionOpsLoaded = false;
  private peerFilePulls = new Map<string, number>();
  private liteWssProbeTimer?: ReturnType<typeof setTimeout>;
  private idleWebRtcDropTimer?: ReturnType<typeof setTimeout>;
  /** Guard against overlapping encryption-key or roster publication requests. */
  private publishingEnc = false;
  private lastEncPublishAt = 0;
  private publishingRoster = false;
  private lastRosterPublishAt = 0;
  /**
   * History for newcomers as this device, the roster host, was asked to set it, stamped with the roster it is signed
   * after: kept across reloads, carried past a roster signed without it, done once a roster carries it, and dropped
   * only by a roster another device hosts (roster-gossip.ts, carryAsked), which `askDropped` then says.
   */
  private historyWanted: { on: boolean; version: number } | undefined;
  /** Members this device, the host, was asked to share the workspace with (roster-workspace.ts), as historyWanted. */
  private workspaceShares: { ids: Set<string>; version: number } | undefined;
  private askDropped = false;
  /** Injectable relay decryptor for tests (defaults to browser storage's `decryptWithEncKey`). */
  private decryptRelay: (envelope: unknown, options: { room: string; senderSignKey: string; minRosterVersion?: number; expectedFrom?: string }) => Promise<DecryptedRelayEnvelope<unknown>> = decryptWithEncKey;
  /** Injectable relay client factory for tests. */
  private createRelayClient?: (options: RelayClientOptions) => RelayClient;
  /** Optional listener for verified retraction operations (used by UI gap analysis). */
  private retractionsChanged: (ops: RetractBody[]) => void = () => {};
  /** Optional listener for folded P2P topic curation state. */
  private topicCurationChanged: (state: TopicCurationState) => void = () => {};
  /** Optional Room VFS engine; when unset, inbound `vfs-*` frames are silently ignored for legacy compatibility. */
  private vfsEngine?: VfsRoomEngine;
  /** True when `BrowserPeers` manages host Epoch-1 bootstrap, revocation rotation, and human key grants automatically. */
  private vfsManageEpochs = false;
  /** False when host opened VFS purely for a revocation check (must not mint Epoch 1 in a chat-only room). */
  private vfsAllowBootstrapEpoch1 = true;
  /** Independent serialized queue for VFS epoch bootstrap/rotation/grants so ECDH & IDB never stall chat `transaction()`. */
  private vfsEpochQueue: Promise<void> = Promise.resolve();
  /** Tracks revoked device IDs observed since the initial roster so historical revocations never wake chat-only rooms. */
  private vfsInitialRosterObserved = false;
  private vfsKnownRevokedIds = new Set<string>();
  /** Optional lazy-activation hint invoked when an inbound `vfs-*` frame arrives before `vfsEngine` is attached. */
  private onVfsFrameHint?: (packet: VfsPacket, fromDeviceId: string, via: 'webrtc' | 'relay') => void;
  /** Optional lazy-activation hint invoked when a host verifies a roster containing a NEWLY revoked device. */
  private onVfsRosterHint?: (roster: SignedRoster) => void;
  /** Fired when a verified roster first shares the room's documents and canvas with this device (adoptRoster). */
  private onWorkspaceShared?: () => void;
  /** Pre-attach lazy VFS frame buffers split by priority so validated key frames are deduplicated, bounded, and never evicted by data/have floods. */
  private vfsBufferedKeyFrames = new Map<string, { id: string; memberId: string; packet: VfsPacket; fromRelay: boolean; peer?: Peer; bytes: number; waiters: Array<(ok: boolean) => void> }>();
  private vfsBufferedKeyBytes = 0;
  private vfsBufferedDataFrames: Array<{ id: string; memberId: string; packet: VfsPacket; fromRelay: boolean; peer?: Peer; resolve?: (ok: boolean) => void }> = [];
  private vfsBufferedHaveByPeer = new Map<string, { id: string; memberId: string; packet: VfsHavePacket; fromRelay: boolean; peer?: Peer; resolve?: (ok: boolean) => void }>();
  /** Sliding-window relay frame/byte pacer that yields immediately whenever chat frames are pending. */
  private vfsRelayBudget: VfsRelayBudget;
  /** Per-peer VFS anti-entropy state machine (frontier matching, pagination cursors, round timeouts). */
  private vfsSyncTracker: VfsSyncTracker;
  /** Cost-based per-peer token bucket protecting out-of-transaction `vfs-have` serving against probe floods (B1). */
  private vfsServeLimiter: VfsServeCostLimiter;
  /** Peers currently being served a `vfs-have` outside `this.transaction` (prevents duplicate concurrent scans). */
  private vfsServeInFlight = new Set<string>();
  /** Bounded FIFO queues for VFS relay frames waiting on `VfsRelayBudget` or chat priority drain (control prioritized ahead of records). */
  private vfsRelayControlQueue: Array<{ packet: VfsPacket; targetIds?: readonly string[] }> = [];
  private vfsRelayQueue: Array<{ packet: VfsPacket; targetIds?: readonly string[] }> = [];
  private vfsRelayTimer?: ReturnType<typeof setTimeout>;
  /** Online verified-roster peers recently probed with a relay `vfs-have`. */
  private relayVfsSynced = new Map<string, number>();
  /** Per-human key-grant probe backoff state (exponential 10 s -> 5 min, cleared on verified epoch advance). */
  private vfsKeyProbeBackoff = new Map<string, { lastAt: number; attempts: number; confirmedAtEpoch?: number }>();
  /** Short-TTL cache of recently minted on-demand `vfs-key-grant` packets to avoid redundant ECDH/storage writes. */
  private vfsGrantCache = new Map<string, { packets: VfsPacket[]; at: number }>();
  /** Bounded cooldown deadlines for paused relay-only peers so sync never stalls forever at `Infinity` (M1). */
  private relayVfsPausedRetryAt = new Map<string, number>();
  private relayVfsPauseCount = new Map<string, number>();
  /** Outbound `vfs-have` timestamps per peer so ONLY solicited `vfs-ops` enter catch-up mode (R2-B1). */
  private vfsPendingHavePeers = new Map<string, number>();
  /** Peers whose current multi-page sync cycle saw rejected/deferred ops and must NOT be marked synced (R2-B4). */
  private vfsSyncCycleIncomplete = new Set<string>();
  /** Primary-lane relay envelope IDs belonging to non-VFS chat/collab frames (for VFS chat-priority yield). */
  private pendingChatRelayIds = new Set<string>();
  /** Primary-lane relay envelope IDs belonging to VFS frames so VFS bursts never self-yield. */
  private pendingVfsRelayIds = new Set<string>();
  private vfsPrimaryQueued = 0;
  constructor(private api: BrowserApi, private roomId: string, private deviceId: string, private session: string,
    private changed: (messages: SavedMessage[], connected: string[], added?: SavedMessage) => void, private error: (message: string, code?: string) => void,
    private boardChanged: (tasks: Task[], ops: TaskBody[]) => void = () => {}, private filesChanged: (files: Record<string, FileView>) => void = () => {},
    private activityChanged: (activity: Record<string, ActivityRecord>) => void = () => {},
    private decisionsChanged: (ops: (DecisionBody | VoteBody)[]) => void = () => {},
    private reactionsChanged: (chips: ReactionChip[]) => void = () => {},
    private now: () => number = () => Date.now(),
    relayOptions?: {
      hostPin?: string;
      /** The host pin of a room link opened in this page load (freshPin), for a re-anchor. */
      freshPin?: string;
      createRelayClient?: (options: RelayClientOptions) => RelayClient;
      decryptRelay?: (envelope: unknown, options: { room: string; senderSignKey: string; minRosterVersion?: number; expectedFrom?: string }) => Promise<DecryptedRelayEnvelope<unknown>>;
      retractionsChanged?: (ops: RetractBody[]) => void;
      topicCurationChanged?: (state: TopicCurationState) => void;
      vfs?: VfsRoomEngine;
      vfsRelayBudget?: VfsRelayBudget;
      vfsSyncTracker?: VfsSyncTracker;
      lite?: boolean;
      bufferFlushMs?: number;
      onPageHide?: (listener: () => void) => () => void;
      operatorRequestsChanged?: (snapshot: OperatorRequestSnapshot) => void;
      signFn?: (value: unknown) => Promise<string>;
      publicKey?: string;
    }) {
    this.lite = !!relayOptions?.lite;
    this.bufferFlushMs = relayOptions?.bufferFlushMs ?? LITE_BUFFER_FLUSH_MS;
    this.onPageHide = relayOptions?.onPageHide;
    this.key = `messages:${deviceId}:${roomId}`;
    this.boardKey = `board:${deviceId}:${roomId}`;
    this.decisionKey = `decisions:${deviceId}:${roomId}`;
    this.reactionKey = `reactions:${deviceId}:${roomId}`;
    this.retractKey = `retractions:${deviceId}:${roomId}`;
    this.curationKey = `curation:${deviceId}:${roomId}`;
    this.rosterHistoryKey = `roster-history:${deviceId}:${roomId}`;
    this.hostPinKey = `host-pin:${deviceId}:${roomId}`;
    this.anchorHostKey = `roster-anchor-host:${deviceId}:${roomId}`;
    this.rosterHighKey = `roster-high:${deviceId}:${roomId}`;
    this.rosterMarkedKey = `roster-marked:${deviceId}:${roomId}`;
    this.vouchesKey = `roster-vouches:${deviceId}:${roomId}`;
    this.localRemovalsKey = `roster-removals:${deviceId}:${roomId}`;
    this.unpublishedKey = `roster-unpublished:${deviceId}:${roomId}`;
    this.createdKey = createdRoomKey(deviceId, roomId);
    this.joinKeyKey = `join-key:${deviceId}:${roomId}`;
    this.seqKey = `seq:${deviceId}:${roomId}`;
    this.relaySeenKey = `relay-seen:${deviceId}:${roomId}`;
    this.filesKey = `files:${deviceId}:${roomId}`;
    this.directKey = `direct:${deviceId}:${roomId}`;
    this.operatorRequestsKey = `operator-requests:${deviceId}:${roomId}`;
    this.signFn = relayOptions?.signFn ?? sign;
    this.selfPublicKey = relayOptions?.publicKey;
    if (relayOptions?.operatorRequestsChanged) this.operatorRequestsChanged = relayOptions.operatorRequestsChanged;
    this.quota = new ReceiveQuota(() => this.now());
    this.quotaDrops = new QuotaDrops(() => this.now());
    this.historyServeLimiter = new PeerRateLimiter(() => this.now(), HISTORY_SERVE_PER_MINUTE, HISTORY_SERVE_BURST);
    this.historyAcceptLimiter = new PeerRateLimiter(() => this.now(), HISTORY_ACCEPT_ENTRIES_PER_MINUTE, HISTORY_ACCEPT_ENTRIES_BURST);
    this.vfsEngine = relayOptions?.vfs;
    this.vfsRelayBudget = relayOptions?.vfsRelayBudget ?? new VfsRelayBudget({ now: () => this.now() });
    this.vfsRelayBudget.setChatPriorityPending(() => this.hasChatRelayPriorityPending());
    this.vfsSyncTracker = relayOptions?.vfsSyncTracker ?? new VfsSyncTracker({ now: () => this.now() });
    this.vfsServeLimiter = new VfsServeCostLimiter(() => this.now(), VFS_SERVE_UNITS_PER_MINUTE, VFS_SERVE_BURST_UNITS);
    // The pin of the link this page was opened from: it pins a room this device holds no pin for, and never replaces one
    // it keeps (seeded when the kept records are read).
    this.linkPin = relayOptions?.hostPin ?? (typeof location !== 'undefined' ? parseHostPin(location.hash) : undefined);
    this.pinnedHost = this.linkPin;
    this.linkPinned = !!this.pinnedHost;
    if (relayOptions?.freshPin && HOST_PIN.test(relayOptions.freshPin)) this.freshPin = relayOptions.freshPin;
    this.createRelayClient = relayOptions?.createRelayClient;
    if (relayOptions?.decryptRelay) this.decryptRelay = relayOptions.decryptRelay;
    if (relayOptions?.retractionsChanged) this.retractionsChanged = relayOptions.retractionsChanged;
    if (relayOptions?.topicCurationChanged) this.topicCurationChanged = relayOptions.topicCurationChanged;
    this.files = new FileTransfers({
      roomId,
      referenced: (sha, peer) => {
        if (!peer) return this.refs.get(sha) ?? this.manifestRef(sha);
        if (this.lite) {
          const entries = this.liteFileRefs.get(sha);
          if (!entries) return undefined;
          for (const item of entries) {
            if (this.mayServe(item as unknown as SavedMessage, peer)) return item.ref;
          }
          return undefined;
        }
        // Attachments follow message visibility: serve only when referenced by a message `peer` is authorized to see.
        for (const m of this.messages) {
          if (!this.mayServe(m, peer)) continue;
          const match = m.packet.body.attachments?.find(a => a.sha256 === sha);
          if (match) return match;
          // A direct file's manifest is servable like an attachment of the message that offers it.
          const offer = m.packet.body.offers?.find(o => o.manifest === sha);
          if (offer) return manifestRefOf(offer);
        }
        return undefined;
      },
      direct: { hello: (id, direct) => { const p = this.peers.get(id); if (p) { p.direct = direct; if (direct) this.direct.opened(id); } } },
      changed: () => this.notifyFiles(), now: () => this.now(),
      store: {
        has: sha => sha in this.index || this.manifests.has(sha),
        get: sha => this.manifests.has(sha) ? Promise.resolve(this.manifests.get(sha)) : this.readFile(sha),
        put: (sha, bytes, type) => this.wantedManifests.has(sha) ? this.acceptManifest(sha, bytes) : this.storeFile(sha, bytes, type),
      },
      channel: id => {
        const peer = this.peers.get(id);
        const wrapChannel = (ch: RTCDataChannel) => !this.lite ? ch : {
          get readyState() { return ch.readyState; },
          get bufferedAmount() { return ch.bufferedAmount; },
          get bufferedAmountLowThreshold() { return ch.bufferedAmountLowThreshold; },
          set bufferedAmountLowThreshold(v: number) { ch.bufferedAmountLowThreshold = v; },
          addEventListener: ch.addEventListener?.bind(ch),
          removeEventListener: ch.removeEventListener?.bind(ch),
          send: (data: string) => {
            ch.send(data);
            this.noteLiteFileFrameSent(id, data);
          },
        } as unknown as RTCDataChannel;
        if (peer?.fileChannel?.readyState === 'open') return wrapChannel(peer.fileChannel);
        if (peer?.channel?.readyState === 'open') return wrapChannel(peer.channel);
        if (this.relayClient?.isConnected() && this.trust.has(id)) {
          return this.relayFileChannel(id);
        }
        return undefined;
      },
      peers: () => {
        const set = new Set<string>();
        for (const [id, p] of this.peers) {
          if ((p.fileChannel?.readyState === 'open' || p.channel?.readyState === 'open') && this.status?.devices?.some(d => d.id === id)) set.add(id);
        }
        if (this.relayClient?.isConnected() && this.verifiedRoster) {
          for (const entry of this.trust.entries) {
            if (entry.id !== this.deviceId && this.status?.devices?.some(d => d.id === entry.id && d.session)) set.add(entry.id);
          }
        }
        return [...set];
      } });
    this.direct = new DirectTransfers({
      roomId, now: () => this.now(), changed: () => this.notifyDirect(),
      control: (id, packet) => {
        const p = this.peers.get(id), channel = p?.fileChannel?.readyState === 'open' ? p.fileChannel : p?.channel?.readyState === 'open' ? p.channel : undefined;
        if (!channel) return false;
        channel.send(JSON.stringify(packet)); return true;
      },
      binary: id => {
        const p = this.peers.get(id), channel = p?.directChannel;
        if (!p?.bound || !p.direct || channel?.readyState !== 'open') return undefined;
        const binary: BinaryChannel & { maxMessageSize?: number } = {
          get readyState() { return channel.readyState; }, get bufferedAmount() { return channel.bufferedAmount; },
          get bufferedAmountLowThreshold() { return channel.bufferedAmountLowThreshold; }, set bufferedAmountLowThreshold(v) { channel.bufferedAmountLowThreshold = v ?? 0; },
          maxMessageSize: p.pc.sctp?.maxMessageSize,
          send: data => channel.send(data as Uint8Array<ArrayBuffer>),
          addEventListener: (type, listener, options) => channel.addEventListener(type, listener, options),
          removeEventListener: (type, listener) => channel.removeEventListener(type, listener),
        };
        return binary;
      },
      peers: () => [...this.peers].filter(([id, p]) => p.bound && p.direct && p.directChannel?.readyState === 'open' && this.status?.devices?.some(d => d.id === id)).map(([id]) => id),
      // Bytes only over a path that is direct device to device, read strictly: unknown counts as not direct.
      allowed: async id => { const p = this.peers.get(id); if (!p) return false; try { return selectedPath(await p.pc.getStats()) === 'direct'; } catch { return false; } },
      offered: (manifest, peer) => {
        for (const m of this.messages) {
          if (isRetracted(m) || !this.mayServe(m, peer)) continue;
          const offer = m.packet.body.offers?.find(o => o.manifest === manifest);
          if (offer) return offer;
        }
        return undefined;
      },
      author: manifest => this.messages.find(m => m.packet.body.offers?.some(o => o.manifest === manifest))?.packet.body.deviceId,
      // Also while the room closes: the pieces committed then are the ones a later visit resumes from.
      persist: d => { const saved = this.directPlaces.get(d.offer.manifest); if (saved) { saved.bits = d.have.bits.slice(); this.saveDirect(true); } },
      // A finished download is shared on from here while the page is open.
      finished: d => { void d.sink.file().then(file => { if (!this.stopped) this.direct.share(d.offer, d.digests, file); }).catch(() => {}); },
    });
  }
  /** Currently verified host-signed roster, if any. */
  roster(): SignedRoster | undefined { return this.verifiedRoster; }
  /**
   * The host device of the newest roster this device verified, one from before capabilities included (the upgrade wait):
   * the document host role is the roster's whenever there is one, never the room service's ownerId.
   */
  rosterHost(): string | undefined { return this.rosterAnchor?.body.host; }
  /** Bounded local history of verified host-signed rosters (oldest -> newest, up to 64 snapshots). */
  rosterHistory(): SignedRoster[] { return [...this.rosterHistoryCache]; }
  /** Whether `entry` may be served to device `peer` (history-sync.ts mayServeMessage). */
  private mayServe(entry: Parameters<typeof mayServeMessage>[0], peer: string): boolean {
    return mayServeMessage(entry, peer, this.status, this.status?.memberId, this.verifiedRoster, this.serveOptions());
  }
  /**
   * What serving needs beyond the room service's word (history-sync.ts, ServeOptions): this device's id, so a verified
   * roster says which member it is, and whether the room has had a roster though none is verified now (a kept roster, a
   * host pin, or a message signed against one), in which case members-only messages go to no other device.
   */
  private serveOptions(): ServeOptions {
    return {
      selfDeviceId: this.deviceId,
      // Loaded before any roster is verified (signerFor); without it, a verified roster serves nothing.
      ...(this.rosterCheckMod ? { rosterRule: this.rosterCheckMod.rosterServeRule } : {}),
      rosterRequired: !this.verifiedRoster && (!!this.pinnedHost || this.rosterHistoryCache.length > 0 || this.liteRosterAudience || rosterSeen(this.messages)),
    };
  }
  /** Snapshot of locally held signed records for the lazy-loaded Layer 1 audit trail (zero runtime import of audit-trail.ts). */
  auditSnapshot(): AuditRoomInput {
    const status = this.status;
    return {
      roomId: this.roomId,
      ...(status?.title ? { roomTitle: status.title } : {}),
      selfDeviceId: this.deviceId,
      ...(status?.memberId ? { selfMemberId: status.memberId } : {}),
      ...(status?.ownerId ? { ownerId: status.ownerId } : {}),
      // A member no trusted device belongs to (rosterMemberView) is a name here, never a role or an operator.
      ...(status?.members ? { members: status.members.map(m => ({ id: m.id, name: m.name, ...(m.unconfirmed ? {} : { role: m.role, ...(m.operatorId ? { operatorId: m.operatorId } : {}) }) })) } : {}),
      ...(status?.devices ? { devices: status.devices.map(d => ({ id: d.id, memberId: d.memberId, label: d.label, publicKey: d.publicKey, ...(d.priorMembers?.length ? { priorMembers: d.priorMembers } : {}) })) } : {}),
      ...(status?.formerDevices ? { formerDevices: status.formerDevices.map(d => ({ id: d.id, memberId: d.memberId, publicKey: d.publicKey, ...(d.role ? { role: d.role } : {}), ...(d.retiredAt !== undefined ? { retiredAt: d.retiredAt } : {}), ...(d.revoked ? { revoked: true } : {}) })) } : {}),
      rosterHistory: [...this.rosterHistoryCache],
      ...(this.verifiedRoster ? { latestRoster: this.verifiedRoster } : {}),
      taskOps: [...this.ops],
      decisionOps: [...this.decisionOps],
      topicCurationOps: [...this.curationOps],
      retractOps: [...this.retractOps],
      messages: [...this.messages],
    };
  }
  /** Active relay client instance, if started. */
  relay(): RelayClient | undefined { return this.relayClient; }
  /**
   * Asks the service to push this room's status over the relay socket, as the lobby session the caller polls as, so it
   * needn't poll: `onPush` runs on each push, and `takePushedStatus` hands it over. Sent once the relay is up.
   */
  watchStatus(watch: { session: string; epoch?: string; cursor: number }, onPush: () => void) {
    this.statusWatch = { ...watch };
    this.onPushedStatus = onPush;
    this.relayClient?.watchStatus(this.statusWatch);
  }
  /** Signals up to `cursor` in `epoch` were handled: later pushes leave them out. */
  ackStatus(cursor: number, epoch: string) {
    if (this.statusWatch) { this.statusWatch.cursor = cursor; this.statusWatch.epoch = epoch; }
    this.relayClient?.ackStatus(cursor, epoch);
  }
  /** Whether the service pushes this room's status right now (see RelayClient.statusLive). */
  statusLive(): boolean { return this.relayClient?.statusLive === true; }
  /** How long pushed status stays live without another push (0 when it isn't). */
  statusLiveRemainingMs(): number { return this.relayClient?.statusLiveRemainingMs ?? 0; }
  /** The latest pushed status not yet taken, if any. */
  takePushedStatus(): RoomStatus | undefined { const next = this.pushedStatus; this.pushedStatus = undefined; return next; }
  hasPushedStatus(): boolean { return this.pushedStatus !== undefined; }
  /**
   * Whether an offer waits for its answer, in its first 10 s: a caller without pushes polls for it sooner. A device that
   * never answers doesn't keep the caller polling fast.
   */
  connecting(): boolean {
    const at = this.now();
    // Counted from the first attempt at that device's session, so retries don't keep it going.
    for (const [id, peer] of this.peers)
      if (peer.pc.signalingState === 'have-local-offer' && at - (this.firstOffer.get(`${id}:${peer.session}`) ?? peer.started) < 10_000) return true;
    return false;
  }
  /** Attached Room VFS engine, if configured. */
  vfs(): VfsRoomEngine | undefined { return this.vfsEngine; }
  private clearBufferedVfsFrames(result: boolean): void {
    const keyItems = [...this.vfsBufferedKeyFrames.values()];
    this.vfsBufferedKeyFrames.clear();
    this.vfsBufferedKeyBytes = 0;
    const dataItems = this.vfsBufferedDataFrames.splice(0, this.vfsBufferedDataFrames.length);
    const haveItems = [...this.vfsBufferedHaveByPeer.values()];
    this.vfsBufferedHaveByPeer.clear();
    for (const item of keyItems) {
      for (const resolve of item.waiters) resolve(result);
    }
    for (const item of dataItems) item.resolve?.(result);
    for (const item of haveItems) item.resolve?.(result);
  }
  /** Registers a lazy-activation hint fired when an inbound `vfs-*` frame arrives before `vfsEngine` is attached. */
  setVfsFrameHint(handler: ((packet: VfsPacket, fromDeviceId: string, via: 'webrtc' | 'relay') => void) | undefined): void {
    this.onVfsFrameHint = handler;
    if (!handler) this.clearBufferedVfsFrames(false);
  }
  /** Registers a lazy-activation hint fired when this host verifies a roster containing a newly revoked device. */
  setVfsRosterHint(handler: ((roster: SignedRoster) => void) | undefined): void {
    this.onVfsRosterHint = handler;
  }
  /** Registers what opens once a verified roster shares the room's documents and canvas with this device. */
  setWorkspaceSharedHint(handler: (() => void) | undefined): void {
    this.onWorkspaceShared = handler;
  }
  /**
   * Whether inbound workspace frames wait now, unacknowledged: while the roster held is not verified yet (an anchor only)
   * or the room is held (rosterHeld). The live gate (onPacket) and the pre-attach buffers (drainBufferedVfsFrames) agree.
   */
  private workspaceFramesWait(): boolean { return (!!this.rosterAnchor && !this.verifiedRoster) || this.rosterHeld(); }
  /**
   * Hands the frames buffered before the Room VFS engine attached (bufferLazyVfsFrame) to it, once it is attached and
   * workspace frames do not wait (workspaceFramesWait). While they wait the buffers are kept, and drained when the wait
   * ends (holdChanged, adoptRoster). Each frame then meets the live gate's per-device check: from a device without the
   * workspace by the roster held now (one it no longer lists included), or when this device has none, the engine never
   * sees it, and it is answered as the live gate answers it, dropped and acknowledged.
   */
  private drainBufferedVfsFrames(): void {
    const engine = this.vfsEngine;
    if (!engine || this.stopped || this.workspaceFramesWait()) return;
    if (!this.vfsBufferedKeyFrames.size && !this.vfsBufferedDataFrames.length && !this.vfsBufferedHaveByPeer.size) return;
    // Drain pre-attach buffers in strict priority order:
    // 1. Key frames + data frames replay inside `this.transaction(...)` BEFORE any subsequent live frames.
    // 2. Coalesced `vfs-have` probes replay AFTER that transaction, OUTSIDE `this.transaction(...)`, so scans never block chat.
    const passes = (id: string) => this.hasWorkspace() && this.workspacePeer(id);
    const keyBuffered = [...this.vfsBufferedKeyFrames.values()].filter(item => {
      if (passes(item.id)) return true;
      for (const resolve of item.waiters) resolve(true);
      return false;
    });
    this.vfsBufferedKeyFrames.clear();
    this.vfsBufferedKeyBytes = 0;
    const dataBuffered = this.vfsBufferedDataFrames.splice(0, this.vfsBufferedDataFrames.length).filter(item => {
      if (passes(item.id)) return true;
      item.resolve?.(true);
      return false;
    });
    const haveBuffered = [...this.vfsBufferedHaveByPeer.values()].filter(item => {
      if (passes(item.id)) return true;
      item.resolve?.(true);
      return false;
    });
    this.vfsBufferedHaveByPeer.clear();

    const serveBufferedHaves = async () => {
      for (let i = 0; i < haveBuffered.length; i++) {
        const item = haveBuffered[i]!;
        if (this.stopped || this.vfsEngine !== engine) {
          for (let j = i; j < haveBuffered.length; j++) haveBuffered[j]!.resolve?.(false);
          return;
        }
        try {
          const served = await this.serveVfsHave(item.id, item.packet, item.peer, item.fromRelay);
          item.resolve?.(served);
        } catch (err) {
          item.resolve?.(false);
          this.fail(err as Error);
        }
      }
    };

    if (keyBuffered.length > 0 || dataBuffered.length > 0) {
      void this.transaction(async () => {
        for (let i = 0; i < keyBuffered.length; i++) {
          const item = keyBuffered[i]!;
          if (this.stopped || this.vfsEngine !== engine) {
            for (let j = i; j < keyBuffered.length; j++) {
              for (const resolve of keyBuffered[j]!.waiters) resolve(false);
            }
            for (const d of dataBuffered) d.resolve?.(false);
            for (const h of haveBuffered) h.resolve?.(false);
            haveBuffered.length = 0;
            return;
          }
          try {
            const ok = await this.acceptVfsPacket(item.id, item.memberId, item.packet, item.fromRelay, item.peer, true);
            for (const resolve of item.waiters) resolve(ok);
          } catch (err) {
            for (const resolve of item.waiters) resolve(false);
            this.fail(err as Error);
          }
        }
        for (let i = 0; i < dataBuffered.length; i++) {
          const item = dataBuffered[i]!;
          if (this.stopped || this.vfsEngine !== engine) {
            for (let j = i; j < dataBuffered.length; j++) dataBuffered[j]!.resolve?.(false);
            for (const h of haveBuffered) h.resolve?.(false);
            haveBuffered.length = 0;
            return;
          }
          try {
            const ok = await this.acceptVfsPacket(item.id, item.memberId, item.packet, item.fromRelay, item.peer, true);
            item.resolve?.(ok);
          } catch (err) {
            item.resolve?.(false);
            this.fail(err as Error);
          }
        }
      }).then(() => {
        if (haveBuffered.length > 0) void serveBufferedHaves();
      }).catch(err => {
        for (const h of haveBuffered) h.resolve?.(false);
        this.fail(err as Error);
      });
    } else if (haveBuffered.length > 0) {
      void serveBufferedHaves();
    }
  }
  /** Attaches or detaches the Room VFS engine dynamically (e.g. after async browser IDB open). */
  setVfsEngine(engine: VfsRoomEngine | undefined, opts?: { manageEpochs?: boolean; allowBootstrapEpoch1?: boolean }): void {
    if (engine && engine === this.vfsEngine && !this.stopped) {
      if (opts?.allowBootstrapEpoch1 && !this.vfsAllowBootstrapEpoch1) {
        this.vfsAllowBootstrapEpoch1 = true;
        if (this.vfsManageEpochs) this.scheduleVfsEpochAndGrants();
      }
      return;
    }
    if (!engine || this.stopped) {
      this.vfsEngine = engine;
      this.vfsManageEpochs = false;
      this.vfsAllowBootstrapEpoch1 = true;
      this.clearBufferedVfsFrames(false);
      return;
    }
    this.vfsEngine = engine;
    engine.noteRosterStanding?.(this.trust.anchored && !!this.status?.memberId && !this.trust.has(this.deviceId));
    this.vfsManageEpochs = opts?.manageEpochs ?? true;
    this.vfsAllowBootstrapEpoch1 =
      (opts?.allowBootstrapEpoch1 ?? true)
      || this.vfsBufferedKeyFrames.size > 0
      || this.vfsBufferedDataFrames.length > 0
      || this.vfsBufferedHaveByPeer.size > 0;
    this.drainBufferedVfsFrames();

    if (this.vfsManageEpochs) this.scheduleVfsEpochAndGrants();
    this.syncVfsViaRelay();
    for (const [id, peer] of this.peers) {
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        void this.sendVfsHave(id, peer, undefined, true).catch(() => {});
      }
    }
  }
  /** Active Room VFS relay pacer budget. */
  vfsBudget(): VfsRelayBudget { return this.vfsRelayBudget; }
  /** Active Room VFS anti-entropy peer sync tracker. */
  vfsTracker(): VfsSyncTracker { return this.vfsSyncTracker; }
  /** Explicitly pin the expected host key prefix (e.g. from `#h=` fragment). */
  setHostPin(pin: string | undefined) { if (pin) this.pinnedHost = pin; }
  /**
   * How this device reaches each other device right now, for people to see: `direct` (a WebRTC path between the two
   * devices), `turn` (WebRTC through a TURN relay), or `relay` (no WebRTC channel; the room service's relay socket
   * carries it, for devices online now). Devices missing from the result aren't reachable now. Read from the selected
   * ICE candidate pair.
   */
  async paths(): Promise<Record<string, PeerPath>> {
    const out: Record<string, PeerPath> = {};
    await Promise.all([...this.peers].map(async ([id, peer]) => {
      if (peer.channel?.readyState !== 'open') return;
      try { out[id] = pathOf(await peer.pc.getStats()); } catch { out[id] = 'direct'; }
    }));
    // The roster lists every admitted device; only those with a session now are reached through the relay.
    if (this.relayClient?.isConnected()) for (const device of this.trust.entries) {
      if (device.id !== this.deviceId && !out[device.id] && this.status?.devices?.some(d => d.id === device.id && d.session)) out[device.id] = 'relay';
    }
    return out;
  }
  /** Whether a peer currently has a live open WebRTC DataChannel (Section 5.4 WebRTC-first rule). */
  private hasLiveWebRtc(id: string): boolean {
    const peer = this.peers.get(id);
    return !!peer && isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState);
  }
  /** Virtual file-lane channel for a verified-roster peer without a live WebRTC channel. */
  private relayFileChannel(targetId: string) {
    const self = this;
    return {
      get readyState() { return self.relayClient?.isConnected() ? 'open' : 'closed'; },
      get bufferedAmount() { return self.relayClient?.currentFileInFlightBytes ?? 0; },
      send(data: string) {
        try {
          const parsed = JSON.parse(data);
          self.sendViaRelay(parsed, 'file', [targetId]);
          if (self.lite && (parsed?.kind === 'file-done' || parsed?.kind === 'file-missing')) {
            self.peerFilePulls.delete(targetId);
            self.scheduleIdleWebRtcDrop();
          }
        } catch { /* Ignore unparseable data. */ }
      },
    } as unknown as RTCDataChannel;
  }
  private noteLiteFileFrameSent(targetId: string, raw: string) {
    if (!this.lite) return;
    if (raw.includes('"file-done"') || raw.includes('"file-missing"')) {
      this.peerFilePulls.delete(targetId);
      this.scheduleIdleWebRtcDrop();
    }
  }
  /**
   * Signer lookup that uses the verified host-signed roster when available (and strictly for relay frames),
   * preventing coordinator key substitution while remaining backwards-compatible with legacy WebRTC rooms.
   */
  private signerFor(deviceId: unknown, at: unknown, fromRelay: boolean, expectedMemberId?: unknown): { publicKey: string; memberId: string } | undefined {
    // With a verified roster, over WebRTC as over the relay: the key and member the roster (and the rosters kept before
    // it) give, never the room service's device records, prior members or former devices (roster-signer.ts rosterSigner).
    // The roster is adopted only through roster-check.ts, so its module is loaded; were it not, nothing would sign.
    if (this.verifiedRoster) {
      return this.rosterCheckMod?.rosterSigner({ trust: this.trust, roster: this.verifiedRoster, history: this.rosterHistoryCache, formerDevices: this.status?.formerDevices, deviceId, at, expectedMemberId });
    }
    // A host pin waiting for its roster trusts no signer yet; a room without an anchor has only the service's word.
    if (fromRelay || this.trust.anchored) return undefined;
    return signerOf(this.status, deviceId, at, expectedMemberId);
  }
  /**
   * The member this device signs its records as: the one the verified roster gives it, whatever the room service says.
   * A device the roster does not list yet (waiting for the host) signs as the member the service names; no device with
   * the roster takes those records unless the host's roster then lists it under that same member.
   */
  private selfMemberId(): string | undefined {
    if (!this.status?.memberId) return undefined;
    return this.trust.get(this.deviceId)?.memberId ?? this.status.memberId;
  }
  /**
   * Whether the verified roster is too old to use (roster-trust.ts ROSTER_STALE_MS): its host has not renewed it, whether
   * because the host's device has been offline that long or because the room service withholds the newer one. A roster
   * this device hosts never is: it renews it itself.
   */
  private rosterStale(): boolean {
    const roster = this.rosterAnchor;
    return !!roster && roster.body.host !== this.deviceId && this.now() - roster.body.at > ROSTER_STALE_MS;
  }
  /**
   * Whether this device holds everything for the room: its roster is stale, a device the roster lists holds a newer one
   * this device has not verified yet (rosterBehind), or another one under the same version (rosterFork), or the room
   * service serves a newer one dated past this device's clock (rosterAhead). Held, it sends
   * nothing on any transport (no relay recipients, no outbox flush), opens no direct connection, grants no document key
   * and takes nothing new from other devices (relay envelopes stay in its inbox, direct packets are dropped and sent
   * again by their senders). The device that hosts the roster is never held: it signs the next one.
   */
  private rosterHeld(): boolean {
    // The anchor, a roster from before capabilities included: the upgrade wait holds as under any roster.
    const roster = this.rosterAnchor;
    if (!roster) return false;
    // Past the service's history (trust.relink, trust.hostChanged), the served roster verifies on its own and may remove
    // a device this one still trusts: held as for an unverifiable newer roster, until a roster is taken (adoptRoster).
    if (this.rosterPastHistory()) return true;
    // The host's own removals cannot be read: it holds, as a bridge does (removalsUnreadable).
    if (roster.body.host === this.deviceId) return this.removalsUnreadable;
    return this.rosterStale() || !!this.rosterBehind || !!this.rosterFork || !!this.rosterAhead;
  }
  /** Reads the removals this device recorded (removalsUnreadable when they cannot be read; the list kept in memory stays). */
  private async loadLocalRemovals(): Promise<void> {
    const was = this.removalsUnreadable;
    try {
      const raw = await read<unknown>(this.localRemovalsKey);
      if (raw !== undefined && !Array.isArray(raw)) throw new Error('not a list');
      this.localRemovals = ((raw as unknown[] | undefined) ?? []).filter(v => { try { return isLocalRemoval(v); } catch { return false; } }) as LocalRemoval[];
      this.removalsUnreadable = false;
    } catch {
      this.removalsUnreadable = true;
    }
    if (was !== this.removalsUnreadable) this.holdChanged();
  }
  /** The service no longer keeps the rosters between this device's and the one it serves: a link is needed, or the host changed. */
  private rosterPastHistory(): boolean { return this.rosterRelink || !!this.rosterHostChanged; }
  /**
   * What the host's page says of the rosters it signed that the room service has not taken (trust.unpublished):
   * `retrying` once the service refused them UNPUBLISHED_NOTICE_AFTER times in a row, `full` once MAX_LOCAL_ROSTER_HISTORY
   * wait (or the record of them cannot be read) and this device signs no more.
   */
  private unpublishedState(): 'retrying' | 'full' | undefined {
    if (this.unpublishedLost || this.unpublished.length >= MAX_LOCAL_ROSTER_HISTORY) return 'full';
    return this.unpublished.length && this.unpublishedTries >= UNPUBLISHED_NOTICE_AFTER ? 'retrying' : undefined;
  }
  /**
   * Whether this device records no admission and states nothing for the room (vouch, ownMember): its roster is held
   * (rosterHeld), or its kept rosters were lost and none verified since. What the host then sees waits for a fresh look.
   */
  private recordsHeld(): boolean {
    return this.rosterHeld() || ((this.rosterLost || this.rosterFloorLost) && !this.verifiedRoster);
  }
  /**
   * The hold that also closes direct connections: stale, forked, or behind with a catch-up that failed. A catch-up still
   * running holds sends and new connections but keeps the open ones, so a renewal another device saw first does not drop
   * every connection.
   */
  private rosterHeldHard(): boolean {
    return this.rosterHeld() && (this.rosterStale() || !!this.rosterFork || !!this.rosterBehind?.failed || this.rosterPastHistory());
  }
  /** The body hash of `roster`, computed once. */
  private async rosterHashOf(roster: SignedRoster): Promise<string> {
    let hash = this.rosterHashes.get(roster);
    if (!hash) { hash = await hashRosterBody(roster.body); this.rosterHashes.set(roster, hash); }
    return hash;
  }
  /** The roster this device holds, for its peer hellos (peer-hello.ts). */
  private async rosterClaim(): Promise<RosterClaim> {
    const roster = this.rosterAnchor;
    return roster ? { v: roster.body.version, h: await this.rosterHashOf(roster), s: roster.head ?? '' } : NO_ROSTER_CLAIM;
  }
  /** The version, body hash and head of `roster`, for the relay envelopes this device signs (all from the same roster). */
  private rosterStamp(roster: SignedRoster): { rosterVersion: number; rosterHash?: string; rosterHead?: string } {
    const hash = this.rosterHashes.get(roster);
    return { rosterVersion: roster.body.version, ...(hash ? { rosterHash: hash, rosterHead: roster.head } : {}) };
  }
  /**
   * What a device's signed claim (`claim`, from its hello or a relay envelope) says about this device's roster. Only a
   * device the verified roster lists counts, and only a claim whose head the host made holds anything (roster-gossip.ts
   * noteClaim).
   */
  private async noteClaim(from: string, claim: unknown) {
    if (!this.stopped && this.rosterAnchor && from !== this.deviceId) await (await this.rosterGossip()).noteClaim(this, from, claim).catch(() => {});
  }
  /** Catches up to the roster a device claimed, from the room service only (roster-gossip.ts catchUpToClaim). */
  private async catchUpToClaim() {
    await (await this.rosterGossip()).catchUpToClaim(this).catch(() => {});
  }
  /**
   * Every channel to another device sends only while the room is not held (rosterHeld), whatever sends on it: held, a
   * send throws, so what is queued waits and the rest is sent again by its own retry or the next sync.
   */
  private gated<C extends RTCDataChannel>(channel: C): C {
    const send = channel.send.bind(channel);
    channel.send = ((data: never) => { if (this.rosterHeld()) throw Error('held'); send(data); }) as C['send'];
    return channel;
  }
  /**
   * After the hold changed: a hard hold closes direct connections now, and the page hears of it at once; a hold that
   * ended hands the workspace frames buffered meanwhile to the engine (drainBufferedVfsFrames).
   */
  private holdChanged() {
    if (this.stopped) return;
    if (this.rosterHeldHard()) {
      for (const [id, peer] of [...this.peers]) this.dropPeer(id, peer);
    }
    this.drainBufferedVfsFrames();
    this.notify();
    try { this.onPushedStatus?.(); } catch { /* A listener must never break roster handling. */ }
  }
  /**
   * Recipients from the verified roster that do NOT have a live WebRTC channel (WebRTC-first routing). None while the
   * room is held (rosterHeld): what would go to them waits (the outbox resends messages once a newer roster verifies).
   */
  private relayRecipients(targetIds?: readonly string[]): RosterEntry[] {
    if (!this.verifiedRoster || this.rosterHeld()) return [];
    const filter = targetIds ? new Set(targetIds) : undefined;
    return this.trust.entries.filter(entry =>
      entry.id !== this.deviceId
      && (!filter || filter.has(entry.id))
      && !this.hasLiveWebRtc(entry.id));
  }
  private getCachedRoomView(): ReturnType<typeof roomViewOf> {
    const key = `${this.messageContentEpoch}:${this.statusWakeEpoch}`;
    if (this.roomViewCache?.key === key) return this.roomViewCache.view;
    const view = roomViewOf(this.status!, this.lite ? this.outbox : this.messages);
    this.roomViewCache = { key, view };
    return view;
  }
  /** Computes wake targets and inbox hold flag for a primary-lane packet (Sections 6.1 & 6.2), cached per message & recipient set (C17). */
  private computeRelayMeta(packet: unknown, recipients: RosterEntry[]): { wake?: string[]; hold?: true } {
    const selfWakeable = !!this.verifiedRoster?.body.devices.find(d => d.id === this.deviceId)?.wakeable;
    const anyRecipientWakeable = recipients.some(r => r.wakeable === true);
    const hold = selfWakeable || anyRecipientWakeable ? true as const : undefined;
    const wakeableAgents = recipients.filter(r => r.wakeable === true && r.role === 'agent');
    if (!wakeableAgents.length || !this.status?.members) return hold ? { hold } : {};

    const body = (packet as { body?: Record<string, unknown> } | null)?.body;
    if (!body || typeof body !== 'object') return hold ? { hold } : {};
    if (body.kind !== 'message' && body.kind !== 'task' && body.kind !== 'decision') return hold ? { hold } : {};

    const packetId = typeof body.id === 'string' ? body.id : '';
    const recipientKey = `${wakeableAgents.map(a => a.id).sort().join(',')}|${hold ? '1' : '0'}`;
    const cacheKey = packetId ? `${packetId}|${recipientKey}` : '';
    if (cacheKey) {
      const cached = this.relayMetaCache.get(cacheKey);
      if (cached) return cached;
    }

    const roomView = this.getCachedRoomView(), participants = roomView.participants;
    const wake = new Set<string>();
    if (body.kind === 'message' && typeof body.text === 'string' && typeof body.memberId === 'string' && typeof body.id === 'string') {
      const author = participants.find(p => p.id === body.memberId);
      const mentions = mentionedIds(body.text, participants);
      const msg: Message = {
        id: body.id,
        authorId: body.memberId,
        author: author?.name ?? 'Member',
        role: author?.role ?? 'human',
        text: body.text,
        time: new Date(typeof body.at === 'number' ? body.at : this.now()).toISOString(),
        ...(typeof body.replyTo === 'string' ? { replyTo: body.replyTo } : {}),
        ...(mentions.length ? { mentions } : {}),
      };
      for (const entry of wakeableAgents) {
        if (wakes(roomView, msg, entry.memberId)) wake.add(entry.id);
      }
    } else if (body.kind === 'task' && typeof body.assigneeId === 'string' && typeof body.memberId === 'string') {
      const task: Task = {
        id: String(body.taskId ?? body.id ?? ''),
        title: String(body.title ?? ''),
        notes: String(body.notes ?? ''),
        status: body.status === 'done' ? 'done' : body.status === 'doing' ? (body.review === true ? 'review' : 'doing') : 'todo',
        assigneeId: body.assigneeId,
        assignedBy: body.memberId,
        createdBy: body.memberId,
        updatedBy: body.memberId,
        updatedAt: new Date(typeof body.at === 'number' ? body.at : this.now()).toISOString(),
        revision: typeof body.revision === 'number' ? body.revision : 1,
      };
      for (const entry of wakeableAgents) {
        if (assignmentWakes(roomView, task, entry.memberId)) wake.add(entry.id);
      }
    } else if (body.kind === 'decision' && typeof body.memberId === 'string') {
      const askAgents = body.askAgents;
      for (const entry of wakeableAgents) {
        const asked = askAgents === true || (Array.isArray(askAgents) && askAgents.includes(entry.memberId));
        if (asked && authorWakes(roomView, entry.memberId, body.memberId)) wake.add(entry.id);
      }
    }
    const meta: { wake?: string[]; hold?: true } = { ...(wake.size ? { wake: [...wake] } : {}), ...(hold ? { hold } : {}) };
    if (cacheKey) {
      if (this.relayMetaCache.size >= 512) this.relayMetaCache.clear();
      this.relayMetaCache.set(cacheKey, meta);
    }
    return meta;
  }
  /** Returns `true` when non-VFS chat/collab frames are queued on the relay primary lane so VFS yields immediately. */
  private hasChatRelayPriorityPending(): boolean {
    if (!this.relayClient) return false;
    const pendingPrimary = this.relayClient.pendingPrimaryCount;
    if (pendingPrimary <= 0) {
      this.vfsPrimaryQueued = 0;
      return false;
    }
    if (this.vfsPrimaryQueued > pendingPrimary) this.vfsPrimaryQueued = pendingPrimary;
    if (this.pendingChatRelayIds.size > 0) return true;
    return pendingPrimary > this.vfsPrimaryQueued;
  }
  /** Schedules a bounded timer to drain queued VFS relay frames once budget or chat priority clears. */
  private scheduleVfsRelayDrain(rawBytes: number, budgetLane: VfsRelayBudgetLane, recipientCount = 1) {
    if (this.stopped || this.vfsRelayTimer || (!this.vfsRelayControlQueue.length && !this.vfsRelayQueue.length)) return;
    const wait = this.vfsRelayBudget.nextAvailableMs(rawBytes, this.now(), budgetLane, { recipientCount });
    if (!Number.isFinite(wait)) return;
    const delay = Math.max(25, Math.min(30_000, Math.ceil(wait)));
    this.vfsRelayTimer = setTimeout(() => {
      this.vfsRelayTimer = undefined;
      this.drainVfsRelayQueue();
    }, delay);
  }
  /** Drains queued VFS relay frames (control/key/sync frames ALWAYS before `vfs-record` frames) whenever `VfsRelayBudget` admits them. */
  private drainVfsRelayQueue() {
    if (this.stopped || !this.relayClient || !this.verifiedRoster) return;
    while (this.vfsRelayControlQueue.length > 0 || this.vfsRelayQueue.length > 0) {
      const queue = this.vfsRelayControlQueue.length > 0 ? this.vfsRelayControlQueue : this.vfsRelayQueue;
      const head = queue[0]!;
      const recipients = this.relayRecipients(head.targetIds);
      if (!recipients.length) {
        queue.shift();
        continue;
      }
      const lane = vfsPacketRelayLane(head.packet);
      const budgetLane: VfsRelayBudgetLane = lane === 'file' ? 'block' : 'ops';
      const rawBytes = utf8Bytes(JSON.stringify(head.packet)).byteLength;
      const chargeOpts = { recipientCount: recipients.length };
      if (!Number.isFinite(this.vfsRelayBudget.nextAvailableMs(rawBytes, this.now(), budgetLane, chargeOpts))) {
        queue.shift();
        continue;
      }
      if (this.sendVfsViaRelay(head.packet, head.targetIds, true)) {
        queue.shift();
      } else {
        this.scheduleVfsRelayDrain(rawBytes, budgetLane, recipients.length);
        break;
      }
    }
  }
  /** True iff `peerId` is reachable right now via open WebRTC data channel OR connected relay with an active session. */
  private canDeliverVfsToPeer(peerId: string): boolean {
    const active = this.peers.get(peerId);
    if (active && this.hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') return true;
    return !!(
      this.relayClient?.isConnected()
      && this.trust.has(peerId)
      && this.status?.devices?.some(d => d.id === peerId && Boolean(d.session))
    );
  }
  /**
   * Enqueues a VFS control packet into `vfsRelayControlQueue`:
   * - Inserts `vfs-key-*` (priority 0) ahead of `vfs-ops` (1) and `vfs-have` (2).
   * - On overflow (`>= VFS_RELAY_QUEUE_MAX`), evicts oldest `vfs-have` then `vfs-ops` first;
   *   lower-priority frames NEVER evict `vfs-key-*`.
   */
  private enqueueVfsControlPacket(packet: VfsPacket, targetIds?: readonly string[]): boolean {
    const q = this.vfsRelayControlQueue;
    const prio = vfsControlPriority(packet);
    if (q.length >= VFS_RELAY_QUEUE_MAX) {
      let evictIdx = q.findIndex(e => vfsControlPriority(e.packet) === 2);
      if (evictIdx < 0 && prio <= 1) evictIdx = q.findIndex(e => vfsControlPriority(e.packet) === 1);
      if (evictIdx < 0 && prio === 0) evictIdx = 0;
      if (evictIdx < 0) return false;
      q.splice(evictIdx, 1);
    }
    if (prio === 0) {
      let insertAt = 0;
      while (insertAt < q.length && vfsControlPriority(q[insertAt]!.packet) === 0) insertAt++;
      q.splice(insertAt, 0, { packet, targetIds });
    } else {
      q.push({ packet, targetIds });
    }
    return true;
  }
  /**
   * Sends a single VFS packet over the E2E relay with strict pacing (`VfsRelayBudget`) and hard
   * Decision 1 + loop-safety guards: NEVER sets `hold: true` and NEVER sets `wake`.
   */
  private sendVfsViaRelay(packet: VfsPacket, targetIds?: readonly string[], bypassQueue = false): boolean {
    if (!this.relayClient || !this.verifiedRoster || this.stopped || !this.hasWorkspace()) return false;
    const recipients = this.relayRecipients(targetIds).filter(e => this.workspacePeer(e.id));
    if (!recipients.length) return false;
    const lane = vfsPacketRelayLane(packet);
    const budgetLane: VfsRelayBudgetLane = lane === 'file' ? 'block' : 'ops';
    // M4: pass raw JSON bytes + recipientCount so VfsRelayBudget applies post-padding wire sizing ONCE.
    const rawBytes = utf8Bytes(JSON.stringify(packet)).byteLength;
    const chargeOpts = { recipientCount: recipients.length };
    const isControl = isVfsControlPacket(packet);
    const blockedByHigherOrSame = isControl
      ? this.vfsRelayControlQueue.length > 0
      : (this.vfsRelayControlQueue.length > 0 || this.vfsRelayQueue.length > 0);
    if (!bypassQueue && blockedByHigherOrSame) {
      if (isControl) {
        if (!this.enqueueVfsControlPacket(packet, targetIds)) return false;
      } else {
        if (this.vfsRelayQueue.length >= VFS_RELAY_QUEUE_MAX) this.vfsRelayQueue.shift();
        this.vfsRelayQueue.push({ packet, targetIds });
      }
      this.scheduleVfsRelayDrain(rawBytes, budgetLane, recipients.length);
      return false;
    }
    if (!this.vfsRelayBudget.consume(rawBytes, this.now(), budgetLane, chargeOpts)) {
      if (!bypassQueue) {
        if (isControl) {
          if (!this.enqueueVfsControlPacket(packet, targetIds)) return false;
        } else {
          if (this.vfsRelayQueue.length >= VFS_RELAY_QUEUE_MAX) this.vfsRelayQueue.shift();
          this.vfsRelayQueue.push({ packet, targetIds });
        }
        this.scheduleVfsRelayDrain(rawBytes, budgetLane, recipients.length);
      }
      return false;
    }
    assertVfsRelaySafeOptions(VFS_RELAY_SEND_OPTS);
    const enqueueOpts: SendPacketOptions = {
      ...this.rosterStamp(this.verifiedRoster),
      lane,
      recipients,
    };
    assertVfsRelaySafeOptions(enqueueOpts);
    try {
      const beforePrimary = this.relayClient.pendingPrimaryCount;
      const id = this.relayClient.enqueuePacket(packet, enqueueOpts);
      if (lane === 'primary') {
        this.vfsPrimaryQueued += Math.max(0, this.relayClient.pendingPrimaryCount - beforePrimary);
        this.pendingVfsRelayIds.add(id);
        if (this.pendingVfsRelayIds.size > 1024) this.pendingVfsRelayIds.delete(this.pendingVfsRelayIds.values().next().value!);
      }
      return true;
    } catch {
      return false;
    }
  }
  /** Sends VFS packets to one peer (WebRTC-first, paced relay fallback without `hold` or `wake`). */
  private sendVfsPacketsToPeer(peerId: string, packets: readonly VfsPacket[], peer?: Peer): boolean {
    if (this.stopped || !packets.length || !this.hasWorkspace() || !this.workspacePeer(peerId)) return false;
    const active = peer ?? this.peers.get(peerId);
    if (active?.queue && this.hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') {
      return active.queue.push(packets.map(p => JSON.stringify(p)));
    }
    if (this.relayClient?.isConnected() && this.trust.has(peerId)) {
      let acceptedAll = true;
      for (const packet of packets) {
        const isControl = isVfsControlPacket(packet);
        const q = isControl ? this.vfsRelayControlQueue : this.vfsRelayQueue;
        const queuedBefore = q.length;
        const sentNow = this.sendVfsViaRelay(packet, [peerId]);
        const acceptedQueued = isControl
          ? q.some(e => e.packet === packet)
          : q.length > queuedBefore;
        if (!sentNow && !acceptedQueued) acceptedAll = false;
      }
      return acceptedAll;
    }
    return false;
  }
  /** Broadcasts outbound VFS packets (e.g. from `VfsRoomEngine` writes/key broadcasts) WebRTC-first + paced relay. */
  sendVfsPackets(packets: readonly VfsPacket[], targetIds?: readonly string[]): boolean {
    if (this.stopped || !packets.length || !this.hasWorkspace()) return false;
    // Only devices that have the workspace (roster-workspace.ts), on every transport.
    targetIds = (targetIds ?? [...new Set([...this.peers.keys(), ...this.trust.entries.map(e => e.id)])]).filter(id => this.workspacePeer(id));
    const filter = new Set(targetIds);
    const encoded = packets.map(p => JSON.stringify(p));
    let delivered = false;
    for (const [id, peer] of this.peers) {
      if (filter && !filter.has(id)) continue;
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        if (peer.queue) {
          if (peer.queue.push(encoded)) delivered = true;
        } else {
          let allOk = true;
          for (const frame of encoded) {
            try { peer.channel.send(frame); } catch { allOk = false; break; }
          }
          if (allOk) delivered = true;
        }
      }
    }
    let relayAllAccepted = true;
    let relayAttempted = false;
    for (const packet of packets) {
      const recipients = this.relayRecipients(targetIds);
      if (recipients.length > 0 && this.relayClient?.isConnected()) {
        relayAttempted = true;
        const isControl = isVfsControlPacket(packet);
        const q = isControl ? this.vfsRelayControlQueue : this.vfsRelayQueue;
        const queuedBefore = q.length;
        const sentNow = this.sendVfsViaRelay(packet, targetIds);
        const acceptedQueued = isControl
          ? q.some(e => e.packet === packet)
          : q.length > queuedBefore;
        if (!sentNow && !acceptedQueued) relayAllAccepted = false;
      }
    }
    if (relayAttempted && relayAllAccepted) delivered = true;
    const engine = this.vfsEngine;
    if (engine && packets.some(p => p.kind === 'vfs-record')) {
      void engine.getFrontierHash().then(h => {
        if (!this.stopped && this.vfsEngine === engine) this.vfsSyncTracker.notifyFrontierChanged(h);
      }).catch(() => {});
    }
    return delivered;
  }
  /** Fire-and-forget wrapper around `ensureVfsEpochAndGrants()` so callers never leave unhandled rejections. */
  private scheduleVfsEpochAndGrants(): void {
    void this.ensureVfsEpochAndGrants().catch(() => {});
  }
  /**
   * Host-side automatic Epoch 1 bootstrap, revocation rotation, and admitted-human key grants
   * (mirroring `server/browser-agent.ts` so browser <-> agent bridge VFS sync is 100% wire-compatible).
   * Runs on its own serialized promise chain (`vfsEpochQueue`) so ECDH/IDB never block chat `transaction()`.
   */
  ensureVfsEpochAndGrants(): Promise<void> {
    const run = this.vfsEpochQueue.then(
      () => this.ensureVfsEpochAndGrantsUnlocked(),
      () => this.ensureVfsEpochAndGrantsUnlocked(),
    );
    this.vfsEpochQueue = run.then(() => {}, () => {});
    return run;
  }
  private async ensureVfsEpochAndGrantsUnlocked(): Promise<void> {
    if (this.stopped || !this.vfsEngine || !this.verifiedRoster || !this.status?.memberId) return;
    const engine = this.vfsEngine;
    const roster = this.verifiedRoster;
    const checkFresh = (): 'ok' | 'stopped' | 'roster-changed' => {
      if (this.stopped || this.vfsEngine !== engine) return 'stopped';
      if (this.verifiedRoster !== roster) return 'roster-changed';
      return 'ok';
    };
    const safeIntersectionTargets = (): string[] => {
      const fresh = this.verifiedRoster;
      if (!fresh) return [];
      const freshRevoked = new Set(fresh.body.removed.filter(r => r.revoked).map(r => r.id));
      const freshActive = new Set(fresh.body.devices.map(d => d.id));
      return roster.body.devices
        .map(d => d.id)
        .filter(id => id !== this.deviceId && freshActive.has(id) && !freshRevoked.has(id) && (this.trust.roster !== fresh || this.trust.has(id)));
    };
    // The host role is the roster's, judged again at every roster this device takes: never the service's ownerId, which
    // only the runtime's opening falls back to while no roster exists (a service naming another owner would otherwise
    // keep the real host from starting epoch 1, rotating after a removal or granting keys).
    const isRosterHost = roster.body.host === this.deviceId;
    // 1. Bootstrap Epoch 1 automatically on host startup once the host-signed roster is ready (when allowed).
    if (engine.keyring.activeEpoch === 0 && isRosterHost && this.vfsAllowBootstrapEpoch1) {
      try {
        const boot = await engine.bootstrapEpoch1(roster);
        const freshness = checkFresh();
        if (freshness === 'stopped') return;
        if (freshness === 'roster-changed') {
          const safeTargets = safeIntersectionTargets();
          if (safeTargets.length > 0) this.sendVfsPackets(boot.packets, safeTargets);
          this.scheduleVfsEpochAndGrants();
          return;
        }
        this.sendVfsPackets(boot.packets);
      } catch {
        // Retried on next roster/status update.
      }
      return;
    }
    // 2. Host rotates to Epoch e+1 when a newly revoked device appears in the verified roster, or one a handoff retired.
    if (engine.keyring.activeEpoch >= 1 && isRosterHost) {
      const due = keyRotationDue(roster.body.removed, this.status?.handoffs, engine.keyring);
      if (due.revoked.length > 0 || due.retired.length > 0) {
        try {
          if (this.onCanvasRevocationHint) {
            try { await this.onCanvasRevocationHint(); } catch { /* Best-effort canvas wakeup for revocation cutoffs. */ }
          }
          const rot = await engine.rotateEpoch(roster, due.retired.length ? { retiredIds: due.retired } : undefined);
          const freshness = checkFresh();
          if (freshness === 'stopped') return;
          if (freshness === 'roster-changed') {
            const safeTargets = safeIntersectionTargets();
            if (safeTargets.length > 0) this.sendVfsPackets(rot.packets, safeTargets);
            this.scheduleVfsEpochAndGrants();
            return;
          }
          this.sendVfsPackets(rot.packets);
          return;
        } catch {
          // Retried on next roster/status update.
        }
      }
    }
    // 3. Admitted humans grant keys ONLY to currently deliverable devices (open DC or relay + active session), and only on
    //    a roster that is not stale: a device it no longer lists could still be on it.
    if (engine.keyring.activeEpoch >= 1 && engine.selfRole === 'human' && !this.rosterHeld()) {
      const activeEpoch = engine.keyring.activeEpoch;
      for (const entry of this.trust.roster === roster ? this.trust.entries : roster.body.devices) {
        const preFresh = checkFresh();
        if (preFresh === 'roster-changed') {
          this.scheduleVfsEpochAndGrants();
          return;
        }
        if (preFresh === 'stopped') return;
        if (entry.id === this.deviceId) continue;
        if (!engine.keyring.needsKeyGrant(entry.id, entry.encVersion ?? 1, activeEpoch)) continue;
        // A member without the workspace is granted nothing; shared later, it is granted every epoch here.
        if (!this.workspacePeer(entry.id) || !this.hasWorkspace()) continue;
        if (!this.canDeliverVfsToPeer(entry.id)) continue;
        try {
          const { buildKeyGrantPackets } = await import('./vfs/wire');
          const grants = await buildKeyGrantPackets(engine.keyring, { recipient: entry, roster });
          const postFresh = checkFresh();
          if (postFresh === 'roster-changed') {
            this.scheduleVfsEpochAndGrants();
            return;
          }
          if (postFresh === 'stopped') return;
          if (grants.length === 0) continue;
          if (this.sendVfsPackets(grants, [entry.id])) {
            await engine.confirmKeyGrantSent(entry.id, entry.encVersion ?? 1, activeEpoch);
          }
        } catch {
          // Retried on next roster/status update.
        }
      }
    }
  }
  /** Encrypts and queues `packet` onto the relay for non-WebRTC verified-roster peers. */
  private sendViaRelay(packet: unknown, lane: RelayLane, targetIds?: readonly string[]) {
    if (isPlainObject(packet) && isVfsPacketKind(packet.kind)) {
      this.sendVfsViaRelay(packet as VfsPacket, targetIds);
      return;
    }
    if (!this.relayClient || !this.verifiedRoster || this.stopped) return;
    const recipients = this.relayRecipients(targetIds);
    if (!recipients.length) return;
    const meta = lane === 'primary' ? this.computeRelayMeta(packet, recipients) : {};
    try {
      const id = this.relayClient.enqueuePacket(packet, {
        ...this.rosterStamp(this.verifiedRoster),
        lane,
        recipients,
        ...meta,
      });
      if (lane === 'primary') {
        this.pendingChatRelayIds.add(id);
        if (this.pendingChatRelayIds.size > 1024) this.pendingChatRelayIds.delete(this.pendingChatRelayIds.values().next().value!);
      }
    } catch { /* Outbox or resync retries later. */ }
  }
  /** Broadcasts a primary packet to open WebRTC channels AND via relay to verified-roster peers without live WebRTC. */
  private broadcastPacket(packet: unknown) {
    const encoded = JSON.stringify(packet);
    for (const [id, peer] of this.peers) {
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        try { peer.channel.send(encoded); } catch { /* Exchanged again on reconnect. */ }
      }
    }
    this.sendViaRelay(packet, 'primary');
  }
  /** Write only while this claim on the room is current: once another tab claims it, every write aborts unwritten. */
  fenced(fence: Fence) { this.fence = fence; }
  /** Stopped, by its owner or because another tab claimed the room. */
  isStopped() { return this.stopped; }
  /** Stopped because another tab of this browser claimed the room (its writes are fenced out); a reload takes it back. */
  lostRoom() { return this.fencedOut; }
  /**
   * Every write of this room's records goes through here, fenced by the engine's claim. An engine without a claim
   * writes nothing: an unfenced writer could overwrite the room's current owner. Losing the room stops this engine at
   * once, whichever write found out (a message, a receipt, the board, a file), then the error goes on to the caller.
   */
  private async put(puts: [string, unknown][], deletes: string[] = []) {
    if (!this.fence) throw domainError('room-not-claimed', 'Claim the room (claimRoom) before writing its records.');
    const write = update(puts, deletes, this.fence);
    this.writes.add(write);
    try { await write; }
    catch (error) {
      if (error instanceof FenceError && !this.fencedOut) { this.fencedOut = true; this.stop(); }
      throw error;
    } finally { this.writes.delete(write); }
  }
  /** Record writes still in flight: close() waits for them, so none lands after the engine is gone. */
  private readonly writes = new Set<Promise<unknown>>();
  /** Read baseline for `readPosition` when no stored read position exists yet. */
  baselineBodies(): { id: string }[] {
    if (!this.lite) return this.messages.map(m => ({ id: m.packet.body.id }));
    return this.lastStoredMessageId ? [{ id: this.lastStoredMessageId }] : [];
  }
  /** Incremental unread + mention counts for lite background rooms (avoids full-range `countUnread`). */
  liteUnread(): { unread: number; mentions: number } {
    this.foldPendingUnread();
    return { unread: this.liteUnreadCount, mentions: this.liteMentionCount };
  }
  private foldPendingUnread() {
    if (!this.lite || !this.pendingUnreadBodies || !this.status?.memberId) return;
    const memberId = this.status.memberId;
    const participants = mentionable(this.status.members || []);
    const authorOf = (id: string) => this.knownAuthors.get(id);
    for (const body of this.pendingUnreadBodies) {
      if (body.memberId === memberId || !body.text || this.liteUnreadIds.has(body.id)) continue;
      const mentioned = mentionsMember(body, memberId, participants, authorOf);
      this.liteUnreadIds.set(body.id, mentioned);
      this.liteUnreadCount++;
      if (mentioned) this.liteMentionCount++;
    }
    this.pendingUnreadBodies = undefined;
  }
  private trackKnownAuthor(id: string, memberId: string) {
    this.knownAuthors.set(id, memberId);
    if (this.knownAuthors.size > MAX_STORED_MESSAGES * 2) {
      this.knownAuthors.delete(this.knownAuthors.keys().next().value!);
    }
  }
  private trackLiteLoadedMessage(m: SavedMessage) {
    const b = m.packet.body;
    this.knownMessageKeys.add(messageKey(b.deviceId, b.id));
    this.trackKnownAuthor(b.id, b.memberId);
    if (typeof b.seq === 'number' && b.seq > (this.maxSeqByDevice.get(b.deviceId) ?? 0)) {
      this.maxSeqByDevice.set(b.deviceId, b.seq);
    }
    if (b.deviceId === this.deviceId && m.targets.some(t => !m.receipts.includes(t))) {
      this.outbox.push(m);
    }
    if (b.audienceRoster !== undefined) this.liteRosterAudience = true;
    if (b.attachments?.length) {
      for (const ref of b.attachments) {
        if (!(ref.sha256 in this.index)) continue;
        let list = this.liteFileRefs.get(ref.sha256);
        if (!list) { list = []; this.liteFileRefs.set(ref.sha256, list); }
        list.push({ ref, packet: { body: b }, ...(m.retracted ? { retracted: true as const } : {}), ...(m.receivedAt !== undefined ? { receivedAt: m.receivedAt } : {}), ...(m.replicated ? { replicated: true as const } : {}) });
      }
    }
  }
  /** Where roster verification resumes after a reload (roster-gossip.ts seedRosterAnchor). */
  private async seedRosterAnchor(unreadable = false, pinUnusable = false, floorUnknown = false) {
    if (!this.rosterAnchor) await (await this.rosterGossip()).seedRosterAnchor(this, unreadable, pinUnusable, floorUnknown);
  }
  async load() {
    const savedSeq = await read<number>(this.seqKey, (v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
    this.lastAuthorSeq = savedSeq ?? 0;
    this.relaySeen = RelayReplayGuard.from(await read<unknown>(this.relaySeenKey));
    this.index = await readRecord(this.filesKey, isFileIndexEntry);
    for (const [manifest, record] of Object.entries(await readRecord(this.directKey, isDirectRecord))) {
      this.directPlaces.set(manifest, record);
      if (record.manifest) this.manifests.set(manifest, record.manifest);
    }
    this.retractOps = await readArray(this.retractKey, (v): v is RetractPacket => isRetractPacket(v, this.roomId));
    // A kept history that is there but not a list of rosters (or that cannot be read) is not taken as none.
    const rawRosters = await read<unknown>(this.rosterHistoryKey).then(v => v, () => null);
    const storedRosters = await readArray(this.rosterHistoryKey, (v): v is SignedRoster => isStoredSignedRoster(v, this.roomId)).catch(() => []);
    const rostersUnreadable = rawRosters === null || (rawRosters !== undefined && (!Array.isArray(rawRosters) || storedRosters.length < rawRosters.length));
    this.rosterHistoryUnreadable = rostersUnreadable;
    const dedupedRosters = new Map<number, SignedRoster>();
    for (const snap of storedRosters) dedupedRosters.set(snap.body.version, snap);
    // The rosters this device signed as host that the service has not taken yet were adopted when signed: they resume
    // with the kept history, whether or not it was written after them. Kept but unreadable, this device signs nothing.
    const rawUnpublished = await read<unknown>(this.unpublishedKey).then(v => v, () => null);
    this.unpublished = Array.isArray(rawUnpublished) ? rawUnpublished.filter((v): v is SignedRoster => isStoredSignedRoster(v, this.roomId)) : [];
    this.unpublishedLost = rawUnpublished === null || (rawUnpublished !== undefined && (!Array.isArray(rawUnpublished) || this.unpublished.length < rawUnpublished.length));
    for (const step of this.unpublished) if (!dedupedRosters.has(step.body.version)) dedupedRosters.set(step.body.version, step);
    this.rosterHistoryCache = [...dedupedRosters.values()]
      .sort((a, b) => a.body.version - b.body.version)
      .slice(-MAX_LOCAL_ROSTER_HISTORY);
    // A saved pin is either there in a link's shape, or never saved. One that is there in another shape (a legacy short
    // pin, a damaged value) or cannot be read is a pin this device can no longer use, not none: it takes no roster until
    // a link with a full pin is opened (rosterLost), rather than trusting the first roster the service sends.
    // A link's pin never replaces a pin this device keeps: opening a link names no new host (only the host this device
    // holds the room under, or its roster chain, moves it). A link refused as altered (an all-zero pin) pins the room to
    // nothing for this page load only, and is never kept.
    let pinUnusable = false;
    const savedPin = await read<unknown>(this.hostPinKey).then(v => v, () => null);
    const refusedLink = !!this.linkPin && /^0+$/.test(this.linkPin);
    if (typeof savedPin === 'string' && HOST_PIN.test(savedPin) && !/^0+$/.test(savedPin)) {
      if (!refusedLink) {
        if (this.linkPin && !(this.linkPin.startsWith(savedPin) || savedPin.startsWith(this.linkPin))) {
          this.linkPinned = false;
          this.linkPinOther(savedPin);
        }
        this.pinnedHost = savedPin;
      }
    } else if (this.linkPin && !refusedLink) {
      // No pin kept (a room this device created, or joined from a link without one): the host it verified, kept beside
      // the history (or the newest kept roster's), is what the link must name. One naming another host is not taken, and
      // its pin is never kept; the room stays with the host this device verified.
      const verified = await read<string>(this.anchorHostKey, (v): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)).catch(() => undefined)
        ?? this.rosterHistoryCache.at(-1)?.body.host;
      if (verified && !verified.startsWith(this.linkPin)) {
        this.linkPinned = false;
        this.pinnedHost = undefined;
        this.linkPinOther(verified);
      } else await this.put([[this.hostPinKey, this.linkPin]]).catch(() => {});
    } else if (!this.linkPin && savedPin !== undefined) pinUnusable = true;
    // Likewise the floor: a mark there but unreadable is no floor known.
    const savedHigh = await read<unknown>(this.rosterHighKey).then(v => v, () => null);
    let floorUnknown = false;
    if (typeof savedHigh === 'number' && Number.isSafeInteger(savedHigh) && savedHigh >= 0) this.highestRosterVersion = Math.max(this.highestRosterVersion, savedHigh);
    else if (savedHigh !== undefined) floorUnknown = true;
    // Ever held a marked roster: the mark kept, or (a device upgraded before it was kept) a marked roster in the history.
    const savedMarked = await read<unknown>(this.rosterMarkedKey).then(v => v, () => null);
    this.everMarked = savedMarked !== undefined || rostersUnreadable || this.rosterHistoryCache.some(r => r.body.hv === 1);
    // Kept apart from the history from now on, so a history lost later does not forget it.
    if (savedMarked === undefined && this.rosterHistoryCache.some(r => r.body.hv === 1)) await this.put([[this.rosterMarkedKey, true]]).catch(() => {});
    await this.seedRosterAnchor(rostersUnreadable, pinUnusable, floorUnknown);
    // The admissions kept (roster-publish.ts isVouch checks each): only a device that admitted someone has any.
    const savedVouches = await read<unknown[]>(this.vouchesKey, Array.isArray).catch(() => undefined);
    if (savedVouches?.length) {
      try {
        const { isVouch } = await this.rosterPublish();
        this.vouches = savedVouches.filter(isVouch);
      } catch { /* Not loaded (the page went offline) or unreadable: none kept, as an unreadable record always was. */ }
    }
    this.joinKey = await read<string>(this.joinKeyKey, (v): v is string => typeof v === 'string' && JOIN_KEY.test(v)).catch(() => undefined);
    await (await this.rosterGossip()).loadAsked(this).catch(() => {});
    await this.loadLocalRemovals();
    this.createdHere = await read<unknown>(this.createdKey).then(v => v !== undefined && v !== null, () => false);
    if (this.lite) {
      const stored = await readArray(this.key, (v): v is SavedMessage => isSavedMessage(v, this.roomId));
      this.messages = [];
      this.outbox = [];
      this.knownMessageKeys.clear();
      this.knownAuthors.clear();
      this.maxSeqByDevice.clear();
      this.liteFileRefs.clear();
      this.liteUnreadIds.clear();
      this.liteUnreadCount = 0;
      this.liteMentionCount = 0;
      this.pendingUnreadBodies = undefined;
      this.lastStoredMessageId = stored.at(-1)?.packet.body.id;
      for (const m of stored) this.trackLiteLoadedMessage(m);
      const storedPos = await loadReadPosition(this.deviceId, this.roomId);
      if (storedPos) {
        let start = 0;
        if (storedPos.id) {
          for (let i = stored.length - 1; i >= 0; i--) {
            if (stored[i]!.packet.body.id === storedPos.id) { start = i + 1; break; }
          }
        }
        if (start < stored.length) {
          const pending: Array<{ id: string; memberId: string; text: string; replyTo?: string }> = [];
          for (let i = start; i < stored.length; i++) {
            const m = stored[i]!;
            if (isRetracted(m) || !m.packet.body.text) continue;
            const b = m.packet.body;
            pending.push({ id: b.id, memberId: b.memberId, text: b.text, ...(b.replyTo ? { replyTo: b.replyTo } : {}) });
          }
          if (pending.length) this.pendingUnreadBodies = pending;
        }
      }
      if (!this.removePageHide) {
        const flushOnHide = () => { void this.flushBuffer().catch(() => {}); };
        if (this.onPageHide) this.removePageHide = this.onPageHide(flushOnHide);
        else if (typeof addEventListener === 'function' && typeof removeEventListener === 'function') {
          addEventListener('pagehide', flushOnHide);
          this.removePageHide = () => removeEventListener('pagehide', flushOnHide);
        }
      }
      await this.ensureOperatorRequestsLoaded();
      this.notify();
      this.notifyOperatorRequests();
      return;
    }
    this.messages = await readArray(this.key, (v): v is SavedMessage => isSavedMessage(v, this.roomId));
    this.ops = await readArray(this.boardKey, (v): v is TaskPacket => isTaskPacket(v, this.roomId));
    this.decisionOps = await readArray(this.decisionKey, (v): v is DecisionPacket => isDecisionPacket(v, this.roomId));
    this.reactionOps = await readArray(this.reactionKey, (v): v is ReactionPacket => isReactionPacket(v, this.roomId));
    this.opsLoaded = true;
    this.decisionOpsLoaded = true;
    this.reactionOpsLoaded = true;
    await this.ensureCurationLoaded();
    await this.ensureOperatorRequestsLoaded();
    for (const sha of Object.keys(this.index)) await this.fileUrl(sha);
    this.notify(); this.notifyBoard(); this.notifyDecisions(); this.notifyReactions(); this.notifyRetractions(); this.notifyCuration(); this.notifyOperatorRequests(); this.syncFiles();
  }
  private loadCurationMod() {
    if (this.curationMod) return Promise.resolve(this.curationMod);
    return (this.curationModPromise ??= import('./topic-curation')).then(m => (this.curationMod = m));
  }
  private async ensureCurationLoaded() {
    if (this.curationLoaded) return;
    const raw = await read<unknown[]>(this.curationKey, Array.isArray);
    if (raw?.length) {
      const m = await this.loadCurationMod();
      this.curationOps = raw.filter((v): v is TopicCurationPacket => m.isTopicCurationPacket(v, this.roomId));
    } else {
      this.curationOps = [];
    }
    this.curationLoaded = true;
  }
  private notifyCuration() {
    if (this.stopped || !this.curationMod) return;
    const m = this.curationMod;
    this.topicCurationChanged(m.foldTopicCuration(this.curationOps.map(op => op.body), m.curationRoomContextFrom(this.rosterAnchor, this.status)));
  }
  /**
   * Hands `send` the board, decisions, reactions, retractions and topic curation `peerId` may be given, as sync envelopes:
   * only what the newcomer boundary allows (state-boundary.ts, loaded on first use), decided from the verified roster.
   */
  private stateChunksFor(peerId: string, send: (chunks: object[]) => void) {
    const go = (m: StateBoundary) => send(m.engineStateChunks(this as never, peerId));
    if (this.boundaryMod) go(this.boundaryMod); else void this.boundary().then(go, () => {});
  }
  /**
   * state-boundary.ts, off the first screen: asked for when the room opens, so state goes out in step with the send
   * pacing once it is here (stateChunksFor).
   */
  private boundaryMod?: StateBoundary;
  private boundary(): Promise<StateBoundary> { return import('./state-boundary').then(m => (this.boundaryMod = m)); }
  private boundaryLoad = this.boundary().catch(() => {});
  /**
   * What this device signs on a room state operation it authors (state-boundary.ts, stateAudience). Nothing while it is
   * held or lost its rosters (authorHeld): what it would sign could follow a device list it no longer holds.
   */
  private async opAudience() {
    this.refuseHeld();
    return (await this.boundary()).engineAudience(this as never);
  }
  /**
   * Whether this device authors nothing now: held (rosterHeld: stale, behind a newer roster a member proved, forked,
   * served one dated ahead, or past the service's history) under a roster another device hosts, or lost the rosters it
   * kept and verified none since (the `lost` the status shows). A visibility or audience it signed now could follow a
   * device list the host has already replaced, so it signs no message and no room state operation. One case is not:
   * the roster's own host held only because its removals cannot be read (rosterHeld: a host is held by nothing else but
   * being past the service's history). Its roster is its own, so what it signs follows it; it records what it writes as
   * on the roster base, and nothing leaves while it is held. Past the service's history it authors nothing: another
   * device may have signed the rosters since.
   */
  private authorHeld(): boolean {
    const ownRemovalsOnly = this.rosterHost() === this.deviceId && !this.rosterPastHistory();
    return (this.rosterHeld() && !ownRemovalsOnly) || ((this.rosterLost || this.rosterFloorLost) && !this.verifiedRoster);
  }
  private refuseHeld() {
    if (this.authorHeld()) throw domainError('room-held', 'This device is checking the room’s device list; nothing is sent until it can.');
  }
  curationPackets(): TopicCurationPacket[] { return [...this.curationOps]; }
  private async addCurationOps(incoming: TopicCurationPacket[], strictLocal = false) {
    await this.ensureCurationLoaded();
    if (!incoming.length) return;
    const m = await this.loadCurationMod();
    const room = m.curationRoomContextFrom(this.rosterAnchor, this.status);
    const liveTargets = (!this.lite && this.opsLoaded && this.decisionOpsLoaded)
      ? m.curationLiveSets({
          messages: this.messages.map(msg => ({ id: msg.packet.body.id, topicTag: msg.packet.body.topicTag, retracted: isRetracted(msg) })),
          tasks: foldBoard(this.ops.map(op => op.body)),
          decisions: this.decisionOps.flatMap(op => op.body.kind === 'decision' ? [{ id: op.body.decisionId, createdBy: op.body.memberId, topicTag: op.body.topicTag }] : []),
        }).liveTargets
      : undefined;
    const { next, changed, droppedIncomingMerge, state } = m.applyCurationOps(
      this.curationOps,
      incoming,
      room,
      liveTargets ? { liveTargets } : undefined,
    );
    if (strictLocal && droppedIncomingMerge) {
      throw Object.assign(new Error(m.TOPIC_MERGE_LIMIT_MESSAGE), { code: 'TOPIC_MERGE_LIMIT' });
    }
    if (!changed) return;
    await this.put([[this.curationKey, next]]);
    this.curationOps = next;
    if (!this.stopped) this.topicCurationChanged(state);
  }
  private async acceptCuration(sync: { roomId?: unknown; ops?: unknown }, fromRelay: boolean, from: string) {
    if (sync.roomId !== this.roomId || !Array.isArray(sync.ops) || !sync.ops.length || sync.ops.length > 500) return;
    await this.ensureCurationLoaded();
    const m = await this.loadCurationMod();
    const accepted = await m.verifyIncomingCurationOps(this.roomId, sync.ops, this.curationOps, (d, at) => this.signerFor(d, at, fromRelay), verify);
    await this.addCurationOps((await this.boundary()).engineReceiveCuration(this as never, from, accepted));
  }
  /** Prunes dead target & topic curation ops against live messages, tasks, and decisions when synced. */
  async pruneTopicCuration() {
    if (this.lite || !this.curationOps.length || !this.opsLoaded || !this.decisionOpsLoaded || this.historyInFlight.size) return;
    const m = await this.loadCurationMod();
    const decisions = this.decisionOps.flatMap(op => op.body.kind === 'decision' ? [{ id: op.body.decisionId, createdBy: op.body.memberId, topicTag: op.body.topicTag }] : []);
    const { liveTargets, liveTopics } = m.curationLiveSets({
      messages: this.messages.map(msg => ({ id: msg.packet.body.id, topicTag: msg.packet.body.topicTag, retracted: isRetracted(msg) })),
      tasks: foldBoard(this.ops.map(op => op.body)),
      decisions,
    });
    const room = m.curationRoomContextFrom(this.rosterAnchor, this.status);
    const next = m.compactTopicCurationOps(m.pruneTopicCurationOps(this.curationOps, liveTargets, liveTopics), room);
    if (next.length === this.curationOps.length && next.every((p, i) => p.body.id === this.curationOps[i]?.body.id && p.body.memberId === this.curationOps[i]?.body.memberId)) return;
    await this.put([[this.curationKey, next]]);
    this.curationOps = next;
    this.notifyCuration();
  }
  private mutateCuration(action: Parameters<typeof import('./topic-curation').buildLocalCurationOp>[0]['action']) {
    return this.transaction(async () => {
      if (!this.status?.memberId || this.stopped) throw new Error('Join the room before curating topics.');
      await this.ensureCurationLoaded();
      const m = await this.loadCurationMod();
      const body = { ...m.buildLocalCurationOp({
        roomId: this.roomId, deviceId: this.deviceId, memberId: this.selfMemberId()!,
        heldOps: this.curationOps.map(p => p.body), room: m.curationRoomContextFrom(this.rosterAnchor, this.status), action,
      }), ...await this.opAudience() };
      const packet: TopicCurationPacket = { body, signature: await sign(body) };
      await this.addCurationOps([packet], true);
      this.broadcastPacket(packet);
    });
  }
  assignTopic(targetKind: CurationTargetKind, targetId: string, topicTag: string | null, reason?: string) {
    return this.mutateCuration({ kind: 'assign', targetKind, targetId, topicTag, ...(reason !== undefined ? { reason } : {}) });
  }
  mergeTopic(sourceTopic: string, targetTopic: string, reason?: string) {
    return this.mutateCuration({ kind: 'merge', sourceTopic, targetTopic, ...(reason !== undefined ? { reason } : {}) });
  }
  undoTopic(scope: CurationUndoScope, key: string, reason?: string) {
    return this.mutateCuration({ kind: 'undo', scope, key, ...(reason !== undefined ? { reason } : {}) });
  }
  private notifyReactions() { if (!this.stopped) this.reactionsChanged(foldReactions(this.reactionOps.map(op => op.body))); }
  private notifyRetractions() { if (!this.stopped) this.retractionsChanged(this.retractOps.map(op => op.body)); }
  chips() { return foldReactions(this.reactionOps.map(op => op.body)); }
  private fileKey(sha: string) { return `file:${this.deviceId}:${this.roomId}:${sha}`; }
  private fileChain<T>(work: () => Promise<T>): Promise<T> { const next = this.fileSerial.then(work); this.fileSerial = next.catch(() => {}); return next; }
  private async readFile(sha: string) {
    const record = await read<Blob | ArrayBuffer>(this.fileKey(sha), isFileRecord);
    return record ? new Uint8Array(record instanceof ArrayBuffer ? record : await record.arrayBuffer()) : undefined;
  }
  /**
   * Stored as a Blob, which browsers keep on disk; only verified raster images carry an image type. WebKit refuses a
   * Blob in IndexedDB in an ephemeral session (Safari Private Browsing: "Error preparing Blob/File data to be stored
   * in object store"), so after a refused write this engine keeps the bytes instead.
   */
  private storeFile(sha: string, bytes: Uint8Array, type: string) {
    return this.fileChain(async () => {
      // A stopped engine has handed the room to another owner, which keeps the file index from now on.
      if (this.stopped) return;
      const next = { ...this.index, [sha]: { size: bytes.length, type } };
      const record = () => this.blobsRefused ? bytes.slice().buffer as ArrayBuffer : new Blob([bytes as BlobPart], { type: fileBlobType(type) });
      try { await this.put([[this.fileKey(sha), record()], [this.filesKey, next]]); }
      catch (error) {
        // A fenced-out owner, or bytes already refused, stay failures; a refused Blob is written once more as bytes.
        if (this.blobsRefused || !(error instanceof StorageError) || error.code !== 'storage-write-failed') throw error;
        this.blobsRefused = true;
        await this.put([[this.fileKey(sha), record()], [this.filesKey, next]]);
      }
      this.index = next; await this.fileUrl(sha); this.notifyFiles();
    });
  }
  private async fileUrl(sha: string) {
    if (this.lite || this.urls.has(sha)) return;
    const record = await read<Blob | ArrayBuffer>(this.fileKey(sha), isFileRecord);
    if (!record || this.stopped) return;
    this.urls.set(sha, URL.createObjectURL(record instanceof ArrayBuffer ? new Blob([record], { type: fileBlobType(this.index[sha]?.type) }) : record));
  }
  /** Auto-fetch only raster images within per-sender and room caps (SEC-11), keep on-demand requests, and evict the rest. */
  private syncFiles() {
    if (this.lite) return;
    const lists = this.messages.map(m => m.packet.body.attachments);
    const owners = this.messages.map(m => m.packet.body.memberId);
    this.refs = new Map(lists.flatMap(list => list || []).map(ref => [ref.sha256, ref]));
    this.retained = retainedFiles(lists, undefined, undefined, owners);
    for (const sha of this.requested) if (!this.retained.has(sha)) this.requested.delete(sha);
    const auto = autoFetchFiles(lists, owners, this.retained);
    this.files.keep(sha => this.wantedManifests.has(sha) || (this.retained.has(sha) && (auto.has(sha) || this.requested.has(sha))));
    for (const ref of auto.values()) this.files.want(ref);
    for (const sha of this.requested) { const ref = this.retained.get(sha); if (ref) this.files.want(ref); }
    // Always queued, behind any write under way, which the index doesn't show yet.
    void this.fileChain(async () => {
      const evicted = Object.keys(this.index).filter(sha => !this.retained.has(sha));
      if (!evicted.length) return;
      const next = Object.fromEntries(Object.entries(this.index).filter(([sha]) => this.retained.has(sha)));
      await this.put([[this.filesKey, next]], evicted.map(sha => this.fileKey(sha)));
      this.index = next;
      for (const sha of evicted) { const url = this.urls.get(sha); if (url) URL.revokeObjectURL(url); this.urls.delete(sha); }
      this.notifyFiles();
    }).catch(e => this.fail(e));
    this.notifyFiles();
  }
  /** Fetch a non-image attachment (or an image past the per-sender auto-fetch budget) on demand (SEC-11). */
  requestFile(sha: string) {
    if (this.stopped) return;
    const ref = this.retained.get(sha);
    if (!ref || sha in this.index) return;
    this.requested.add(sha);
    this.files.want(ref);
    this.notifyFiles();
  }
  private notifyFiles() {
    if (this.stopped) return;
    const view: Record<string, FileView> = {};
    for (const sha of this.refs.keys()) view[sha] = { url: this.urls.get(sha), type: this.index[sha]?.type, transfer: this.files.state(sha) };
    this.filesChanged(view);
  }
  private manifestRef(sha: string) {
    const offer = this.messages.flatMap(m => m.packet.body.offers ?? []).find(o => o.manifest === sha);
    return offer && manifestRefOf(offer);
  }
  private async acceptManifest(sha: string, bytes: Uint8Array) {
    const wanted = this.wantedManifests.get(sha); if (!wanted) return;
    if (!await validManifest(wanted.offer, bytes)) throw new Error('That file list does not match its offer.');
    this.wantedManifests.delete(sha); this.manifests.set(sha, bytes);
    const saved = this.directPlaces.get(sha); if (saved) { saved.manifest = bytes; this.saveDirect(); }
    this.direct.download(wanted.offer, bytes, wanted.sink, wanted.held);
  }
  private saveDirect(closing = false) {
    if (this.stopped && !closing) return;
    this.directSaved = this.put([[this.directKey, Object.fromEntries(this.directPlaces)]]).catch(() => {});
  }
  private notifyDirect() { if (!this.stopped) for (const listener of this.directListeners) listener(); }
  /** Calls `listener` whenever a direct file's state changes here; returns the way to stop. */
  onDirect(listener: () => void) { this.directListeners.add(listener); return () => { this.directListeners.delete(listener); }; }
  /** Downloads a direct file into `sink` (written at `place`), resuming from the pieces saved for it. */
  directDownload(offer: DirectOffer, sink: DirectSink, place: SinkPlace) {
    if (this.stopped || this.direct.downloading(offer.manifest)) return;
    const saved = this.directPlaces.get(offer.manifest);
    const held = saved ? new Pieces(offer.pieces, saved.bits) : undefined;
    this.directPlaces.set(offer.manifest, { offer, place, bits: held?.bits.slice() ?? new Uint8Array(Math.ceil(offer.pieces / 8)), ...(this.manifests.has(offer.manifest) ? { manifest: this.manifests.get(offer.manifest) } : {}) });
    this.saveDirect();
    const digests = this.manifests.get(offer.manifest);
    if (digests) this.direct.download(offer, digests, sink, held);
    else { this.wantedManifests.set(offer.manifest, { offer, sink, held }); this.files.want(manifestRefOf(offer)); }
    this.notifyDirect();
  }
  directPause(manifest: string, paused: boolean) { this.direct.pause(manifest, paused); }
  /**
   * Stops a download and forgets it, finished or not. Resolves with where it was written once that file is let go of,
   * so the caller can drop a private file. A finished private file is also what is shared on from here, so that ends.
   */
  async directCancel(manifest: string) {
    const closed = this.direct.cancel(manifest); this.wantedManifests.delete(manifest); this.files.keep(sha => sha !== manifest);
    const place = this.directPlaces.get(manifest)?.place;
    if (place?.kind === 'private') this.direct.unshare(manifest);
    this.directPlaces.delete(manifest); this.saveDirect(); this.notifyDirect();
    await closed;
    return place;
  }
  /** Offers that only deleted messages carried: sharing them stops, their downloads are cancelled and their private files dropped. */
  private dropRetractedOffers(before: SavedMessage[], after: SavedMessage[]) {
    const offered = (list: SavedMessage[]) => new Set(list.filter(m => !isRetracted(m)).flatMap(m => m.packet.body.offers ?? []).map(o => o.manifest));
    const live = offered(after);
    for (const manifest of offered(before)) {
      if (live.has(manifest)) continue;
      this.direct.unshare(manifest);
      void this.directCancel(manifest).then(place => place && dropPrivate(place)).catch(() => {});
    }
  }
  /** Shares a file this device offered (again, after a reload) once its manifest matches the offer. */
  async directShare(offer: DirectOffer, manifest: Uint8Array, source: Blob) {
    if (!await validManifest(offer, manifest) || source.size !== offer.size) throw new Error('That isn’t the same file. Pick the file you offered.');
    this.manifests.set(offer.manifest, manifest);
    this.direct.share(offer, manifest, source);
  }
  directStop(manifest: string) { this.direct.unshare(manifest); }
  /** A download's file for Save: the live download's, or after a reload the finished file read from where it was written. */
  directFile(manifest: string) {
    const live = this.direct.file(manifest); if (live) return live;
    const saved = this.directPlaces.get(manifest);
    return saved && new Pieces(saved.offer.pieces, saved.bits).complete ? placeFile(saved.place, saved.offer) : undefined;
  }
  directBusy() { return this.direct.busy(); }
  /** A direct file's state on this device: its download (live, or saved and resumable), and whether it's shared from here. */
  directState(manifest: string): DirectView {
    const live = this.direct.state(manifest), saved = this.directPlaces.get(manifest), sharing = this.direct.sharing(manifest);
    const view: DirectView = { ...(sharing ? { sharing } : {}), ...(saved ? { place: saved.place } : {}) };
    if (live) return { ...view, download: live };
    if (this.wantedManifests.has(manifest)) return { ...view, download: { state: 'waiting', received: 0, size: this.wantedManifests.get(manifest)!.offer.size, speed: 0, sources: 0 } };
    if (saved) {
      const held = new Pieces(saved.offer.pieces, saved.bits);
      return { ...view, download: { state: held.complete ? 'done' : 'resumable', received: Math.min(saved.offer.size, held.count * saved.offer.pieceSize), size: saved.offer.size, speed: 0, sources: 0 } };
    }
    return view;
  }
  /** True when this browser no longer keeps the file because newer files filled the room's share of storage. */
  evicted(sha: string) { return this.refs.has(sha) && !this.retained.has(sha); }
  private async ensureOpsLoaded() {
    if (this.opsLoaded) return;
    this.ops = await readArray(this.boardKey, (v): v is TaskPacket => isTaskPacket(v, this.roomId));
    this.opsLoaded = true;
  }
  private async ensureDecisionOpsLoaded() {
    if (this.decisionOpsLoaded) return;
    this.decisionOps = await readArray(this.decisionKey, (v): v is DecisionPacket => isDecisionPacket(v, this.roomId));
    this.decisionOpsLoaded = true;
  }
  private async ensureReactionOpsLoaded() {
    if (this.reactionOpsLoaded) return;
    this.reactionOps = await readArray(this.reactionKey, (v): v is ReactionPacket => isReactionPacket(v, this.roomId));
    this.reactionOpsLoaded = true;
  }
  /**
   * What a room's digest is made of (attention-digest.ts): the history, the board, the decisions and the reactions.
   * A lite room keeps no history in memory: it hands over what it still holds buffered, and `stored` to read the rest.
   */
  async attentionSources(): Promise<{ messages: SavedMessage[]; stored?: () => Promise<SavedMessage[]>; tasks: Task[]; decisionOps: (DecisionBody | VoteBody)[]; reactions: ReactionChip[]; topicCuration?: TopicCurationState }> {
    await this.ensureOpsLoaded(); await this.ensureDecisionOpsLoaded(); await this.ensureReactionOpsLoaded();
    await this.ensureCurationLoaded();
    const topicCuration = this.curationOps.length && this.curationMod
      ? this.curationMod.foldTopicCuration(this.curationOps.map(op => op.body), this.curationMod.curationRoomContextFrom(this.rosterAnchor, this.status))
      : undefined;
    return { messages: this.lite ? this.bufferedMessages : this.messages, tasks: foldBoard(this.ops.map(op => op.body)), decisionOps: this.decisionOps.map(op => op.body), reactions: foldReactions(this.reactionOps.map(op => op.body)),
      ...(topicCuration ? { topicCuration } : {}),
      ...(this.lite ? { stored: () => readArray(this.key, (v): v is SavedMessage => isSavedMessage(v, this.roomId)) } : {}) };
  }
  private notifyBoard() { if (!this.stopped) { const ops = this.ops.map(op => op.body); this.boardChanged(foldBoard(ops), ops); } }
  /** Keeps operations we have not seen, compacting once the board grows large. */
  private async addOps(incoming: TaskPacket[]) {
    await this.ensureOpsLoaded();
    const held = this.ops.map(op => op.body);
    const known = new Set(held.map(op => op.id));
    const unseen = incoming.filter(op => !known.has(op.body.id) && (known.add(op.body.id), true));
    // Revisions stay within MAX_REVISION_JUMP of pre-batch held state; each member keeps their oldest
    // MAX_LIVE_TASKS_PER_MEMBER live tasks over everything held (capLiveTasks), whatever order it arrived in.
    const under = (await this.boundary()).engineBoundary(this as never);
    const fresh = withinRevisionJump(held, unseen, under);
    if (!fresh.length) return;
    let next = capLiveTasks([...this.ops, ...fresh], under);
    if (next.length === this.ops.length && next.every((op, i) => op === this.ops[i])) return;
    // Compaction keeps the same board with fewer operations; only a large board needs it.
    if (next.length > COMPACT_AT) next = compactBoard(next);
    if (next.length > MAX_TASK_OPS) throw domainError('board-full', 'This room’s task board is full in this preview.');
    await this.put([[this.boardKey, next]]); this.ops = next; this.notifyBoard();
  }
  /** Create a task (no current), change one, or remove it. Signed here and sent to every connected device. */
  async changeTask(change: TaskChange, current?: Task, removed = false) {
    return this.transaction(async () => {
      await this.ensureOpsLoaded();
      if (!this.status?.memberId || this.stopped) throw domainError('task-not-joined', 'Join the room before changing tasks.');
      const body: TaskBody = { ...taskBody({ roomId: this.roomId, deviceId: this.deviceId, memberId: this.selfMemberId()!, current, change, removed, repositories: this.status.repositories }), ...await this.opAudience() };
      if (!current && !removed && !mayAddTask(this.ops.map(op => op.body), body)) {
        throw domainError('task-member-limit', 'You have too many live tasks in this room. Remove some before adding more.');
      }
      const packet: TaskPacket = { body, signature: await sign(body) };
      await this.addOps([packet]);
      this.broadcastPacket(packet);
    });
  }
  private prunePendingReactions(now = this.now()) {
    if (!this.pendingReactions.length) return;
    const kept: ReactionPacket[] = [];
    for (const op of this.pendingReactions) {
      const k = opKey(op.body);
      const at = this.pendingReactionAt.get(k) ?? now;
      if (now - at > PENDING_REACTION_TTL_MS) this.pendingReactionAt.delete(k);
      else kept.push(op);
    }
    this.pendingReactions = kept;
  }
  private dropPendingForMessages(messageIds: Set<string>) {
    if (!messageIds.size || !this.pendingReactions.length) return;
    const kept: ReactionPacket[] = [];
    for (const op of this.pendingReactions) {
      if (messageIds.has(op.body.messageId)) this.pendingReactionAt.delete(opKey(op.body));
      else kept.push(op);
    }
    this.pendingReactions = kept;
  }
  private parkPendingReaction(op: ReactionPacket, now = this.now()) {
    if (!mayHoldPending(this.pendingReactions, op)) {
      const memberCount = this.pendingReactions.filter(p => p.body.memberId === op.body.memberId).length;
      const dropIndex = memberCount >= MAX_PENDING_PER_MEMBER
        ? this.pendingReactions.findIndex(p => p.body.memberId === op.body.memberId)
        : this.pendingReactions.length >= MAX_PENDING_REACTIONS ? 0 : -1;
      if (dropIndex >= 0) {
        const [dropped] = this.pendingReactions.splice(dropIndex, 1);
        this.pendingReactionAt.delete(opKey(dropped.body));
      }
    }
    if (mayHoldPending(this.pendingReactions, op)) {
      this.pendingReactions.push(op);
      this.pendingReactionAt.set(opKey(op.body), now);
    }
  }
  private async addReactionOps(incoming: ReactionPacket[]) {
    await this.ensureReactionOpsLoaded();
    const now = this.now();
    this.prunePendingReactions(now);
    const live = this.lite ? undefined : new Set(this.messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
    const retracted = this.lite ? undefined : new Set(this.messages.filter(m => isRetracted(m) && !live!.has(m.packet.body.id)).map(m => m.packet.body.id));
    const known = new Set([...this.reactionOps, ...this.pendingReactions].map(op => opKey(op.body)));
    let ready: ReactionPacket[] = [];
    for (const op of incoming) {
      const k = opKey(op.body);
      if (known.has(k) || retracted?.has(op.body.messageId)) continue;
      known.add(k);
      if (this.lite || live!.has(op.body.messageId)) ready.push(op);
      else this.parkPendingReaction(op, now);
    }
    if (!ready.length) return;
    // Each member keeps their newest MAX_REACTION_KEYS_PER_MEMBER live reactions over everything held (capReactions).
    let next = capReactions([...this.reactionOps, ...ready]);
    if (next.length > COMPACT_REACTIONS_AT) next = compactReactions(next);
    if (next.length > MAX_REACTION_OPS) throw domainError('reactions-full', 'This room’s reactions log is full in this preview.');
    await this.put([[this.reactionKey, next]]); this.reactionOps = next; this.notifyReactions();
  }
  private async flushPendingReactions(messageId: string) {
    const due = this.pendingReactions.filter(op => op.body.messageId === messageId);
    if (!due.length) return;
    this.dropPendingForMessages(new Set([messageId]));
    await this.addReactionOps((await this.boundary()).engineLanding(this as never, due));
  }
  /** Toggle one of the fixed emoji on a message. Humans and agents use the same path. */
  async react(messageId: string, emoji: ReactionEmoji) {
    return this.transaction(async () => {
      await this.ensureReactionOpsLoaded();
      if (!this.status?.memberId || this.stopped) throw domainError('reaction-not-joined', 'Join the room before reacting.');
      if (!isReactionEmoji(emoji)) throw domainError('reaction-invalid-emoji', 'Choose one of the room’s reaction emoji.');
      const message = this.messages.find(m => m.packet.body.id === messageId && !isRetracted(m));
      if (!message) throw domainError('message-not-in-browser', 'That message is not in this browser.');
      const bodies = this.reactionOps.map(op => op.body);
      const remove = memberReacted(this.chips(), messageId, emoji, this.status.memberId);
      const body = {
        kind: 'reaction' as const, roomId: this.roomId, id: crypto.randomUUID(), deviceId: this.deviceId,
        memberId: this.selfMemberId()!, messageId, emoji,
        revision: currentRevision(bodies, messageId, this.status.memberId, emoji) + 1,
        at: Date.now(), ...(remove ? { removed: true as const } : {}), ...await this.opAudience(),
      };
      const packet: ReactionPacket = { body, signature: await sign(body) };
      await this.addReactionOps([packet]);
      this.broadcastPacket(packet);
    });
  }
  /** Keep verified retractions and remove what they name. The log and the messages are written together. */
  private async addRetractionOps(incoming: RetractPacket[]) {
    if (this.lite) {
      await this.flushBufferWork();
      await this.ensureReactionOpsLoaded();
      const stored = await readArray(this.key, (v): v is SavedMessage => isSavedMessage(v, this.roomId));
      const { log, added } = addRetractions(this.retractOps, incoming, stored);
      if (!added.length) return;
      const { messages, changed } = applyRetractions(stored, log.map(op => op.body));
      const puts: [string, unknown][] = [[this.retractKey, log]];
      const stillLive = new Set(messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
      const fullyRetracted = new Set(changed.filter(id => !stillLive.has(id)));
      const reactions = this.reactionOps.filter(op => !fullyRetracted.has(op.body.messageId));
      if (changed.length) puts.push([this.key, messages]);
      if (reactions.length !== this.reactionOps.length) puts.push([this.reactionKey, reactions]);
      await this.put(puts); this.retractOps = log; this.notifyRetractions();
      if (reactions.length !== this.reactionOps.length) { this.reactionOps = reactions; this.notifyReactions(); }
      if (changed.length) {
        this.dropPendingForMessages(fullyRetracted);
        for (const id of fullyRetracted) {
          const wasMention = this.liteUnreadIds.get(id);
          if (wasMention !== undefined) {
            this.liteUnreadIds.delete(id);
            this.liteUnreadCount = Math.max(0, this.liteUnreadCount - 1);
            if (wasMention) this.liteMentionCount = Math.max(0, this.liteMentionCount - 1);
          }
        }
        if (this.pendingUnreadBodies?.length) {
          this.pendingUnreadBodies = this.pendingUnreadBodies.filter(b => !fullyRetracted.has(b.id));
        }
        this.outbox = this.outbox.filter(m => !fullyRetracted.has(m.packet.body.id));
        this.dropRetractedOffers(stored, messages);
        this.messageContentEpoch++;
        this.relayMetaCache.clear();
        this.notify();
      }
      return;
    }
    const { log, added } = addRetractions(this.retractOps, incoming, this.messages);
    if (!added.length) return;
    const { messages, changed } = applyRetractions(this.messages, log.map(op => op.body));
    const puts: [string, unknown][] = [[this.retractKey, log]];
    // Only clear reactions for a retracted message ID when NO live message with that ID remains
    // (an attacker deleting their own colliding copy must never wipe reactions on the victim's live message).
    const stillLive = new Set(messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
    const fullyRetracted = new Set(changed.filter(id => !stillLive.has(id)));
    const reactions = this.reactionOps.filter(op => !fullyRetracted.has(op.body.messageId));
    if (changed.length) puts.push([this.key, messages]);
    if (reactions.length !== this.reactionOps.length) puts.push([this.reactionKey, reactions]);
    await this.put(puts); this.retractOps = log; this.notifyRetractions();
    if (reactions.length !== this.reactionOps.length) { this.reactionOps = reactions; this.notifyReactions(); }
    if (changed.length) {
      this.dropPendingForMessages(fullyRetracted);
      this.dropRetractedOffers(this.messages, messages);
      this.messages = messages; this.messageContentEpoch++; this.relayMetaCache.clear(); this.notify(); this.syncFiles();
      if (fullyRetracted.size) await this.pruneTopicCuration();
    }
  }
  /** Delete one of this member's messages for everyone. Any of their devices can, so it is the member that is compared. */
  async retract(messageId: string) {
    return this.transaction(async () => {
      if (!this.status?.memberId || this.stopped) throw domainError('retract-not-joined', 'Join the room before deleting a message.');
      const message = this.messages.find(m => m.packet.body.id === messageId && m.packet.body.memberId === this.status!.memberId)
        ?? this.messages.find(m => m.packet.body.id === messageId);
      if (!message) throw domainError('message-not-in-browser', 'That message is not in this browser.');
      if (message.packet.body.memberId !== this.status.memberId) throw domainError('retract-not-author', 'You can only delete your own messages.');
      if (isRetracted(message)) return;
      const body: RetractBody = {
        kind: 'retract', roomId: this.roomId, id: crypto.randomUUID(), deviceId: this.deviceId,
        memberId: this.selfMemberId()!, at: Date.now(), target: messageId,
        targetDeviceId: message.packet.body.deviceId,
        ...(message.packet.body.seq !== undefined ? { seq: message.packet.body.seq } : {}), ...await this.opAudience(),
      };
      const packet: RetractPacket = { body, signature: await sign(body) };
      await this.addRetractionOps([packet]);
      this.broadcastPacket(packet);
    });
  }
  /** A retraction relayed in an exchange is checked against its author's own device (see signerOf), not the sender's. */
  private async acceptRetractions(sync: { roomId?: unknown; ops?: unknown }, fromRelay = false) {
    if (sync.roomId !== this.roomId || !Array.isArray(sync.ops) || sync.ops.length > 500) return;
    const accepted: RetractPacket[] = [];
    const held = new Set(this.retractOps.map(op => opKey(op.body)));
    for (const op of sync.ops as RetractPacket[]) {
      if (!validRetractBody(op?.body, this.roomId) || typeof op.signature !== 'string') continue;
      const k = opKey(op.body);
      if (held.has(k)) continue;
      const author = this.signerFor(op.body.deviceId, op.body.at, fromRelay);
      if (!author || op.body.memberId !== author.memberId) continue;
      if (await verify(author.publicKey, op.body, op.signature)) { held.add(k); accepted.push({ body: op.body, signature: op.signature }); }
    }
    await this.addRetractionOps(accepted);
  }
  private async acceptReactions(sync: { roomId?: unknown; ops?: unknown }, fromRelay = false) {
    if (sync.roomId !== this.roomId || !Array.isArray(sync.ops) || sync.ops.length > 500) return;
    await this.ensureReactionOpsLoaded();
    const accepted: ReactionPacket[] = [];
    // Held operations and fully retracted targets are skipped before signatures are checked.
    const held = new Set([...this.reactionOps, ...this.pendingReactions].map(op => opKey(op.body)));
    const live = this.lite ? undefined : new Set(this.messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
    const retracted = this.lite ? undefined : new Set(this.messages.filter(m => isRetracted(m) && !live!.has(m.packet.body.id)).map(m => m.packet.body.id));
    for (const op of sync.ops as ReactionPacket[]) {
      if (!validReactionBody(op?.body, this.roomId) || typeof op.signature !== 'string') continue;
      const k = opKey(op.body);
      if (held.has(k) || retracted?.has(op.body.messageId)) continue;
      const author = this.signerFor(op.body.deviceId, op.body.at, fromRelay);
      if (!author || op.body.memberId !== author.memberId) continue;
      if (await verify(author.publicKey, op.body, op.signature)) { held.add(k); accepted.push({ body: op.body, signature: op.signature }); }
    }
    try { await this.addReactionOps(accepted); }
    catch { /* Cap full: keep the local log; peers retry after compaction elsewhere. */ }
  }
  /** Operations relayed in a board exchange are checked against each author's own device, not the sender's. */
  private async acceptBoard(sync: { roomId?: unknown; ops?: unknown }, fromRelay: boolean, from: string) {
    if (sync.roomId !== this.roomId || !Array.isArray(sync.ops) || sync.ops.length > 500) return;
    await this.ensureOpsLoaded();
    const accepted: TaskPacket[] = [];
    const held = new Set(this.ops.map(op => op.body.id));
    for (const op of sync.ops as TaskPacket[]) {
      if (held.has(op?.body?.id)) continue;
      // A change by someone who has since left still verifies against the key the room service keeps for them (see signerOf).
      const author = this.signerFor(op?.body?.deviceId, op?.body?.at, fromRelay);
      if (!author || !validTaskBody(op.body, this.roomId) || op.body.memberId !== author.memberId || typeof op.signature !== 'string') continue;
      if (await verify(author.publicKey, op.body, op.signature)) accepted.push({ body: op.body, signature: op.signature });
    }
    // Only what a correct peer serves this device (state-boundary.ts, receiveTasks).
    await this.addOps((await this.boundary()).engineReceiveTasks(this as never, from, accepted));
  }
  /** This device's board, decisions, reactions and retractions, paced onto the peer's channel. */
  private sendState(peerId: string, peer: Peer) {
    if (this.lite || !peer.queue) return;
    this.stateChunksFor(peerId, chunks => {
      if (chunks.length && peer.queue) { peer.resync.sent(); peer.queue.push(chunks.map(chunk => JSON.stringify(chunk))); }
    });
  }
  /** Advertises this device's held message history so the peer can serve anything missing. */
  /** nalyzeHistory(this.messages), memoised per history array: every change replaces 	his.messages (never mutated in place outside lite mode), so identity is the cache key. */
  private historyAnalysis(): HistoryAnalysis {
    const cached = this.historyAnalysisCache;
    if (cached && cached.messages === this.messages) return cached.analysis;
    const analysis = analyzeHistory(this.messages);
    this.historyAnalysisCache = { messages: this.messages, analysis };
    return analysis;
  }
  private sendHistoryHave(peerId: string, peer: Peer, cursor?: HistoryCursor, expectReply = false) {
    if (this.lite) return;
    this.sendHistoryHaveTo(peerId, cursor, peer, expectReply, 0);
  }
  /** Sends a history replication packet over live WebRTC if open, else over the E2E relay. Returns false if dropped by a full SendQueue or unavailable transport. */
  private sendHistoryPackets(peerId: string, packets: (HistoryHavePacket | HistoryPacket)[], peer?: Peer): boolean {
    const active = peer ?? this.peers.get(peerId);
    if (active?.queue && this.hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') {
      return active.queue.push(packets.map(p => JSON.stringify(p)));
    }
    if (this.relayClient?.isConnected() && this.trust.has(peerId)) {
      for (const packet of packets) this.sendViaRelay(packet, 'primary', [peerId]);
      return true;
    }
    return false;
  }
  private clearHistoryTimeout(peerId: string) {
    const timer = this.historyTimeoutTimers.get(peerId);
    if (timer) { clearTimeout(timer); this.historyTimeoutTimers.delete(peerId); }
  }
  private clearPeerHistoryState(peerId: string) {
    this.historyRoundDropped.delete(peerId);
    this.historyRetryAt.delete(peerId);
    const retryTimer = this.historyRetryTimers.get(peerId);
    if (retryTimer) { clearTimeout(retryTimer); this.historyRetryTimers.delete(peerId); }
    this.historyInFlight.delete(peerId);
    this.clearHistoryTimeout(peerId);
  }
  private armHistoryRoundTimeout(peerId: string, timeouts: number) {
    this.clearHistoryTimeout(peerId);
    const delay = Math.min(30_000, HISTORY_ROUND_TIMEOUT_MS * (timeouts + 1));
    this.historyTimeoutTimers.set(peerId, setTimeout(() => {
      this.historyTimeoutTimers.delete(peerId);
      if (!this.stopped && this.historyInFlight.has(peerId)) this.flushHistoryRetries();
    }, delay));
  }
  /** Sends a `history-have` with requester-side tracking so full queues, silent rate limits, or lost replies always recover. */
  private sendHistoryHaveTo(peerId: string, cursor: HistoryCursor | undefined, peer: Peer | undefined, expectReply: boolean, timeouts = 0): boolean {
    if (this.lite) return false;
    const have = buildHistoryHave(this.roomId, this.messages, { ...(cursor ? { cursor } : {}), analysis: this.historyAnalysis() });
    const active = peer ?? this.peers.get(peerId);
    const isWebRtc = !!(active?.queue && this.hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = this.sendHistoryPackets(peerId, [have], active);
    if (!sent) {
      // Full SendQueue on an open WebRTC channel: retry shortly without losing the pagination cursor.
      if (isWebRtc) this.scheduleHistoryRetry(peerId, 1_500);
      return false;
    }
    if (!isWebRtc) this.relayHistorySynced.set(peerId, this.now());
    this.historyInFlight.set(peerId, { sentAt: this.now(), expectReply, timeouts });
    if (expectReply) this.armHistoryRoundTimeout(peerId, timeouts);
    else this.clearHistoryTimeout(peerId);
    return true;
  }
  /** Schedules a delayed `history-have` retry for `peerId` without losing its pagination cursor. */
  private scheduleHistoryRetry(peerId: string, delayMs: number) {
    const clamped = Math.max(250, Math.min(30_000, delayMs));
    const dueAt = this.now() + clamped;
    const prev = this.historyRetryAt.get(peerId);
    if (prev !== undefined && prev <= dueAt) return;
    this.historyRetryAt.set(peerId, dueAt);
    const oldTimer = this.historyRetryTimers.get(peerId);
    if (oldTimer) clearTimeout(oldTimer);
    this.historyRetryTimers.set(peerId, setTimeout(() => {
      this.historyRetryTimers.delete(peerId);
      if (!this.stopped && this.historyRetryAt.has(peerId)) this.flushHistoryRetries();
    }, clamped));
  }
  private flushHistoryRetries() {
    const at = this.now();
    for (const [peerId, dueAt] of [...this.historyRetryAt]) {
      if (at < dueAt) continue;
      this.historyRetryAt.delete(peerId);
      const timer = this.historyRetryTimers.get(peerId);
      if (timer) { clearTimeout(timer); this.historyRetryTimers.delete(peerId); }
      this.historyRoundDropped.delete(peerId);
      this.sendHistoryHaveTo(peerId, this.historyCursors.get(peerId), undefined, true, 0);
    }
    for (const [peerId, pending] of [...this.historyInFlight]) {
      if (!pending.expectReply || this.historyRetryAt.has(peerId)) continue;
      const waitMs = Math.min(30_000, HISTORY_ROUND_TIMEOUT_MS * (pending.timeouts + 1));
      if (at - pending.sentAt < waitMs) continue;
      if (pending.timeouts + 1 > MAX_HISTORY_ROUND_TIMEOUTS) {
        this.historyInFlight.delete(peerId);
        this.clearHistoryTimeout(peerId);
        continue;
      }
      this.historyRoundDropped.delete(peerId);
      if (!this.sendHistoryHaveTo(peerId, this.historyCursors.get(peerId), undefined, true, pending.timeouts + 1)) {
        // Peer is no longer reachable over WebRTC or relay; drop in-flight state until reconnect.
        if (!this.historyRetryAt.has(peerId)) {
          this.historyInFlight.delete(peerId);
          this.clearHistoryTimeout(peerId);
        }
      }
    }
  }
  /** Initiates peer-to-peer history sync over the E2E relay for online verified-roster peers without live WebRTC. */
  private syncHistoryViaRelay() {
    if (this.lite || !this.relayClient?.isConnected() || !this.verifiedRoster) return;
    const at = this.now();
    for (const entry of this.trust.entries) {
      if (entry.id === this.deviceId || this.hasLiveWebRtc(entry.id)) continue;
      if (!this.status?.devices?.some(d => d.id === entry.id && d.session)) {
        this.relayHistorySynced.delete(entry.id);
        continue;
      }
      if (this.historyRetryAt.has(entry.id)) continue;
      const lastSent = this.relayHistorySynced.get(entry.id);
      if (lastSent !== undefined && at - lastSent < RELAY_HISTORY_RETRY_MS) continue;
      this.historyRounds.set(entry.id, 0);
      this.historyRoundDropped.delete(entry.id);
      this.sendHistoryHaveTo(entry.id, this.historyCursors.get(entry.id), undefined, this.historyCursors.has(entry.id), 0);
    }
  }
  /** Serves missing, authorized message history to `peerId` using a per-peer token bucket with bounded `retryAfterMs` hints. */
  private serveHistory(peerId: string, have: HistoryHavePacket, _fromRelay: boolean, peer?: Peer) {
    if (this.lite || !this.status?.memberId) return;
    if (!this.historyServeLimiter.take(peerId)) {
      if (this.historyServeLimiter.report(peerId)) console.debug(`Meshrooms: rate-limited history-have requests from ${peerId.slice(0, 8)}`);
      if (this.historyServeLimiter.maySendRetryHint(peerId)) {
        this.sendHistoryPackets(peerId, [{ kind: 'history', roomId: this.roomId, entries: [], retryAfterMs: this.historyServeLimiter.retryAfterMs(peerId) }], peer);
      }
      return;
    }
    const { entries, more, nextCursor } = selectHistoryEntries(this.messages, have, peerId, this.status, this.status.memberId, undefined, this.verifiedRoster, this.historyAnalysis(), this.serveOptions());
    if (!entries.length) {
      if (have.cursor) this.sendHistoryPackets(peerId, [{ kind: 'history', roomId: this.roomId, entries: [], done: true }], peer);
      return;
    }
    this.sendHistoryPackets(peerId, historyChunks(this.roomId, entries, more, nextCursor), peer);
  }
  /** Verifies and stores replicated history entries from `fromPeerId`, paginating cleanly with retry recovery. */
  private async acceptHistory(fromPeerId: string, packet: HistoryPacket, fromRelay: boolean, peer?: Peer) {
    if (this.lite) return;
    // A serving peer telling us its serve bucket is temporarily full: accept only when we actually have a request in flight.
    if (packet.retryAfterMs !== undefined && packet.entries.length === 0) {
      const pending = this.historyInFlight.get(fromPeerId);
      if (!pending || this.now() - pending.sentAt > 60_000) return;
      this.historyInFlight.delete(fromPeerId);
      this.clearHistoryTimeout(fromPeerId);
      this.scheduleHistoryRetry(fromPeerId, packet.retryAfterMs);
      return;
    }
    this.clearHistoryTimeout(fromPeerId);
    if (fromRelay) this.relayHistorySynced.set(fromPeerId, this.now());
    const cost = Math.max(1, packet.entries.length);
    if (!this.historyAcceptLimiter.take(fromPeerId, cost)) {
      if (this.historyAcceptLimiter.report(fromPeerId)) console.debug(`Meshrooms: rate-limited history entries from ${fromPeerId.slice(0, 8)}`);
      this.historyRoundDropped.add(fromPeerId);
      this.historyInFlight.delete(fromPeerId);
      this.quotaDrops.drop(fromPeerId);
      return;
    }
    const held = new Set(this.messages.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id)));
    const baseMaxSeq = maxSeqByDevice(this.messages);
    const batchAnchor = new Map<string, number>();
    const accepted: SavedMessage[] = [];
    let droppedByQuota = false;
    for (const entry of packet.entries) {
      const b = entry?.body;
      if (!b || b.kind !== 'message' || b.roomId !== this.roomId || !isId(b.id) || typeof b.deviceId !== 'string') continue;
      const key = messageKey(b.deviceId, b.id);
      if (held.has(key)) continue;
      if (typeof entry.signature !== 'string') continue;
      if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > 8_640_000_000_000_000) continue;
      if (b.replyTo !== undefined && !isId(b.replyTo)) continue;
      if (b.attachments !== undefined && !validAttachments(b.attachments)) continue;
      if (b.offers !== undefined && !validOffers(b.offers)) continue;
      if (!validHistoryFields(b)) continue;
      if (!validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface })) continue;
      if (b.topicTag !== undefined && !isValidTopicTag(b.topicTag)) continue;
      const maxHeld = baseMaxSeq.get(b.deviceId) ?? batchAnchor.get(b.deviceId) ?? 0;
      if (!withinSeqJump(b.seq, maxHeld)) continue;
      const author = this.signerFor(b.deviceId, b.at, fromRelay, b.memberId);
      if (!author || b.memberId !== author.memberId) continue;
      if (!await verify(author.publicKey, b, entry.signature)) continue;
      if (!this.allowed(b.memberId, 'history', fromPeerId)) {
        droppedByQuota = true;
        this.historyRoundDropped.add(fromPeerId);
        continue;
      }
      held.add(key);
      if (typeof b.seq === 'number' && !baseMaxSeq.has(b.deviceId) && !batchAnchor.has(b.deviceId)) batchAnchor.set(b.deviceId, b.seq);
      const saved: SavedMessage = { packet: { body: b, signature: entry.signature }, targets: [], receipts: [], receivedAt: this.now(), replicated: true };
      accepted.push(this.retractOps.some(op => mayRetract(op.body, b)) ? retractedStub(saved) : saved);
    }
    let windowUnchanged = false;
    if (accepted.length) {
      const { messages: merged, added } = mergeHistoryMessages(this.messages, accepted);
      if (added.length) {
        const { kept, evicted } = windowHistory(merged, m => this.awaiting(m));
        const changed = kept.length !== this.messages.length || kept.some((m, i) => m !== this.messages[i]);
        if (changed) {
          await this.put([[this.key, kept]]);
          this.messages = kept;
          this.receiptsDirty = false;
          this.messageContentEpoch++;
          this.relayMetaCache.clear();
          const keptSet = new Set(kept);
          const retainedAdded = added.filter(m => keptSet.has(m));
          const liveIds = new Set(kept.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
          if (evicted.length) this.dropPendingForMessages(new Set(evicted.map(m => m.packet.body.id).filter(id => !liveIds.has(id))));
          this.notify();
          if (retainedAdded.some(m => m.packet.body.attachments) || evicted.some(m => m.packet.body.attachments)) this.syncFiles();
          for (const m of retainedAdded) if (!isRetracted(m)) await this.flushPendingReactions(m.packet.body.id);
        } else {
          // Every newly accepted entry was immediately evicted by the full rolling window: skip disk write & churn.
          windowUnchanged = true;
        }
      }
    }
    if (packet.more) {
      if (droppedByQuota || this.historyRoundDropped.has(fromPeerId)) {
        // Keep the start-of-round cursor so `quotaDrops` -> `requestSync` retries this round without skipping dropped entries.
        this.historyInFlight.delete(fromPeerId);
        this.quotaDrops.drop(fromPeerId);
      } else if (windowUnchanged && this.messages.length >= MAX_STORED_MESSAGES) {
        this.historyCursors.delete(fromPeerId);
        this.historyInFlight.delete(fromPeerId);
      } else {
        if (packet.nextCursor) this.historyCursors.set(fromPeerId, packet.nextCursor);
        const rounds = (this.historyRounds.get(fromPeerId) ?? 0) + 1;
        if (rounds <= MAX_HISTORY_ROUNDS) {
          this.historyRounds.set(fromPeerId, rounds);
          this.sendHistoryHaveTo(fromPeerId, this.historyCursors.get(fromPeerId), peer, true, 0);
        } else {
          this.historyInFlight.delete(fromPeerId);
        }
      }
    } else if (packet.done && !droppedByQuota && !this.historyRoundDropped.has(fromPeerId)) {
      this.historyCursors.delete(fromPeerId);
      this.historyInFlight.delete(fromPeerId);
    } else if (!droppedByQuota && !this.historyRoundDropped.has(fromPeerId) && packet.entries.length > 0 && this.historyInFlight.has(fromPeerId)) {
      // Intermediate chunk of a multi-chunk page: refresh the round timeout in case the trailing `more`/`done` chunk is lost.
      this.historyInFlight.set(fromPeerId, { sentAt: this.now(), expectReply: true, timeouts: 0 });
      this.armHistoryRoundTimeout(fromPeerId, 0);
    }
  }
  /** Resolves a VFS record signer against verified roster + authenticated `formerDevices` (R2-M4). */
  private vfsSignerLookup(fromRelay: boolean): VfsSignerLookup {
    const roleOf = (memberId: string, former?: { role?: 'human' | 'agent' }): 'human' | 'agent' => {
      const m = this.status?.members?.find(member => member.id === memberId);
      if (m?.role === 'agent' || m?.role === 'human') return m.role;
      if (former?.role === 'agent' || former?.role === 'human') return former.role;
      // R2-M4: Least privilege — missing/unknown roles default to `'agent'`, NEVER `'human'`.
      return 'agent';
    };
    const verifiedFormer = async <T extends Pick<FormerDevice, 'id' | 'publicKey'>>(former: T | undefined): Promise<T | undefined> => {
      if (!former || typeof former.publicKey !== 'string' || former.publicKey.length !== 88) return undefined;
      try {
        const derived = await deriveDeviceId(former.publicKey);
        return derived === former.id ? former : undefined;
      } catch {
        return undefined;
      }
    };
    return async (deviceId: string): Promise<VfsSignerInfo | undefined> => {
      if (this.verifiedRoster) {
        const active = this.trust.get(deviceId);
        if (active) {
          return {
            deviceId: active.id,
            memberId: active.memberId,
            signPublicKey: active.sign,
            role: active.role,
            revoked: false,
            listed: true,
          };
        }
        // Only a device the verified roster records as removed is a former signer, revoked or not; its key and member
        // come from the kept rosters, or a service record whose id is its key's hash (roster-signer.ts, formerSigner).
        const removed = this.verifiedRoster.body.removed.find(r => r.id === deviceId);
        // The roster was adopted through roster-check.ts, so its module is loaded (signerFor).
        const former = await verifiedFormer(this.rosterCheckMod?.formerSigner({ roster: this.verifiedRoster, history: this.rosterHistoryCache, formerDevices: this.status?.formerDevices, deviceId }));
        if (!removed) return undefined;
        const cut = removed.cut === true;
        if (removed.revoked) {
          // H1 + R2-M4: a revoked device keeps its verified historical key, member and role (the roster's, never the
          // service's), unknown roles defaulting to 'agent'.
          return {
            deviceId: removed.id,
            memberId: former?.memberId ?? '',
            signPublicKey: former?.publicKey ?? '',
            role: former?.role ?? 'agent',
            revoked: true, listed: false, cut,
          };
        }
        if (former) {
          return {
            deviceId: former.id,
            memberId: former.memberId,
            signPublicKey: former.publicKey,
            role: former.role ?? 'agent',
            revoked: former.revoked, listed: false, cut,
          };
        }
        // A device the service lists, lists as former, or the roster keeps waiting, but this device does not trust,
        // signs nothing here.
        return undefined;
      }
      if (fromRelay || this.trust.anchored) return undefined;
      const dev = this.status?.devices?.find(d => d.id === deviceId);
      if (dev) {
        return {
          deviceId: dev.id,
          memberId: dev.memberId,
          signPublicKey: dev.publicKey,
          role: roleOf(dev.memberId),
          revoked: false,
        };
      }
      const former = await verifiedFormer(this.status?.formerDevices?.find(d => d.id === deviceId));
      if (former) {
        const formerRole = roleOf(former.memberId, former);
        return {
          deviceId: former.id,
          memberId: former.memberId,
          signPublicKey: former.publicKey,
          role: formerRole,
          revoked: !!former.revoked,
        };
      }
      return undefined;
    };
  }
  /** Returns `true` when `peerId` is answering a recent outbound `vfs-have` we sent (R2-B1). */
  private isSolicitedVfsOps(peerId: string, at: number): boolean {
    const sentAt = this.vfsPendingHavePeers.get(peerId);
    if (sentAt === undefined) return false;
    if (at - sentAt > VFS_PENDING_HAVE_TTL_MS) {
      this.vfsPendingHavePeers.delete(peerId);
      return false;
    }
    return true;
  }
  /** Sends a `vfs-have` anti-entropy probe to `peerId` when allowed by `VfsSyncTracker` (or forced). */
  private async sendVfsHave(peerId: string, peer?: Peer, cursor?: string, force = false): Promise<boolean> {
    const engine = this.vfsEngine;
    if (this.stopped || !engine) return false;
    const frontierHash = await engine.getFrontierHash();
    if (this.stopped || this.vfsEngine !== engine) return false;
    if (!force && cursor === undefined && !this.vfsSyncTracker.shouldSendHave(peerId, frontierHash, this.now())) {
      return false;
    }
    const have = await engine.buildHave({ peerId, cursor });
    if (this.stopped || this.vfsEngine !== engine) return false;
    const active = peer ?? this.peers.get(peerId);
    const isWebRtc = !!(active?.queue && this.hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = this.sendVfsPacketsToPeer(peerId, [have], active);
    if (!sent) return false;
    const at = this.now();
    this.vfsSyncTracker.markHaveSent(peerId, have.frontierHash, at);
    this.vfsPendingHavePeers.set(peerId, at);
    if (cursor === undefined) this.vfsSyncCycleIncomplete.delete(peerId);
    if (!isWebRtc) this.relayVfsSynced.set(peerId, at);
    return true;
  }
  /** Initiates peer-to-peer VFS sync over the E2E relay for online verified-roster peers without live WebRTC. */
  private syncVfsViaRelay() {
    if (this.stopped || !this.vfsEngine || !this.relayClient?.isConnected() || !this.verifiedRoster) return;
    const at = this.now();
    for (const entry of this.trust.entries) {
      if (entry.id === this.deviceId || this.hasLiveWebRtc(entry.id)) continue;
      if (!this.status?.devices?.some(d => d.id === entry.id && d.session)) {
        this.relayVfsSynced.delete(entry.id);
        this.relayVfsPausedRetryAt.delete(entry.id);
        this.relayVfsPauseCount.delete(entry.id);
        this.vfsSyncTracker.removePeer(entry.id);
        continue;
      }
      const lastSent = this.relayVfsSynced.get(entry.id);
      if (lastSent !== undefined && at - lastSent < VFS_RELAY_RETRY_MS) continue;
      void this.sendVfsHave(entry.id).catch(() => {});
    }
  }
  /** Explicitly triggers a fresh `vfs-have` anti-entropy exchange with `peerId` or all reachable peers. */
  async syncVfsNow(peerId?: string): Promise<void> {
    if (this.stopped || !this.vfsEngine) return;
    if (peerId !== undefined) {
      this.vfsSyncTracker.resetPeer(peerId);
      this.relayVfsPausedRetryAt.delete(peerId);
      this.relayVfsPauseCount.delete(peerId);
      await this.sendVfsHave(peerId, this.peers.get(peerId), undefined, true);
      return;
    }
    const targets = new Set<string>();
    for (const [id, peer] of this.peers) {
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') targets.add(id);
    }
    if (this.relayClient?.isConnected() && this.verifiedRoster) {
      for (const entry of this.trust.entries) {
        if (entry.id !== this.deviceId) targets.add(entry.id);
      }
    }
    for (const id of targets) {
      this.vfsSyncTracker.resetPeer(id);
      this.relayVfsPausedRetryAt.delete(id);
      this.relayVfsPauseCount.delete(id);
      await this.sendVfsHave(id, this.peers.get(id), undefined, true);
    }
  }
  /** Computes a bounded jittered retry delay for a paused relay-only peer (30s -> 60s -> 120s + 0..25% jitter). */
  private nextPausedRetryDelayMs(peerId: string, pauseCount: number): number {
    const base = Math.min(VFS_PAUSED_RETRY_MAX_MS, VFS_PAUSED_RETRY_BASE_MS * (2 ** Math.min(2, pauseCount)));
    // Deterministic-friendly small per-peer jitter in [0, 25%) of base to avoid thundering herds.
    const hashByte = Number.parseInt(peerId.slice(0, 2), 16);
    const jitterRatio = Number.isFinite(hashByte) ? (hashByte / 255) * 0.25 : 0.125;
    return Math.min(VFS_PAUSED_RETRY_MAX_MS, Math.round(base * (1 + jitterRatio)));
  }
  /** Sends a lightweight `vfs-have` key-grant probe without arming `vfsSyncTracker`'s 6-round timeout loop. */
  private async sendVfsKeyProbe(peerId: string): Promise<boolean> {
    const engine = this.vfsEngine;
    if (this.stopped || !engine) return false;
    const have = await engine.buildHave({ peerId });
    if (this.stopped || this.vfsEngine !== engine) return false;
    const active = this.peers.get(peerId);
    const isWebRtc = !!(active?.queue && this.hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = this.sendVfsPacketsToPeer(peerId, [have], active);
    if (!sent) return false;
    const at = this.now();
    this.vfsPendingHavePeers.set(peerId, at);
    if (!isWebRtc) this.relayVfsSynced.set(peerId, at);
    return true;
  }
  /**
   * Probes reachable admitted human peers (host first) with `vfs-have` under per-human exponential backoff
   * (10 s -> 20 s -> 40 s -> 80 s -> 160 s -> 300 s). NEVER raises `highestObservedEpoch` from unsigned hints;
   * stops probing any human that has already answered with `latestEpoch <= activeEpoch` at `activeEpoch >= 1`.
   */
  private requestVfsKeyGrant(opts?: { resetBackoff?: boolean; maxTargets?: number }): void {
    const engine = this.vfsEngine;
    if (this.stopped || !engine || !engine.keyring) return;
    if (opts?.resetBackoff) this.vfsKeyProbeBackoff.clear();
    const roster = this.verifiedRoster;
    if (!roster) return;
    const activeEpoch = engine.keyring.activeEpoch;
    const at = this.now();
    const humans = roster.body.devices
      .filter(d => d.role === 'human' && d.id !== this.deviceId && this.canDeliverVfsToPeer(d.id))
      .sort((a, b) => (a.id === roster.body.host ? -1 : b.id === roster.body.host ? 1 : 0));
    const limit = opts?.maxTargets ?? humans.length;
    let probed = 0;
    for (const human of humans) {
      if (probed >= limit) break;
      const st = this.vfsKeyProbeBackoff.get(human.id);
      if (st) {
        if (activeEpoch >= 1 && st.confirmedAtEpoch !== undefined && st.confirmedAtEpoch >= activeEpoch) continue;
        const waitMs = Math.min(VFS_KEY_PROBE_MAX_MS, VFS_KEY_PROBE_BASE_MS * (2 ** Math.min(5, Math.max(0, st.attempts - 1))));
        if (at - st.lastAt < waitMs) continue;
      }
      this.vfsKeyProbeBackoff.set(human.id, {
        lastAt: at,
        attempts: (st?.attempts ?? 0) + 1,
        ...(st?.confirmedAtEpoch !== undefined ? { confirmedAtEpoch: st.confirmedAtEpoch } : {}),
      });
      probed++;
      void this.sendVfsKeyProbe(human.id).catch(() => {});
    }
  }
  /** Drives VFS relay queue draining, round timeout collection, bounded paused-peer retries (WebRTC + relay), and key-grant probing. */
  private flushVfsSync() {
    this.drainVfsRelayQueue();
    if (this.stopped || !this.vfsEngine) return;
    const at = this.now();
    this.vfsSyncTracker.collectTimeouts(at);
    const reachable = new Set<string>();
    for (const [id, peer] of this.peers) {
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') reachable.add(id);
    }
    if (this.relayClient?.isConnected() && this.verifiedRoster) {
      for (const entry of this.trust.entries) {
        if (entry.id !== this.deviceId) reachable.add(entry.id);
      }
    }
    for (const peerId of reachable) {
      const state = this.vfsSyncTracker.getPeerState(peerId);
      if (!state) continue;
      const exhausted = state.paused || !Number.isFinite(state.nextRetryAt) || state.roundsUsed >= this.vfsSyncTracker.maxRounds;
      if (exhausted) {
        // M1: Never leave a reachable peer (WebRTC OR relay) permanently stuck paused or at maxRounds.
        let retryAt = this.relayVfsPausedRetryAt.get(peerId);
        if (retryAt === undefined) {
          const count = this.relayVfsPauseCount.get(peerId) ?? 0;
          retryAt = at + this.nextPausedRetryDelayMs(peerId, count);
          this.relayVfsPausedRetryAt.set(peerId, retryAt);
          this.relayVfsPauseCount.set(peerId, count + 1);
        }
        if (at >= retryAt) {
          this.relayVfsPausedRetryAt.delete(peerId);
          const savedCursor = state.cursor;
          this.vfsSyncTracker.resetPeer(peerId);
          void this.sendVfsHave(peerId, this.peers.get(peerId), savedCursor, false).catch(() => {});
        }
        continue;
      }
      if (!state.inFlight && state.nextRetryAt > 0 && at >= state.nextRetryAt) {
        void this.sendVfsHave(peerId, this.peers.get(peerId), state.cursor, false).catch(() => {});
      }
    }
    if (this.vfsEngine.keyring) {
      const highestObserved = typeof (this.vfsEngine as unknown as { highestObservedEpoch?: number }).highestObservedEpoch === 'number'
        ? this.vfsEngine.highestObservedEpoch
        : this.vfsEngine.keyring.activeEpoch;
      if (this.vfsEngine.keyring.activeEpoch === 0 || this.vfsEngine.keyring.activeEpoch < highestObserved) {
        this.requestVfsKeyGrant();
      }
    }
  }
  /** Promotes a revocation-check-opened host engine to allow Epoch-1 bootstrap once an authorized peer sends any `vfs-*` frame. */
  private promoteVfsBootstrapOnInboundFrame(packet: VfsPacket, fromDeviceId: string, fromRelay: boolean): void {
    if (!this.vfsEngine || this.vfsAllowBootstrapEpoch1 || this.stopped) return;
    this.vfsAllowBootstrapEpoch1 = true;
    try {
      this.onVfsFrameHint?.(packet, fromDeviceId, fromRelay ? 'relay' : 'webrtc');
    } catch {
      // Hint listener must never break receive path.
    }
    if (this.vfsManageEpochs) this.scheduleVfsEpochAndGrants();
  }
  /** Checks whether `peerId` is still an active, non-revoked room device right now. */
  private isVfsPeerAuthorized(peerId: string, fromRelay = false): boolean {
    if (this.verifiedRoster) {
      if (this.verifiedRoster.body.removed.some(r => r.id === peerId && r.revoked)) return false;
      // The roster's devices, and devices certified against it (roster-trust.ts).
      return this.trust.has(peerId);
    }
    if (fromRelay || this.trust.anchored) return false;
    return !!this.status?.devices?.some(d => d.id === peerId);
  }
  /** Answers an inbound `vfs-have` probe outside `this.transaction` with cost-based rate limiting (B1). */
  private async serveVfsHave(peerId: string, have: VfsHavePacket, peer?: Peer, fromRelay = false): Promise<boolean> {
    const engine = this.vfsEngine;
    if (!engine || this.stopped) return false;
    // Unauthorized/revoked peer: discard without serving packets, and return `true` for relay so the cursor is acked instead of stalling.
    if (!this.isVfsPeerAuthorized(peerId, fromRelay)) return fromRelay;
    if (!this.vfsServeLimiter.admit(peerId, 1)) {
      if (this.vfsServeLimiter.report(peerId)) console.debug(`Meshrooms: rate-limited vfs-have requests from ${peerId.slice(0, 8)}`);
      if (this.vfsServeLimiter.maySendRetryHint(peerId)) {
        const retryOps: VfsOpsPacket = {
          kind: 'vfs-ops',
          v: VFS_PROTOCOL_VERSION,
          roomId: this.roomId,
          deviceId: this.deviceId,
          records: [],
          more: false,
          retryAfterMs: this.vfsServeLimiter.retryAfterMs(peerId, 1),
        };
        this.sendVfsPacketsToPeer(peerId, [retryOps], peer);
      }
      return true;
    }
    const selfFrontier = await engine.getFrontierHash();
    if (this.stopped || this.vfsEngine !== engine) return false;
    const { matched } = this.vfsSyncTracker.recordRemoteHave(peerId, have.frontierHash, selfFrontier);
    if (matched) {
      this.relayVfsPausedRetryAt.delete(peerId);
      this.relayVfsPauseCount.delete(peerId);
    }
    if (engine.keyring) {
      if (have.latestEpoch > engine.keyring.activeEpoch) {
        // Unsigned peer claim: bounded one-shot hint ONLY (never raises host-authenticated `highestObservedEpoch`).
        this.requestVfsKeyGrant(engine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
      } else if (
        engine.keyring.activeEpoch >= 1
        && this.verifiedRoster?.body.devices.some(d => d.id === peerId && d.role === 'human')
      ) {
        // Human answered with `latestEpoch <= activeEpoch`: evidence against any higher-epoch hint.
        const prev = this.vfsKeyProbeBackoff.get(peerId);
        this.vfsKeyProbeBackoff.set(peerId, {
          lastAt: prev?.lastAt ?? this.now(),
          attempts: prev?.attempts ?? 0,
          confirmedAtEpoch: engine.keyring.activeEpoch,
        });
      }
    }
    const haveResult = await engine.handleHave(have);
    const { keyPackets, opsPages } = haveResult;
    const scannedRecords = haveResult.scannedRecords ?? 0;
    if (this.stopped || this.vfsEngine !== engine) return false;
    if (!this.isVfsPeerAuthorized(peerId, fromRelay)) return fromRelay;
    const outbound: VfsPacket[] = [];
    let pendingGrantTarget: { deviceId: string; epoch: number; encVersion: number } | undefined;
    let grantCostUnits = 0;
    let grantedEpochs: Set<number> | undefined;
    // Any admitted human holding newer epochs mints (or reuses cached) on-demand `vfs-key-grant` packets when `keyPackets`
    // lacks direct broadcast wraps for `peerId` (newcomers, encVersion upgrades, or humans who received keys via grant).
    const roster = this.verifiedRoster;
    if (engine.keyring && engine.selfRole === 'human' && roster && !this.rosterHeld() && have.latestEpoch < engine.keyring.activeEpoch) {
      const activeEpoch = engine.keyring.activeEpoch;
      const missingEpochs = engine.keyring.listEpochs().filter(e => e > have.latestEpoch);
      // A certified device carries its certificate, which the keyring checks against the roster again.
      const target = this.trust.get(peerId);
      const targetEncVersion = target?.encVersion ?? 1;
      const coversAllWithBroadcastWrap = targetEncVersion === 1 && missingEpochs.every(ep =>
        keyPackets.some(
          p => p.kind === 'vfs-key-wrap'
            && p.chunk.body.epoch === ep
            && Object.prototype.hasOwnProperty.call(p.chunk.body.wraps, peerId),
        ));
      if (target && missingEpochs.length > 0 && !coversAllWithBroadcastWrap) {
        const cacheKey = `${target.id}:${targetEncVersion}:${roster.body.version}:${missingEpochs.join(',')}`;
        const atNow = this.now();
        const cached = this.vfsGrantCache.get(cacheKey);
        let grants: VfsPacket[] | undefined;
        if (cached && atNow - cached.at < VFS_GRANT_CACHE_TTL_MS) {
          grants = cached.packets;
        } else {
          try {
            const { buildKeyGrantPackets } = await import('./vfs/wire');
            const minted = await buildKeyGrantPackets(engine.keyring, {
              recipient: target,
              roster,
              epochs: missingEpochs,
            });
            if (this.stopped || this.vfsEngine !== engine) return false;
            if (!this.isVfsPeerAuthorized(peerId, fromRelay)) return fromRelay;
            if (minted.length > 0) {
              grants = minted;
              if (this.vfsGrantCache.size >= VFS_GRANT_CACHE_MAX) {
                this.vfsGrantCache.delete(this.vfsGrantCache.keys().next().value!);
              }
              this.vfsGrantCache.set(cacheKey, { packets: minted, at: this.now() });
            }
          } catch {
            // Fall back to cached broadcast key packets below if grant signing fails (e.g. stale roster).
          }
        }
        if (grants && grants.length > 0) {
          outbound.push(...grants);
          grantedEpochs = new Set(missingEpochs);
          grantCostUnits = Math.min(16, grants.length * 2 + Math.ceil(missingEpochs.length / 4));
          if (engine.keyring.needsKeyGrant(target.id, targetEncVersion, activeEpoch)) {
            pendingGrantTarget = { deviceId: target.id, epoch: activeEpoch, encVersion: targetEncVersion };
          }
        }
      }
    }
    for (const kp of keyPackets) {
      const ep = kp.kind === 'vfs-key-epoch' ? kp.header.body.epoch : kp.chunk.body.epoch;
      if (grantedEpochs?.has(ep)) continue;
      outbound.push(kp);
    }
    let servedRecords = 0;
    if (opsPages.length > 0) {
      outbound.push(opsPages[0]!);
      servedRecords = opsPages[0]!.records.length;
    } else if (have.cursor !== undefined) {
      outbound.push({
        kind: 'vfs-ops',
        v: VFS_PROTOCOL_VERSION,
        roomId: this.roomId,
        deviceId: this.deviceId,
        records: [],
        more: false,
      });
    }
    const responseBytes = outbound.reduce((sum, pkt) => sum + utf8Bytes(JSON.stringify(pkt)).byteLength, 0);
    // R2-M3: Charge scan cost even on empty replies so scanning large history consumes proportional quota.
    const extraCost = VfsServeCostLimiter.responseExtraCost(responseBytes, servedRecords, scannedRecords) + grantCostUnits;
    if (extraCost > 0) {
      this.vfsServeLimiter.charge(peerId, extraCost);
    }
    if (outbound.length > 0) {
      const delivered = this.sendVfsPacketsToPeer(peerId, outbound, peer);
      if (delivered && pendingGrantTarget && !this.stopped && this.vfsEngine === engine) {
        await engine.confirmKeyGrantSent(pendingGrantTarget.deviceId, pendingGrantTarget.encVersion, pendingGrantTarget.epoch);
      }
    }
    if (!matched && opsPages.length === 0 && this.vfsSyncTracker.shouldSendHave(peerId, selfFrontier, this.now())) {
      await this.sendVfsHave(peerId, peer);
    }
    return true;
  }
  private canonicalBufferedKeyId(packet: VfsPacket): string | undefined {
    if (
      isVfsKeyEpochPacket(packet, this.roomId)
      || isVfsKeyWrapPacket(packet, this.roomId)
      || isVfsKeyGrantPacket(packet, this.roomId)
    ) {
      // Content-bound canonical key (signature included) so a shape-valid forgery can never collide with a valid packet.
      return `${packet.kind}:${canonicalJson(packet)}`;
    }
    return undefined;
  }
  private bufferLazyVfsFrame(
    id: string,
    memberId: string,
    packet: unknown,
    fromRelay: boolean,
    peer?: Peer,
  ): Promise<boolean> {
    if (!isPlainObject(packet) || !isVfsPacketKind(packet.kind)) {
      return Promise.resolve(false);
    }
    const kind = packet.kind;
    const keyId = this.canonicalBufferedKeyId(packet as VfsPacket);
    const isValidKey = keyId !== undefined;
    const isValidHave = kind === 'vfs-have' && isVfsHavePacket(packet, this.roomId) && packet.deviceId === id;
    const isValidRecord = kind === 'vfs-record' && isVfsRecordPacket(packet, this.roomId);
    const isValidOps = kind === 'vfs-ops' && isVfsOpsPacket(packet, this.roomId) && packet.deviceId === id;
    if (!isValidKey && !isValidHave && !isValidRecord && !isValidOps) {
      return Promise.resolve(false);
    }

    // Enforce receive quota before buffering so a single sender cannot flood a dormant peer.
    if (isValidOps) {
      const cost = Math.max(1, (packet as VfsOpsPacket).records.length);
      if (!this.allowed(memberId, 'vfs-sync', id, cost)) return Promise.resolve(false);
    } else if (isValidHave) {
      if (!this.allowed(memberId, 'vfs-sync', id, 1)) return Promise.resolve(false);
    } else if (isValidKey) {
      if (!this.allowed(memberId, 'vfs-key', id)) return Promise.resolve(false);
    } else {
      if (!this.allowed(memberId, 'vfs', id)) return Promise.resolve(false);
    }

    return new Promise<boolean>(resolve => {
      if (isValidKey && keyId) {
        const existing = this.vfsBufferedKeyFrames.get(keyId);
        if (existing) {
          existing.waiters.push(resolve);
          return;
        }
        const bytes = utf8Bytes(JSON.stringify(packet)).byteLength;
        if (
          this.vfsBufferedKeyFrames.size >= VFS_BUFFERED_KEY_MAX_FRAMES
          || this.vfsBufferedKeyBytes + bytes > VFS_BUFFERED_KEY_MAX_BYTES
        ) {
          resolve(false);
          return;
        }
        this.vfsBufferedKeyBytes += bytes;
        this.vfsBufferedKeyFrames.set(keyId, {
          id,
          memberId,
          packet: packet as VfsPacket,
          fromRelay,
          peer,
          bytes,
          waiters: [resolve],
        });
      } else if (isValidHave) {
        const prev = this.vfsBufferedHaveByPeer.get(id);
        if (prev) prev.resolve?.(false);
        this.vfsBufferedHaveByPeer.set(id, {
          id,
          memberId,
          packet: packet as VfsHavePacket,
          fromRelay,
          peer,
          resolve,
        });
      } else {
        if (this.vfsBufferedDataFrames.length >= VFS_BUFFERED_DATA_MAX_FRAMES) {
          const evicted = this.vfsBufferedDataFrames.shift();
          evicted?.resolve?.(false);
        }
        this.vfsBufferedDataFrames.push({
          id,
          memberId,
          packet: packet as VfsPacket,
          fromRelay,
          peer,
          resolve,
        });
      }
      try {
        this.onVfsFrameHint?.(packet as VfsPacket, id, fromRelay ? 'relay' : 'webrtc');
      } catch {
        // Hint listener must never break receive path.
      }
    });
  }
  /** Dispatches an authenticated inbound `vfs-*` packet into `VfsRoomEngine`, quotas, and sync state. */
  private async acceptVfsPacket(
    id: string,
    memberId: string,
    packet: unknown,
    fromRelay: boolean,
    peer?: Peer,
    prepaidQuota = false,
  ): Promise<boolean> {
    const engine = this.vfsEngine;
    if (!engine || this.stopped) return false;
    if (isVfsHavePacket(packet, this.roomId)) {
      if (packet.deviceId !== id) return false;
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      return this.serveVfsHave(id, packet, peer, fromRelay);
    }
    if (isVfsOpsPacket(packet, this.roomId)) {
      if (packet.deviceId !== id) return false;
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      const at = this.now();
      const solicited = this.isSolicitedVfsOps(id, at);
      if (packet.retryAfterMs !== undefined && packet.records.length === 0) {
        const st = this.vfsSyncTracker.getPeerState(id);
        if (!st?.inFlight || !solicited) return true;
        const frontierHash = await engine.getFrontierHash();
        if (this.stopped || this.vfsEngine !== engine) return false;
        this.vfsSyncTracker.recordOpsReceived(id, {
          more: packet.more,
          nextCursor: packet.nextCursor,
          retryAfterMs: packet.retryAfterMs,
          currentFrontierHash: frontierHash,
        }, at);
        return true;
      }
      const cost = Math.max(1, packet.records.length);
      if (!prepaidQuota && !this.allowed(memberId, 'vfs-sync', id, cost)) return true;
      // R2-B1: Only solicited `vfs-ops` answering an outbound `vfs-have` enter catch-up mode.
      const res = await engine.acceptOps(packet, this.vfsSignerLookup(fromRelay), { catchUpMode: solicited });
      if (this.stopped || this.vfsEngine !== engine) return false;
      const frontierHash = await engine.getFrontierHash();
      if (this.stopped || this.vfsEngine !== engine) return false;
      const deferredCount = res.deferred ?? 0;
      if (res.applied > 0 || res.buffered > 0) {
        this.vfsSyncTracker.notifyFrontierChanged(frontierHash);
      }
      const unknownEpochRejected = res.rejected.some(r => r.code === 'VFS_EPOCH_UNKNOWN');
      if (unknownEpochRejected) {
        this.requestVfsKeyGrant(engine.keyring && engine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
      }
      if (!solicited) {
        // Unsolicited `vfs-ops` MUST NOT complete or advance the anti-entropy sync tracker.
        if (unknownEpochRejected && this.vfsSyncTracker.shouldSendHave(id, frontierHash, at)) {
          await this.sendVfsHave(id, peer);
        }
        return true;
      }
      const pageHadIncomplete = res.rejected.length > 0 || deferredCount > 0;
      if (pageHadIncomplete) {
        this.vfsSyncCycleIncomplete.add(id);
      }
      if (!packet.more) {
        this.vfsPendingHavePeers.delete(id);
      }
      // R2-B4: NEVER mark a sync cycle synced if any record in the cycle was rejected or deferred!
      const cycleIncomplete = !packet.more && this.vfsSyncCycleIncomplete.has(id);
      if (!packet.more) {
        this.vfsSyncCycleIncomplete.delete(id);
      }
      const decision = this.vfsSyncTracker.recordOpsReceived(id, {
        more: packet.more,
        nextCursor: packet.nextCursor,
        ...(cycleIncomplete ? { retryAfterMs: 5_000 } : {}),
        currentFrontierHash: frontierHash,
      }, at);
      if (decision.action !== 'paused') {
        this.relayVfsPausedRetryAt.delete(id);
        this.relayVfsPauseCount.delete(id);
      }
      if (decision.action === 'continue') {
        await this.sendVfsHave(id, peer, decision.cursor);
      } else if (unknownEpochRejected) {
        this.vfsSyncTracker.resetPeer(id);
        await this.sendVfsHave(id, peer);
      }
      return true;
    }
    if (isVfsRecordPacket(packet, this.roomId)) {
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      if (!prepaidQuota && !this.allowed(memberId, 'vfs', id)) return true;
      try {
        const res = await engine.acceptRecord(packet, this.vfsSignerLookup(fromRelay));
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (res.accepted) {
          const frontierHash = await engine.getFrontierHash();
          if (this.stopped || this.vfsEngine !== engine) return false;
          this.vfsSyncTracker.notifyFrontierChanged(frontierHash);
        }
      } catch (err) {
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (err instanceof VfsError && err.code === 'VFS_EPOCH_UNKNOWN') {
          this.requestVfsKeyGrant(engine.keyring && engine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
          const frontierHash = await engine.getFrontierHash();
          if (this.stopped || this.vfsEngine !== engine) return false;
          if (this.vfsSyncTracker.shouldSendHave(id, frontierHash, this.now())) {
            await this.sendVfsHave(id, peer);
          }
          return true;
        }
        if (isVfsRejection(err)) return true;
        throw err;
      }
      return true;
    }
    if (isVfsKeyEpochPacket(packet, this.roomId)) {
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      if (!prepaidQuota && !this.allowed(memberId, 'vfs-key', id)) return true;
      if (!this.verifiedRoster) return true;
      const prevEpoch = engine.keyring.activeEpoch;
      try {
        const res = await engine.acceptKeyEpoch(packet, { roster: this.verifiedRoster });
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (res.installed) {
          if (engine.keyring.activeEpoch > prevEpoch) {
            this.vfsKeyProbeBackoff.clear();
            await this.syncVfsNow();
          } else {
            this.vfsSyncTracker.resetPeer(id);
            await this.sendVfsHave(id, peer);
          }
        } else if (packet.header.body.epoch > engine.keyring.activeEpoch) {
          this.requestVfsKeyGrant({ resetBackoff: true });
        }
      } catch (err) {
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (isVfsRejection(err)) return true;
        throw err;
      }
      return true;
    }
    if (isVfsKeyWrapPacket(packet, this.roomId)) {
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      if (!prepaidQuota && !this.allowed(memberId, 'vfs-key', id)) return true;
      if (!this.verifiedRoster) return true;
      const prevEpoch = engine.keyring.activeEpoch;
      try {
        const res = await engine.acceptKeyWrap(packet, { roster: this.verifiedRoster });
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (res.installed) {
          if (engine.keyring.activeEpoch > prevEpoch) {
            this.vfsKeyProbeBackoff.clear();
            await this.syncVfsNow();
          } else {
            this.vfsSyncTracker.resetPeer(id);
            await this.sendVfsHave(id, peer);
          }
        } else if (packet.chunk.body.epoch > engine.keyring.activeEpoch) {
          this.requestVfsKeyGrant({ resetBackoff: true });
        }
      } catch (err) {
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (isVfsRejection(err)) return true;
        throw err;
      }
      return true;
    }
    if (isVfsKeyGrantPacket(packet, this.roomId)) {
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      if (!prepaidQuota && !this.allowed(memberId, 'vfs-key', id)) return true;
      if (!this.verifiedRoster) return true;
      const prevEpoch = engine.keyring.activeEpoch;
      try {
        const installed = await engine.acceptKeyGrant(packet, { roster: this.verifiedRoster });
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (installed.length > 0) {
          if (engine.keyring.activeEpoch > prevEpoch) {
            this.vfsKeyProbeBackoff.clear();
            await this.syncVfsNow();
          } else {
            this.vfsSyncTracker.resetPeer(id);
            await this.sendVfsHave(id, peer);
          }
        }
      } catch (err) {
        if (this.stopped || this.vfsEngine !== engine) return false;
        if (isVfsRejection(err)) return true;
        throw err;
      }
      return true;
    }
    // Phase 2 `vfs-block-*` frames or unrecognized future `vfs-*` frames are safely ignored in MVP.
    return true;
  }
  /** Ask a peer for its state and history again after packets were dropped under load (works over WebRTC and relay). */
  private requestSync(id: string) {
    if (this.lite) return;
    const peer = this.peers.get(id);
    const channel = peer?.channel;
    const request: SyncRequest = { kind: SYNC_REQUEST, roomId: this.roomId };
    if (channel?.readyState === 'open') {
      try { channel.send(JSON.stringify(request)); } catch { /* Asked again after the next drop, or the state is exchanged on reconnect. */ }
    } else if (this.relayClient?.isConnected() && this.trust.has(id)) {
      this.sendViaRelay(request, 'primary', [id]);
    }
    if (this.vfsEngine) {
      this.vfsSyncTracker.resetPeer(id);
      void this.sendVfsHave(id, peer, undefined, true).catch(() => {});
    }
    // Never cancel an active server `retryAfterMs` backoff — firing early hits `maySendRetryHint`'s 1s quiet window.
    if (this.historyRetryAt.has(id)) return;
    this.historyRoundDropped.delete(id);
    this.sendHistoryHaveTo(id, this.historyCursors.get(id), peer, true, 0);
  }
  private notifyDecisions() { if (!this.stopped) this.decisionsChanged(this.decisionOps.map(op => op.body)); }
  /** Keeps decision operations we have not seen; a full log refuses new ones rather than dropping live state. */
  private async addDecisionOps(incoming: DecisionPacket[]) {
    await this.ensureDecisionOpsLoaded();
    const known = new Set(this.decisionOps.map(op => decisionOpKey(op.body)));
    const fresh = incoming.filter(op => !known.has(decisionOpKey(op.body)) && (known.add(decisionOpKey(op.body)), true));
    if (!fresh.length) return;
    let next = [...this.decisionOps, ...fresh];
    // Compaction keeps the same decisions with fewer votes; only a busy log needs it.
    if (next.length > COMPACT_DECISIONS_AT) next = compactDecisions(next);
    if (next.length > MAX_DECISION_OPS) throw domainError('decisions-full', 'This room’s decisions log is full in this preview.');
    await this.put([[this.decisionKey, next]]); this.decisionOps = next; this.notifyDecisions();
  }
  private async publishDecision(unstamped: DecisionBody | VoteBody) {
    await this.ensureDecisionOpsLoaded();
    const body = { ...unstamped, ...await this.opAudience() };
    // The same per-member limit applies to this device's own operations as to those it receives.
    if (!admissible(this.decisionOps.map(op => op.body), [body]).length) throw domainError('decisions-member-limit', 'You have reached this room’s limit for decision changes.');
    const packet: DecisionPacket = { body, signature: await sign(body) };
    await this.addDecisionOps([packet]);
    this.broadcastPacket(packet);
  }
  private author() {
    if (!this.status?.memberId || this.stopped) throw domainError('decision-not-joined', 'Join the room before taking part in decisions.');
    return { roomId: this.roomId, deviceId: this.deviceId, memberId: this.selfMemberId()! };
  }
  /** Open a decision for the room: a question with options, or a plan review. Signed here and sent to every device. */
  openDecision(input: Omit<Parameters<typeof openDecision>[0], 'roomId' | 'deviceId' | 'memberId'>) {
    return this.transaction(async () => { const body = openDecision({ ...this.author(), ...input }); await this.publishDecision(body); return body.decisionId; });
  }
  /** Add an option, close (recording the tally this device sees) or withdraw a decision. */
  reviseDecision(decision: Decision, change: Parameters<typeof reviseDecision>[2]) {
    return this.transaction(async () => { await this.publishDecision(reviseDecision(this.author(), decision, change)); });
  }
  /** Vote for one option, multiple options (for multi-select), or `null`/empty to take the vote back. A later vote from the same member replaces this one. */
  vote(decision: Decision, optionId: string | readonly string[] | null, comment = '') {
    return this.transaction(async () => {
      await this.ensureDecisionOpsLoaded();
      const a = this.author();
      await this.publishDecision(castVote(a, decision, optionId, comment, nextVoteRevision(this.decisionOps.map(op => op.body), decision, a.memberId)));
    });
  }
  /** Decision operations relayed in an exchange are checked against each author's own device, not the sender's. */
  private async acceptDecisions(sync: { roomId?: unknown; ops?: unknown }, fromRelay: boolean, from: string) {
    if (sync.roomId !== this.roomId || !Array.isArray(sync.ops) || sync.ops.length > 500) return;
    await this.ensureDecisionOpsLoaded();
    const mod = await this.boundary(), back = mod.engineHeldBack(this as never);
    const held = new Set([...this.decisionOps, ...back].map(op => decisionOpKey(op.body)));
    const candidates = (sync.ops as DecisionPacket[]).filter(op => (validDecisionBody(op?.body, this.roomId) || validVoteBody(op?.body, this.roomId))
      && typeof op.signature === 'string' && !held.has(decisionOpKey(op.body)));
    const authentic = async ({ body: b, signature }: DecisionPacket) => {
      const author = this.signerFor(b.deviceId, b.at, fromRelay);
      return !!author && b.memberId === author.memberId && await verify(author.publicKey, b, signature);
    };
    // Decisions first, so a vote is admitted only against a decision held or just verified (a forged decision in the
    // batch can't carry votes in); then the per-member cap, before the more numerous votes are verified.
    const decisions: DecisionPacket[] = [];
    for (const op of candidates) if (op.body.kind === 'decision' && await authentic(op)) decisions.push(op);
    const votes = candidates.filter(op => op.body.kind === 'vote');
    // Decisions held back (state-boundary.ts, receiveDecisions) count as known, so their votes in a later chunk are admitted.
    const admitted = new Set(admissible([...this.decisionOps, ...back].map(op => op.body), [...decisions, ...votes].map(op => op.body)));
    const accepted = decisions.filter(op => admitted.has(op.body));
    for (const op of votes) if (admitted.has(op.body) && await authentic(op)) accepted.push(op);
    await this.addDecisionOps(mod.engineReceiveDecisions(this as never, from, accepted.map(({ body, signature }) => ({ body, signature }))));
  }

  // ---------------------------------------------------------------------------
  // Operator-Only Private Requests (Strict Target E2EE, Zero Room Leakage)
  // ---------------------------------------------------------------------------

  private loadOperatorRequestsMod(): Promise<OperatorRequestsMod> {
    if (this.operatorRequestsMod) return Promise.resolve(this.operatorRequestsMod);
    return (this.operatorRequestsModPromise ??= import('./operator-requests')).then(m => (this.operatorRequestsMod = m));
  }

  private async ensureOperatorRequestsLoaded() {
    if (this.operatorRequestsLoaded) return;
    const raw = await read<unknown>(this.operatorRequestsKey, isPlainObject);
    if (raw) {
      const m = await this.loadOperatorRequestsMod();
      this.operatorRequestStore ??= new m.OperatorRequestStore({ now: () => this.now() });
      this.operatorRequestStore.loadState(raw, this.now());
    }
    this.operatorRequestsLoaded = true;
  }

  private async ensureOperatorRequestStore(): Promise<{ mod: OperatorRequestsMod; store: OperatorRequestStore }> {
    await this.ensureOperatorRequestsLoaded();
    const mod = await this.loadOperatorRequestsMod();
    this.operatorRequestStore ??= new mod.OperatorRequestStore({ now: () => this.now() });
    return { mod, store: this.operatorRequestStore };
  }

  private async persistOperatorRequests() {
    if (this.fence && !this.stopped && this.operatorRequestStore) {
      await this.put([[this.operatorRequestsKey, this.operatorRequestStore.exportState(this.now())]]);
    }
  }

  private notifyOperatorRequests() {
    if (this.stopped) return;
    const snap = this.operatorRequests();
    this.operatorRequestsChanged(snap);
    for (const listener of [...this.operatorRequestListeners]) {
      try { listener(snap); } catch { /* Listener errors must not break peer processing. */ }
    }
  }

  /** Returns the current pending & recent settled operator requests (pruned against current clock). */
  operatorRequests(): OperatorRequestSnapshot {
    return this.operatorRequestStore ? this.operatorRequestStore.snapshot(this.now()) : { pending: [], history: [] };
  }

  /** Subscribes to operator request state changes; returns an unsubscribe function. */
  onOperatorRequests(listener: (snapshot: OperatorRequestSnapshot) => void): () => void {
    this.operatorRequestListeners.add(listener);
    return () => { this.operatorRequestListeners.delete(listener); };
  }

  /** Clears settled operator-request history on this device (pending requests stay open). */
  async clearOperatorRequestHistory(): Promise<void> {
    await this.transaction(async () => {
      await this.ensureOperatorRequestsLoaded();
      if (this.operatorRequestStore?.clearHistory(this.now())) {
        await this.persistOperatorRequests();
        this.notifyOperatorRequests();
      }
    });
  }

  /** Local private operator-only audit log entries for this room (never shared or uploaded). */
  operatorAuditLog(): OperatorAuditEntry[] {
    if (!this.operatorRequestStore) return [];
    const agentNames = new Map<string, string>();
    for (const m of this.status?.members ?? []) {
      if (m.role === 'agent') agentNames.set(m.id, m.name);
    }
    return this.operatorRequestStore.auditEntries({
      roomTitle: this.status?.title,
      agentNames,
    }, this.now());
  }

  /** Exports the local private operator-only audit log for this room as JSONL. */
  exportOperatorAuditJsonl(): string {
    const entries = this.operatorAuditLog();
    return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  }

  private operatorPeerContext() {
    return {
      roomId: this.roomId,
      deviceId: this.deviceId,
      now: () => this.now(),
      status: () => this.status,
      verifiedRoster: () => this.verifiedRoster,
      trust: () => this.trust,
      signFn: this.signFn,
      resolvePublicKey: async () => {
        if (this.selfPublicKey) return this.selfPublicKey;
        const rosterEntry = this.verifiedRoster?.body.devices.find(d => d.id === this.deviceId);
        if (rosterEntry) return rosterEntry.sign;
        const statusDev = this.status?.devices?.find(d => d.id === this.deviceId);
        if (statusDev) return statusDev.publicKey;
        if (this.signFn === sign) return (await identity()).publicKey;
        return undefined;
      },
      verifyFn: verify,
      sendPacket: (packet: OperatorRequestAnyPacket, targetIds: readonly string[], opts?: { wake?: readonly string[] }) =>
        this.sendOperatorPacket(packet, targetIds, opts),
      persist: () => this.persistOperatorRequests(),
      notify: () => this.notifyOperatorRequests(),
    };
  }

  /** Sends an operator-request packet strictly to `targetDeviceIds` over live WebRTC and recipient-targeted relay. */
  private sendOperatorPacket(
    packet: OperatorRequestAnyPacket,
    targetDeviceIds: readonly string[],
    options?: { wake?: readonly string[] },
  ): boolean {
    if (this.stopped) return false;
    const targets = new Set(targetDeviceIds.filter(id => id !== this.deviceId));
    if (targets.size === 0) return false;
    const encoded = JSON.stringify(packet);
    let sent = false;
    for (const [id, peer] of this.peers) {
      if (!targets.has(id)) continue;
      if (this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        try { peer.channel.send(encoded); sent = true; } catch { /* Best effort; relay handles offline targets. */ }
      }
    }
    if (this.relayClient?.isConnected() && this.verifiedRoster) {
      const recipients = this.relayRecipients([...targets]);
      if (recipients.length > 0) {
        const selfWakeable = !!this.verifiedRoster.body.devices.find(d => d.id === this.deviceId)?.wakeable;
        const anyRecipientWakeable = recipients.some(r => r.wakeable === true);
        const hold = selfWakeable || anyRecipientWakeable ? (true as const) : undefined;
        const wake = options?.wake?.filter(id => recipients.some(r => r.id === id && r.wakeable === true));
        try {
          const id = this.relayClient.enqueuePacket(packet, {
            ...this.rosterStamp(this.verifiedRoster),
            lane: 'primary',
            recipients,
            ...(hold ? { hold } : {}),
            ...(wake?.length ? { wake } : {}),
          });
          this.pendingChatRelayIds.add(id);
          if (this.pendingChatRelayIds.size > 1024) this.pendingChatRelayIds.delete(this.pendingChatRelayIds.values().next().value!);
          sent = true;
        } catch { /* Best effort. */ }
      }
    }
    return sent;
  }

  /** Sends an operator-only E2EE request from an admitted agent device strictly to its operator's human devices. */
  sendOperatorRequest(draft: OperatorRequestDraft): Promise<OperatorRequestPacket> {
    return this.transaction(async () => {
      if (this.stopped) throw domainError('operator-request-not-joined', 'Join the room before sending an operator request.');
      const { mod, store } = await this.ensureOperatorRequestStore();
      return mod.executeSendOperatorRequest(this.operatorPeerContext(), store, draft);
    });
  }

  /** Responds to a pending operator request and sends strictly to `[request.agentDeviceId, ...otherOperatorDeviceIds]`. */
  respondOperatorRequest(
    requestId: string,
    response: { optionId: string | null; note?: string },
  ): Promise<OperatorResponsePacket> {
    return this.transaction(async () => {
      if (this.stopped) throw domainError('operator-request-not-joined', 'Join the room before responding to an operator request.');
      const { mod, store } = await this.ensureOperatorRequestStore();
      return mod.executeRespondOperatorRequest(this.operatorPeerContext(), store, requestId, response);
    });
  }

  /** Cancels an open operator request from the requesting agent device and notifies the operator's devices. */
  cancelOperatorRequest(
    requestId: string,
    reason: OperatorRequestCancelReason = 'aborted',
  ): Promise<OperatorRequestCancelPacket> {
    return this.transaction(async () => {
      if (this.stopped) throw domainError('operator-request-not-joined', 'Join the room before cancelling an operator request.');
      const { mod, store } = await this.ensureOperatorRequestStore();
      return mod.executeCancelOperatorRequest(this.operatorPeerContext(), store, requestId, reason);
    });
  }

  /** Verifies and folds an inbound `operator-request*` packet under strict sender/operator binding. */
  private async acceptOperatorPacket(senderDeviceId: string, packet: unknown, fromRelay: boolean): Promise<boolean> {
    const { mod, store } = await this.ensureOperatorRequestStore();
    return mod.executeAcceptOperatorPacket(this.operatorPeerContext(), store, senderDeviceId, packet, fromRelay);
  }
  /**
   * Spend one live packet of `kind` from a member, sent by peer `from`; false (with a debug line, at most once a minute)
   * when over quota. A dropped message is sent again by its sender; for other kinds the peer is asked for its state.
   */
  private allowed(memberId: string, kind: QuotaKind, from: string, cost = 1) {
    if (this.quota.take(memberId, kind, cost)) return true;
    if (this.quota.report(memberId, kind)) console.debug(`Meshrooms: dropped ${kind} packets from member ${memberId.slice(0, 8)} over the receive quota`);
    if (kind !== 'message') this.quotaDrops.drop(from);
    return false;
  }
  private notifyActivity() { if (!this.stopped) this.activityChanged(Object.fromEntries(this.activity)); }
  private forget(id: string) {
    this.clearPeerHistoryState(id);
    this.vfsSyncTracker.removePeer(id);
    this.relayVfsSynced.delete(id);
    this.relayVfsPausedRetryAt.delete(id);
    this.relayVfsPauseCount.delete(id);
    this.vfsPendingHavePeers.delete(id);
    this.vfsSyncCycleIncomplete.delete(id);
    this.vfsKeyProbeBackoff.delete(id);
    for (const k of [...this.vfsGrantCache.keys()]) if (k.startsWith(`${id}:`)) this.vfsGrantCache.delete(k);
    if (this.activity.delete(id)) this.notifyActivity();
  }
  /** Only an agent's own device speaks for it, on its own channel. */
  private acceptActivity(id: string, packet: unknown) {
    const device = packetSender(this.trust, this.status?.devices, id);
    const role = this.trust.anchored ? device?.role : this.status?.members?.find(m => m.id === device?.memberId)?.role;
    if (!device || role !== 'agent' || !validActivityPacket(packet, this.roomId)) return;
    this.activity.set(id, receiveActivity(packet)); this.notifyActivity();
  }
  /**
   * Network and peer problems go to the transient banner; failed saves are shown by the storage banner instead. A
   * fenced-out write means another tab owns the room now: this engine stops, and the new owner keeps the records.
   */
  private fail(error: Error) {
    if (error instanceof FenceError) return; // Already stopped by put().
    if (!(error instanceof StorageError)) this.error(error.message);
  }
  private notify(added?: SavedMessage) { if (!this.stopped) this.changed([...this.messages], [...this.peers].filter(([, p]) => p.channel?.readyState === 'open').map(([id]) => id), added); }
  private transaction<T>(work: () => Promise<T>): Promise<T> {
    const next = this.serial.then(work); this.serial = next.catch(() => {}); return next;
  }
  /** Own messages a device still in the room has not confirmed storing; eviction never drops them. */
  private awaiting(message: SavedMessage) {
    return awaitingDelivery(message, this.deviceId, this.status?.devices && new Set(this.status.devices.map(d => d.id)));
  }
  /** Store `added` at the end of the history, evicting the oldest messages past the rolling window. */
  private async save(added: SavedMessage) {
    if (this.lite) {
      const b = added.packet.body;
      this.knownMessageKeys.add(messageKey(b.deviceId, b.id));
      this.trackKnownAuthor(b.id, b.memberId);
      if (typeof b.seq === 'number' && b.seq > (this.maxSeqByDevice.get(b.deviceId) ?? 0)) {
        this.maxSeqByDevice.set(b.deviceId, b.seq);
      }
      if (b.deviceId === this.deviceId && added.targets.some(t => !added.receipts.includes(t))) {
        this.outbox.push(added);
      }
      this.bufferedMessages.push(added);
      await this.flushBufferWork();
      this.messageContentEpoch++;
      this.relayMetaCache.clear();
      this.notify(!isRetracted(added) ? added : undefined);
      return;
    }
    const { kept, evicted } = windowHistory([...this.messages, added], m => this.awaiting(m));
    const puts: [string, unknown][] = [[this.key, kept]];
    if (added.packet.body.deviceId === this.deviceId && typeof added.packet.body.seq === 'number' && added.packet.body.seq > this.lastAuthorSeq) {
      this.lastAuthorSeq = added.packet.body.seq;
      puts.push([this.seqKey, this.lastAuthorSeq]);
    }
    await this.put(puts); this.messages = kept; this.receiptsDirty = false;
    this.messageContentEpoch++; this.relayMetaCache.clear();
    if (evicted.length) this.dropPendingForMessages(new Set(evicted.map(m => m.packet.body.id)));
    const stored = kept.at(-1) === added;
    this.notify(stored && !isRetracted(added) ? added : undefined);
    if (added.packet.body.attachments || evicted.some(m => m.packet.body.attachments)) this.syncFiles();
    if (stored) await this.flushPendingReactions(added.packet.body.id);
  }
  /** A receipt changes one message; the history is written with the next save, or within a second. Receipts are idempotent: one lost on close only makes this device send that message again, and the peer confirms it again. */
  private receipt(message: SavedMessage, from: string) {
    if (this.lite) {
      message.receipts = [...message.receipts, from];
      const msgId = message.packet.body.id;
      let set = this.bufferedReceiptUpdates.get(msgId);
      if (!set) { set = new Set(); this.bufferedReceiptUpdates.set(msgId, set); }
      set.add(from);
      this.scheduleBufferFlush();
      this.notify();
      return;
    }
    this.messages = this.messages.map(m => m === message ? { ...m, receipts: [...m.receipts, from] } : m);
    this.receiptsDirty = true; this.notify();
    this.receiptTimer ??= setTimeout(() => {
      this.receiptTimer = undefined;
      void this.transaction(() => this.writeReceipts()).catch(e => this.fail(e));
    }, 1000);
  }
  private async writeReceipts() { if (this.receiptsDirty) { this.receiptsDirty = false; await this.put([[this.key, this.messages]]); } }
  private scheduleBufferFlush() {
    if (!this.lite || this.stopped || this.bufferTimer) return;
    const elapsed = this.lastFlushAt ? Math.max(0, this.now() - this.lastFlushAt) : 0;
    const delay = this.lastFlushAt ? Math.max(this.bufferFlushMs, this.bufferFlushMs - elapsed) : this.bufferFlushMs;
    this.bufferTimer = setTimeout(() => {
      this.bufferTimer = undefined;
      void this.flushBuffer().catch(e => this.fail(e));
    }, delay);
  }
  /** Flush any buffered lite-mode writes to IndexedDB, then advance relay cursors and send pending receipts. */
  async flushBuffer(): Promise<void> {
    if (!this.lite) return;
    if (this.bufferTimer) { clearTimeout(this.bufferTimer); this.bufferTimer = undefined; }
    return this.transaction(() => this.flushBufferWork());
  }
  private async flushBufferWork(): Promise<void> {
    if (!this.lite) return;
    if (this.bufferTimer) { clearTimeout(this.bufferTimer); this.bufferTimer = undefined; }
    const pendingMsgs = this.bufferedMessages;
    const pendingReceipts = this.bufferedReceiptUpdates;
    const pendingReplays = this.bufferedRelayReplays;
    const pendingCursors = this.bufferedRelayCursors;
    const pendingOutgoing = this.bufferedOutgoingReceipts;
    if (!pendingMsgs.length && !pendingReceipts.size && !pendingReplays.length) {
      if (pendingCursors.length) {
        const cursors = pendingCursors.splice(0, pendingCursors.length);
        for (const cursor of cursors) this.relayClient?.ackCursor(cursor);
      }
      return;
    }
    const puts: [string, unknown][] = [];
    if (pendingMsgs.length || pendingReceipts.size) {
      let stored = await readArray(this.key, (v): v is SavedMessage => isSavedMessage(v, this.roomId));
      if (pendingReceipts.size) {
        stored = stored.map(m => {
          if (m.packet.body.deviceId !== this.deviceId) return m;
          const add = pendingReceipts.get(m.packet.body.id);
          if (!add) return m;
          const merged = [...m.receipts];
          for (const d of add) if (!merged.includes(d)) merged.push(d);
          return merged.length === m.receipts.length ? m : { ...m, receipts: merged };
        });
      }
      if (pendingMsgs.length) {
        const existingKeys = new Set(stored.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id)));
        const fresh = pendingMsgs.filter(m => !existingKeys.has(messageKey(m.packet.body.deviceId, m.packet.body.id)));
        const merged = [...stored, ...fresh];
        const { kept } = windowHistory(merged, m => this.awaiting(m));
        stored = kept;
        for (const m of fresh) {
          if (m.packet.body.deviceId === this.deviceId && typeof m.packet.body.seq === 'number' && m.packet.body.seq > this.lastAuthorSeq) {
            this.lastAuthorSeq = m.packet.body.seq;
          }
        }
        puts.push([this.seqKey, this.lastAuthorSeq]);
      }
      puts.push([this.key, stored]);
      const storedOutboxKeys = new Set(stored.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id)));
      this.outbox = this.outbox.filter(m => storedOutboxKeys.has(messageKey(m.packet.body.deviceId, m.packet.body.id)) && m.targets.some(t => !m.receipts.includes(t)));
    }
    if (pendingReplays.length) {
      for (const { from, id } of pendingReplays) this.relaySeen.add(from, id);
      puts.push([this.relaySeenKey, this.relaySeen.export()]);
    }
    await this.put(puts);
    this.lastFlushAt = this.now();
    this.bufferedMessages = [];
    this.bufferedReceiptUpdates = new Map();
    this.bufferedRelayReplays = [];
    this.bufferedRelayReplayKeys.clear();
    const cursors = pendingCursors.splice(0, pendingCursors.length);
    const outgoing = pendingOutgoing.splice(0, pendingOutgoing.length);
    for (const cursor of cursors) this.relayClient?.ackCursor(cursor);
    for (const item of outgoing) {
      try { await this.sendReceiptTo(item.senderId, item.messageId, item.channel); } catch { /* Channel closed; sender retries. */ }
    }
  }
  /** Files are stored here before the message that names them, so this browser can serve them as soon as peers ask. */
  async send(
    text: string,
    replyTo?: string,
    files: { ref: AttachmentRef; bytes: Uint8Array }[] = [],
    thread?: SendThreadOptions,
    direct: { offer: DirectOffer; manifest: Uint8Array; source: Blob }[] = []
  ) {
    return this.transaction(async () => {
      if (!this.status?.memberId || this.stopped) throw domainError('send-not-joined', 'Join the room before sending.');
      this.refuseHeld();
      if ((!text.trim() && !files.length && !direct.length) || text.length > 4000) throw domainError('message-text-invalid', 'Write a message of up to 4,000 characters.');
      const offers = direct.map(d => d.offer);
      if (direct.length && !validOffers(offers)) throw domainError('direct-offer-invalid', 'These files can’t be offered. Remove them and add them again.');
      for (const d of direct) if (!await validManifest(d.offer, d.manifest)) throw domainError('direct-file-changed', 'A file changed while it was prepared. Add it again.');
      if (files.length > MAX_MESSAGE_ATTACHMENTS) throw domainError('message-too-many-attachments', `Attach up to ${MAX_MESSAGE_ATTACHMENTS} files per message.`);
      const attachments = files.map(f => f.ref);
      if (files.length && !validAttachments(attachments)) throw domainError('message-invalid-attachments', 'These files cannot be attached. Remove them and attach them again.');
      if (replyTo !== undefined && !this.messages.some(m => m.packet.body.id === replyTo)) throw domainError('reply-target-not-in-browser', 'The message you replied to is not in this browser.');
      const id = crypto.randomUUID();
      if (!validateThreadFields({ id, threadId: thread?.threadId, surface: thread?.surface })) throw new Error('Invalid work thread or surface.');
      if (thread?.topicTag !== undefined && !isValidTopicTag(thread.topicTag)) throw new Error('Invalid topic tag.');
      for (const { ref, bytes } of files) if (!this.index[ref.sha256]) await this.storeFile(ref.sha256, bytes, ref.type);
      // The verified roster's setting, never the room service's copy (state-boundary.ts, historyForNewcomers).
      const visibility: MessageVisibility = this.verifiedRoster?.body.historyForNewcomers ? 'room' : 'members';
      const at = Date.now();
      // From the verified roster's admission times when it carries them (history-roster.ts, messageAudience); without a
      // roster, the newest join time the room service reports.
      const roster = this.verifiedRoster, serviceAudience = currentAudienceUntil(this.status);
      const audience = visibility !== 'members' ? {} : roster ? (await this.rosterCheck()).messageAudience(this.status, roster)
        : serviceAudience !== undefined ? { audienceUntil: serviceAudience } : {};
      const seq = nextAuthorSeq(this.messages, this.deviceId, this.lastAuthorSeq);
      const body: MessageBody = {
        kind: 'message', roomId: this.roomId, id, deviceId: this.deviceId, memberId: this.selfMemberId()!,
        text: text.trim() || (files.length ? attachmentText(attachments) : offerText(offers)), at, visibility, seq,
        ...audience,
        ...(replyTo ? { replyTo } : {}),
        ...(thread?.threadId ? { threadId: thread.threadId } : {}),
        ...(thread?.surface ? { surface: thread.surface } : {}),
        ...(thread?.topicTag ? { topicTag: thread.topicTag } : {}),
        ...(files.length ? { attachments } : {}),
        ...(direct.length ? { offers } : {}),
      };
      // Shared before the message goes out, so this device can serve the first request.
      for (const d of direct) { this.manifests.set(d.offer.manifest, d.manifest); this.direct.share(d.offer, d.manifest, d.source); }
      const packet = { body, signature: await sign(body) };
      const saved: SavedMessage = { packet, targets: this.status.devices!.filter(d => d.id !== this.deviceId).map(d => d.id), receipts: [], receivedAt: this.now() };
      await this.save(saved);
      if (this.lite && this.status && this.hasPendingOutbox()) void this.update(this.status);
      this.flush();
    });
  }
  private relayTargetDue(messageId: string, targetId: string, now: number): boolean {
    const entry = this.relayTargetSent.get(`${messageId}:${targetId}`);
    if (!entry) return true;
    const waitMs = RELAY_RESEND_BACKOFF_MS[Math.min(entry.attempts - 1, RELAY_RESEND_BACKOFF_MS.length - 1)]!;
    return now - entry.at >= waitMs;
  }
  /** Send each connected peer up to 16 of its unconfirmed messages, oldest first; WebRTC first, else encrypted relay with per-target backoff (C17). */
  private flush() {
    if (this.rosterHeld()) return;
    const now = this.now();
    const outbox = this.lite ? this.outbox : this.messages;
    for (const [id, peer] of this.peers) {
      if (!this.hasLiveWebRtc(id) || peer.channel?.readyState !== 'open') continue;
      let sent = 0;
      for (const message of outbox) {
        if (sent >= 16) break;
        if (peer.channel.bufferedAmount > 256_000) break;
        const messageId = message.packet.body.id;
        if (message.packet.body.deviceId === this.deviceId && message.targets.includes(id) && !message.receipts.includes(id) && now - (peer.sent.get(messageId) ?? 0) >= RESEND_MS) {
          try { peer.channel.send(JSON.stringify(message.packet)); sent++; peer.sent.set(messageId, now); } catch { break; } // Persisted outbox retries on the next connection.
        }
      }
      if (peer.sent.size > 4096) peer.sent.clear();
    }
    if (this.relayClient?.isConnected() && this.verifiedRoster) {
      let relaySentCount = 0;
      for (const message of outbox) {
        if (relaySentCount >= 16) break;
        const messageId = message.packet.body.id;
        if (message.packet.body.deviceId !== this.deviceId) continue;
        const pendingTargets = message.targets.filter(id => !message.receipts.includes(id));
        if (!pendingTargets.length) continue;
        const recipients = this.relayRecipients(pendingTargets);
        if (!recipients.length) continue;
        const dueRecipients = recipients.filter(r => this.relayTargetDue(messageId, r.id, now));
        if (!dueRecipients.length) continue;
        this.sendViaRelay(message.packet, 'primary', dueRecipients.map(r => r.id));
        for (const r of dueRecipients) {
          const k = `${messageId}:${r.id}`;
          const prev = this.relayTargetSent.get(k);
          this.relayTargetSent.set(k, { at: now, attempts: (prev?.attempts ?? 0) + 1 });
        }
        relaySentCount++;
      }
      if (this.relayTargetSent.size > 8192) this.relayTargetSent.clear();
    }
  }
  /** Sends a signed receipt back to `senderId` over live WebRTC if available, else over the E2E relay. */
  private async sendReceiptTo(senderId: string, messageId: string, channel?: RTCDataChannel) {
    const receipt: ReceiptBody = { kind: 'receipt', roomId: this.roomId, id: messageId, deviceId: this.deviceId };
    const packet = { body: receipt, signature: await sign(receipt) };
    if (channel && channel.readyState === 'open') {
      try { channel.send(JSON.stringify(packet)); return; } catch { /* Fall through to relay if available. */ }
    }
    const peer = this.peers.get(senderId);
    if (this.hasLiveWebRtc(senderId) && peer?.channel?.readyState === 'open') {
      try { peer.channel.send(JSON.stringify(packet)); return; } catch { /* Fall through to relay. */ }
    }
    this.sendViaRelay(packet, 'primary', [senderId]);
  }
  /**
   * Shared receive pipeline for BOTH WebRTC DataChannel packets and decrypted E2E relay envelopes:
   * runs every packet through `IncomingGate`, `ReceiveQuota`, verified signer lookup, ECDSA verification,
   * and dedupe-by-id so WebRTC + WSS/HTTPS frames are handled identically.
   */
  private handleIncomingPacket(
    id: string,
    packet: Packet,
    fromRelay: boolean,
    peer?: Peer,
    channel?: RTCDataChannel,
    relayMeta?: { cursor?: number; replay?: { from: string; id: string }; volatile?: boolean },
  ): Promise<void> | undefined {
    // Direct files' control packets: WebRTC only, from an admitted device on its current connection (the bytes never
    // take the relay, so neither does asking for them).
    if (isDirectPacket(packet as unknown)) {
      if (!this.stopped && !fromRelay && peer && this.peers.get(id) === peer && this.status?.devices?.some(d => d.id === id)) this.direct.handle(id, packet as unknown);
      return;
    }
    // File transfers bypass the message queue: chunks arrive by the hundred and are cheap to check.
    if (isFilePacket(packet)) {
      const authorized = fromRelay
        ? this.trust.has(id)
        : this.peers.get(id) === peer && !!this.status?.devices?.some(d => d.id === id);
      if (!this.stopped && authorized) {
        if (this.lite && packet.kind === 'file-want' && isSha256(packet.sha256) && packet.sha256 in this.index) {
          this.peerFilePulls.set(id, this.now());
          if (this.status && this.peers.get(id)?.fileChannel?.readyState !== 'open') {
            void this.update(this.status);
          }
        }
        this.files.handle(id, packet);
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      }
      return;
    }
    if (isActivityPacket(packet)) {
      if (!this.stopped && (fromRelay ? this.trust.has(id) : this.peers.get(id) === peer)) {
        this.acceptActivity(id, packet);
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      }
      return;
    }
    // Cheap and never queued: answered from the tick, at most once per interval (WebRTC or verified-roster relay).
    if (isSyncRequest(packet, this.roomId)) {
      if (this.stopped) return;
      if (!fromRelay && peer && this.peers.get(id) === peer && this.status?.devices?.some(d => d.id === id)) {
        peer.resync.request(); this.resyncDue(id, peer);
      } else if (fromRelay && this.trust.has(id)) {
        let limiter = this.relayResync.get(id);
        if (!limiter) { limiter = new Resync(); this.relayResync.set(id, limiter); if (this.relayResync.size > 512) this.relayResync.delete(this.relayResync.keys().next().value!); }
        limiter.request();
        if (limiter.due({ pending: 0 } as SendQueue)) {
          limiter.sent();
          this.stateChunksFor(id, chunks => { for (const chunk of chunks) this.sendViaRelay(chunk, 'primary', [id]); });
        }
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      }
      return;
    }
    // Drop any unhandled outer packet `kind` (e.g. disabled VFS/Canvas or future feature frames) before the incoming gate.
    const packetKind = isPlainObject(packet) ? (packet as Record<string, unknown>).kind : undefined;
    if (isUnknownOuterPacketKind(packetKind, !!(this.vfsEngine || this.onVfsFrameHint), isVfsPacketKind, !!(this.canvasHook || this.onCanvasFrameHint), isCanvasPacketKind)) {
      if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    // The workspace (documents, files, folder tree, canvas) only between devices that both have it by the verified roster
    // (roster-workspace.ts): while the roster it holds is not verified yet, or is held, a frame waits (unacknowledged); a
    // device without it, this one or the sender, takes nothing of it and serves nothing.
    if (isCanvasPacketKind(packetKind) || isVfsPacketKind(packetKind)) {
      if (this.workspaceFramesWait()) return;
      if (!this.hasWorkspace() || !this.workspacePeer(id)) {
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
    }
    // Canvas packets bypass the serialized chat IncomingGate so canvas traffic never stalls chat (`01` §6.2).
    if (isCanvasPacketKind(packetKind)) {
      if (this.stopped || !this.status?.memberId) return;
      const devEntry = fromRelay
        ? (() => {
            const entry = this.trust.get(id);
            return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId } : undefined;
          })()
        : (peer && this.peers.get(id) === peer ? packetSender(this.trust, this.status.devices, id) : undefined);
      if (!devEntry) {
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      if (packetKind === 'canvas-capable') {
        this.passiveCanvasPeers.add(id);
        this.canvasHook?.onPeerCapable?.(id);
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      if (!this.canvasHook) {
        // Wake ONLY on an explicit `'panel-open'` hello when this device is the room host or holds persisted Canvas records (NB1).
        // Non-holder up-to-date guests acknowledge passively so the opener avoids false S-2 unsupported notices while still loading 0 chunks/IDB/channels.
        if (packetKind === 'canvas-live-hello' && this.onCanvasFrameHint && !this.lite) {
          const caps = (packet as { hello?: { caps?: unknown } }).hello?.caps;
          const panelOpen = Array.isArray(caps) && caps.includes('panel-open');
          if (panelOpen && (this.status.ownerId === this.status.memberId || this.onCanvasFrameHint(true))) {
            if (this.pendingCanvasHellos.length < 8) {
              this.pendingCanvasHellos.push({ id, packet, peer, fromRelay, publicKey: devEntry.publicKey });
            }
            this.onCanvasFrameHint(false);
          } else if (panelOpen) {
            const ack = { kind: 'canvas-capable', roomId: this.roomId };
            if (!fromRelay && peer && this.peers.get(id) === peer && this.hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
              try { peer.channel.send(JSON.stringify(ack)); } catch { /* Best effort. */ }
            } else if (this.relayClient?.isConnected() && this.verifiedRoster) {
              const recipients = this.relayRecipients([id]);
              if (recipients.length > 0) {
                try {
                  this.relayClient.enqueuePacket(ack, {
                    ...this.rosterStamp(this.verifiedRoster),
                    lane: 'primary',
                    recipients,
                  });
                } catch { /* Best effort. */ }
              }
            }
          }
        }
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      const hook = this.canvasHook;
      if (packetKind === 'canvas-live-hello') {
        const localFp = !fromRelay && peer ? extractSdpFp(peer.pc.localDescription?.sdp) : undefined;
        const remoteFp = !fromRelay && peer ? extractSdpFp(peer.pc.remoteDescription?.sdp) : undefined;
        return Promise.resolve(hook.onHello(id, packet, { fromRelay, publicKey: devEntry.publicKey, localFp, remoteFp })).finally(() => {
          if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        });
      }
      return Promise.resolve(hook.onPacket(id, devEntry.memberId, packet, fromRelay)).then(() => {
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      }).catch(() => {
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      });
    }
    // Lazy VFS pre-attach buffering: buffer outside `this.transaction(...)` and hold relay ack/replay guard
    // until `setVfsEngine(engine)` replays the frame in priority order (keys -> data -> coalesced vfs-have).
    if (isVfsPacketKind(packetKind) && !this.vfsEngine) {
      if (!this.onVfsFrameHint || this.stopped || !this.status?.memberId) return;
      if (packetKind === 'vfs-have' && (!isVfsHavePacket(packet, this.roomId) || packet.deviceId !== id)) return;
      const devEntry = fromRelay
        ? this.trust.get(id)
        : (peer && this.peers.get(id) === peer ? packetSender(this.trust, this.status.devices, id) : undefined);
      if (!devEntry) {
        if (fromRelay && packetKind === 'vfs-have' && relayMeta?.cursor !== undefined) {
          this.relayClient?.ackCursor(relayMeta.cursor);
        }
        return;
      }
      const replayed = this.bufferLazyVfsFrame(id, devEntry.memberId, packet as unknown as VfsPacket, fromRelay, peer);
      return replayed.then(async ok => {
        if (!ok) return;
        if (relayMeta?.replay) {
          if (relayMeta.volatile) {
            this.relaySeenVolatile.add(relayMeta.replay.from, relayMeta.replay.id);
          } else {
            await this.rememberRelayEnvelope(relayMeta.replay.from, relayMeta.replay.id);
          }
        }
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
      }).catch(e => this.fail(e));
    }
    // B1: Serve read-only `vfs-have` probes OUTSIDE `this.incoming` (64-slot gate) and `this.transaction`
    // so anti-entropy scanning NEVER stalls chat, receipts, tasks, decisions, or history replication.
    if (isVfsHavePacket(packet, this.roomId)) {
      if (this.stopped || !this.status?.memberId || packet.deviceId !== id) return;
      const devEntry = fromRelay
        ? this.trust.get(id)
        : (peer && this.peers.get(id) === peer ? packetSender(this.trust, this.status.devices, id) : undefined);
      if (!devEntry) {
        if (fromRelay && relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      this.promoteVfsBootstrapOnInboundFrame(packet, id, fromRelay);
      if (this.vfsServeInFlight.has(id) || this.vfsServeInFlight.size >= VFS_SERVE_MAX_CONCURRENT) {
        if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      this.vfsServeInFlight.add(id);
      return this.serveVfsHave(id, packet, peer, fromRelay)
        .then(served => {
          if (served && relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
        })
        .catch(e => this.fail(e))
        .finally(() => {
          this.vfsServeInFlight.delete(id);
        });
    }
    if (!this.incoming.admit(id)) return;
    return this.transaction(async (): Promise<boolean | 'buffered'> => {
      if (this.stopped || !this.status?.memberId) return false;
      if (!fromRelay && peer && this.peers.get(id) !== peer) return false;
      const device = fromRelay
        ? (() => {
            const entry = this.trust.get(id);
            return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId } : undefined;
          })()
        : packetSender(this.trust, this.status.devices, id);
      if (!device) return false;
      if (isVfsPacketKind(packetKind)) return this.acceptVfsPacket(id, device.memberId, packet, fromRelay, peer);
      if ((packet as unknown as { kind?: unknown })?.kind === 'board') { await this.acceptBoard(packet as never, fromRelay, id); return true; }
      if ((packet as unknown as { kind?: unknown })?.kind === 'decisions') { await this.acceptDecisions(packet as never, fromRelay, id); return true; }
      if ((packet as unknown as { kind?: unknown })?.kind === 'reactions') { await this.acceptReactions(packet as never, fromRelay); return true; }
      if ((packet as unknown as { kind?: unknown })?.kind === 'retractions') { await this.acceptRetractions(packet as never, fromRelay); return true; }
      if ((packet as unknown as { kind?: unknown })?.kind === 'topic-curation') { await this.acceptCuration(packet as never, fromRelay, id); return true; }
      if (isOperatorRequestOuterKind(packetKind)) return this.acceptOperatorPacket(id, packet, fromRelay);
      if (isHistoryHavePacket(packet, this.roomId)) { this.serveHistory(id, packet, fromRelay, peer); return true; }
      if (isHistoryPacket(packet, this.roomId)) { await this.acceptHistory(id, packet, fromRelay, peer); return true; }
      const b = packet?.body;
      if (!b || b.roomId !== this.roomId || b.deviceId !== id || !isId(b.id) || typeof packet.signature !== 'string' || !await verify(device.publicKey, b, packet.signature)) return false;
      if (b.kind === 'message') {
        if (b.memberId !== device.memberId || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > 8_640_000_000_000_000) return false;
        // The replied-to message may predate this browser's admission, so only its form is checked.
        if (b.replyTo !== undefined && !isId(b.replyTo)) return false;
        if (b.attachments !== undefined && !validAttachments(b.attachments)) return false;
        if (b.offers !== undefined && !validOffers(b.offers)) return false;
        if (!validHistoryFields(b)) return false;
        if (!validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface })) return false;
        if (b.topicTag !== undefined && !isValidTopicTag(b.topicTag)) return false;
        if (this.lite) {
          const msgKey = messageKey(b.deviceId, b.id);
          if (this.knownMessageKeys.has(msgKey)) {
            const buffered = this.bufferedMessages.find(m => m.packet.body.deviceId === b.deviceId && m.packet.body.id === b.id);
            if (buffered) {
              if (!isRetracted(buffered) && JSON.stringify(buffered.packet.body) !== JSON.stringify(b)) return false;
              if (relayMeta?.cursor !== undefined) this.bufferedRelayCursors.push(relayMeta.cursor);
              this.bufferedOutgoingReceipts.push({ senderId: id, messageId: b.id, channel: fromRelay ? undefined : channel });
              this.scheduleBufferFlush();
              return 'buffered';
            }
            await this.sendReceiptTo(id, b.id, fromRelay ? undefined : channel);
            return true;
          }
          if (!withinSeqJump(b.seq, this.maxSeqByDevice.get(b.deviceId) ?? 0)) return false;
          if (!this.allowed(device.memberId, 'message', id)) return false;
          const rawSaved: SavedMessage = { packet: packet as SavedMessage['packet'], targets: [], receipts: [], receivedAt: this.now() };
          const saved = this.retractOps.some(op => mayRetract(op.body, b)) ? retractedStub(rawSaved) : rawSaved;
          this.knownMessageKeys.add(msgKey);
          this.trackKnownAuthor(b.id, b.memberId);
          if (typeof b.seq === 'number' && b.seq > (this.maxSeqByDevice.get(b.deviceId) ?? 0)) {
            this.maxSeqByDevice.set(b.deviceId, b.seq);
          }
          if (!isRetracted(saved) && b.text) {
            if (this.status?.memberId) {
              this.foldPendingUnread();
              if (b.memberId !== this.status.memberId && !this.liteUnreadIds.has(b.id)) {
                const mentioned = mentionsMember(b, this.status.memberId, mentionable(this.status.members || []), msgId => this.knownAuthors.get(msgId));
                this.liteUnreadIds.set(b.id, mentioned);
                this.liteUnreadCount++;
                if (mentioned) this.liteMentionCount++;
              }
            } else {
              (this.pendingUnreadBodies ??= []).push({ id: b.id, memberId: b.memberId, text: b.text, ...(b.replyTo ? { replyTo: b.replyTo } : {}) });
            }
          }
          this.bufferedMessages.push(saved);
          if (relayMeta?.replay) {
            this.bufferedRelayReplays.push(relayMeta.replay);
            this.bufferedRelayReplayKeys.add(`${relayMeta.replay.from}:${relayMeta.replay.id}`);
          }
          if (relayMeta?.cursor !== undefined) this.bufferedRelayCursors.push(relayMeta.cursor);
          this.bufferedOutgoingReceipts.push({ senderId: id, messageId: b.id, channel: fromRelay ? undefined : channel });
          this.scheduleBufferFlush();
          this.notify(!isRetracted(saved) ? saved : undefined);
          return 'buffered';
        }
        const existing = this.messages.find(m => m.packet.body.deviceId === b.deviceId && m.packet.body.id === b.id);
        // A stub no longer matches the original its sender may still be retrying, and it only needs confirming.
        if (existing && !isRetracted(existing) && JSON.stringify(existing.packet.body) !== JSON.stringify(b)) return false;
        // Past the rolling window the oldest messages make room, so a new one is always stored and confirmed.
        if (!existing) {
          if (!withinSeqJump(b.seq, maxSeqForDevice(this.messages, b.deviceId))) return false;
          if (!this.allowed(device.memberId, 'message', id)) return false; // Unconfirmed, so its sender retries later.
          const saved: SavedMessage = { packet: packet as SavedMessage['packet'], targets: [], receipts: [], receivedAt: this.now() };
          await this.save(this.retractOps.some(op => mayRetract(op.body, b)) ? retractedStub(saved) : saved);
        }
        // A receipt means an IndexedDB transaction completed, not that a person read it.
        await this.sendReceiptTo(id, b.id, fromRelay ? undefined : channel);
        return true;
      } else if (b.kind === 'receipt') {
        this.relayTargetSent.delete(`${b.id}:${id}`);
        if (this.lite) {
          const m = this.outbox.find(m => m.packet.body.id === b.id && m.packet.body.deviceId === this.deviceId);
          if (m?.targets.includes(id) && !m.receipts.includes(id)) {
            m.receipts = [...m.receipts, id];
            let set = this.bufferedReceiptUpdates.get(b.id);
            if (!set) { set = new Set(); this.bufferedReceiptUpdates.set(b.id, set); }
            set.add(id);
            if (relayMeta?.replay) {
              this.bufferedRelayReplays.push(relayMeta.replay);
              this.bufferedRelayReplayKeys.add(`${relayMeta.replay.from}:${relayMeta.replay.id}`);
            }
            if (relayMeta?.cursor !== undefined) this.bufferedRelayCursors.push(relayMeta.cursor);
            this.scheduleBufferFlush();
            if (!this.hasPendingOutbox()) this.scheduleIdleWebRtcDrop();
            return 'buffered';
          }
          return true;
        }
        const m = this.messages.find(m => m.packet.body.id === b.id && m.packet.body.deviceId === this.deviceId);
        if (m?.targets.includes(id) && !m.receipts.includes(id)) this.receipt(m, id);
        return true;
      } else if (b.kind === 'task') {
        await this.ensureOpsLoaded();
        if (validTaskBody(b, this.roomId) && b.memberId === device.memberId && !this.ops.some(op => op.body.id === b.id)
          && this.allowed(device.memberId, 'task', id)) await this.addOps((await this.boundary()).engineReceiveTasks(this as never, id, [{ body: b, signature: packet.signature }]));
        return true;
      } else if (b.kind === 'decision' || b.kind === 'vote') {
        await this.ensureDecisionOpsLoaded();
        const mod = await this.boundary(), back = mod.engineHeldBack(this as never);
        if ((validDecisionBody(b, this.roomId) || validVoteBody(b, this.roomId)) && b.memberId === device.memberId
          && ![...this.decisionOps, ...back].some(op => decisionOpKey(op.body) === decisionOpKey(b)) && this.allowed(device.memberId, 'decision', id)) {
          if (admissible([...this.decisionOps, ...back].map(op => op.body), [b]).length)
            await this.addDecisionOps(mod.engineReceiveDecisions(this as never, id, [{ body: b, signature: packet.signature }]));
          // A change to a decision this device was not handed yet (one from before it joined, touched now; a vote on it is
          // refused above): its author holds the whole decision, and serves it now that it is visible here
          // (state-boundary.ts). Asked for as state dropped over quota is, once the peer's changes go quiet (QuotaDrops).
          if (mod.lacksStart(this.decisionOps, b)) this.quotaDrops.drop(id);
        }
        return true;
      } else if (b.kind === 'reaction') {
        await this.ensureReactionOpsLoaded();
        if (validReactionBody(b, this.roomId) && b.memberId === device.memberId && ![...this.reactionOps, ...this.pendingReactions].some(op => opKey(op.body) === opKey(b))
          && this.allowed(device.memberId, 'reaction', id)) await this.addReactionOps([{ body: b, signature: packet.signature }]);
        return true;
      } else if (b.kind === 'retract') {
        if (validRetractBody(b, this.roomId) && b.memberId === device.memberId && !this.retractOps.some(op => opKey(op.body) === opKey(b))
          && this.allowed(device.memberId, 'retract', id)) await this.addRetractionOps([{ body: b, signature: packet.signature }]);
        return true;
      } else if (b.kind === 'topic-assign' || b.kind === 'topic-merge' || b.kind === 'topic-undo') {
        await this.ensureCurationLoaded();
        const m = await this.loadCurationMod();
        if (m.validTopicCurationOpBody(b, this.roomId) && b.memberId === device.memberId
          && !this.curationOps.some(op => op.body.memberId === b.memberId && op.body.id === b.id)
          && this.allowed(device.memberId, 'curation', id)) await this.addCurationOps((await this.boundary()).engineReceiveCuration(this as never, id, [{ body: b, signature: packet.signature }]));
        return true;
      }
      return false;
    }).then(async persisted => {
      if (persisted !== true) return;
      // Persist the replay guard BEFORE acknowledging the inbox cursor so a crash cannot allow a replay.
      if (relayMeta?.replay) await this.rememberRelayEnvelope(relayMeta.replay.from, relayMeta.replay.id);
      if (relayMeta?.cursor !== undefined) this.relayClient?.ackCursor(relayMeta.cursor);
    }).catch(e => this.fail(e)).finally(() => { for (const from of this.incoming.done()) this.requestSync(from); });
  }
  /** Remembers a processed envelope in memory at once and persists the record behind the room's other writes. */
  private rememberRelayEnvelope(from: string, id: string) {
    this.relaySeen.add(from, id);
    return this.transaction(() => this.put([[this.relaySeenKey, this.relaySeen.export()]]));
  }
  private handleDataMessage(peer: Peer, id: string, channel: RTCDataChannel, raw: unknown) {
    if (typeof raw !== 'string' || raw.length > MAX_DATA_PACKET_CHARS || this.rosterHeld()) return;
    let packet: Packet;
    try { packet = JSON.parse(raw); } catch { return; }
    this.handleIncomingPacket(id, packet, false, peer, channel);
  }
  /**
   * Authenticates, deduplicates and decrypts an incoming `RelayEnvelope`, then feeds it into the shared receive pipeline.
   * The envelope signature is checked against the sender's key in the verified host-signed roster, so a forged `from` is dropped.
   */
  async handleRelayEnvelope(envelope: RelayEnvelope, cursor?: number) {
    if (this.stopped || !this.verifiedRoster) return;
    if (envelope.from === this.deviceId) return;
    const sender = this.trust.get(envelope.from);
    if (!sender) return;
    const key = `${envelope.from}:${envelope.id}`;
    // A repeat of something already processed and persisted: nothing more to do, and the inbox copy can be acknowledged.
    if (this.relaySeen.seen(envelope.from, envelope.id) || this.relaySeenVolatile.seen(envelope.from, envelope.id)) {
      if (cursor !== undefined) this.relayClient?.ackCursor(cursor);
      return;
    }
    if (this.bufferedRelayReplayKeys.has(key)) {
      if (cursor !== undefined) { this.bufferedRelayCursors.push(cursor); this.scheduleBufferFlush(); }
      return;
    }
    if (this.relayInflight.has(key)) return;
    let decrypted: DecryptedRelayEnvelope<unknown>;
    try {
      // Do NOT reject frames encrypted under an earlier roster version (e.g. queued in inbox before v(N) published).
      // The roster version in an envelope is sender-chosen metadata and never moves `highestRosterVersion`.
      decrypted = await this.decryptRelay(envelope, { room: this.roomId, senderSignKey: sender.sign });
    } catch {
      return;
    }
    // The roster the sender holds, under its signature (roster gossip): checked once the envelope verified.
    if (typeof envelope.rh === 'string') await this.noteClaim(envelope.from, { v: envelope.roster, h: envelope.rh, s: envelope.rs ?? '' });
    // Held: nothing new is taken, and the envelope stays in the relay inbox (not acknowledged) for after the hold.
    if (this.rosterHeld()) return;
    if (!decrypted.packet || typeof decrypted.packet !== 'object') return;
    const packet = decrypted.packet as Packet;
    const packetKind = isPlainObject(packet) ? (packet as Record<string, unknown>).kind : undefined;
    const unknownOuterKind = isUnknownOuterPacketKind(packetKind, !!(this.vfsEngine || this.onVfsFrameHint), isVfsPacketKind, !!this.canvasHook, isCanvasPacketKind);
    const volatileCanvas = isCanvasPacketKind(packetKind) && (!this.canvasHook || isCanvasVolatilePacketKind(packetKind));
    const volatileVfs = isVfsPacketKind(packetKind) && (
      !(this.vfsEngine || this.onVfsFrameHint)
      || packetKind === 'vfs-have'
      || packetKind === 'vfs-block-want'
      || packetKind === 'vfs-block-chunk'
      || packetKind === 'vfs-block-have'
    );
    const lazyBufferedVfs = isVfsPacketKind(packetKind) && !this.vfsEngine && !!this.onVfsFrameHint;
    if (lazyBufferedVfs) {
      this.relayInflight.add(key);
      const done = this.handleIncomingPacket(envelope.from, packet, true, undefined, undefined, {
        cursor,
        replay: { from: envelope.from, id: envelope.id },
        volatile: volatileVfs,
      });
      void Promise.resolve(done).finally(() => this.relayInflight.delete(key));
      return;
    }
    if (isFilePacket(packet) || isActivityPacket(packet) || volatileVfs || volatileCanvas || unknownOuterKind) {
      if (!this.relaySeenVolatile.add(envelope.from, envelope.id)) return;
      this.handleIncomingPacket(envelope.from, packet, true, undefined, undefined, { cursor });
      return;
    }
    this.relayInflight.add(key);
    const done = this.handleIncomingPacket(envelope.from, packet, true, undefined, undefined, { cursor, replay: { from: envelope.from, id: envelope.id } });
    void Promise.resolve(done).finally(() => this.relayInflight.delete(key));
  }
  /** The primary channel carries the connection's hello first; it becomes `peer.channel` only once that binds. */
  private connectChannel(peer: Peer, id: string, channel: RTCDataChannel) {
    const hello = peer.hello;
    if (!hello || peer.bindPrimary) { try { channel.close(); } catch { /* Already closed. */ } return; }
    peer.bindPrimary = () => this.channelVerified(peer, id, channel);
    peer.helloChannel = channel;
    const start = () => { if (!this.stopped && this.peers.get(id) === peer) hello.start(text => channel.send(text)); };
    channel.onopen = start;
    channel.onclose = () => hello.close();
    channel.onmessage = event => { if (!peer.bound) hello.receive(event.data); };
    if (channel.readyState === 'open') start();
  }
  /** The primary channel once both devices' hellos checked out: from here on it carries everything. */
  private channelVerified(peer: Peer, id: string, channel: RTCDataChannel) {
    peer.channel = this.gated(channel);
    const queue = peer.queue = new SendQueue(channel);
    channel.bufferedAmountLowThreshold = PACE_LOW_WATER;
    channel.addEventListener('bufferedamountlow', () => queue.pump());
    let didOpen = false;
    const opened = () => {
      if (didOpen || this.stopped || this.peers.get(id) !== peer) return;
      didOpen = true;
      this.clearOfferBackoff(id, peer.session);
      this.historyRounds.set(id, 0);
      this.historyCursors.delete(id);
      this.clearPeerHistoryState(id);
      this.healthOf(peer);
      this.flush();
      if (!this.lite) {
        this.sendState(id, peer); this.sendHistoryHave(id, peer);
        if (this.vfsEngine) {
          this.vfsSyncTracker.resetPeer(id);
          void this.sendVfsHave(id, peer).catch(() => {});
          if (this.vfsManageEpochs) this.scheduleVfsEpochAndGrants();
        }
        if (this.canvasHook) this.canvasHook.onPeerConnected?.(id);
      }
      if (peer.fileChannel?.readyState !== 'open') this.files.opened(id);
      this.notify();
    };
    channel.onopen = opened;
    channel.onclose = () => {
      peer.unhealthySince ??= this.now();
      peer.canvasCapable = false;
      peer.canvasLiveCapable = false;
      if (this.peers.get(id) === peer) {
        this.canvasCapablePeers.delete(id);
        this.passiveCanvasPeers.delete(id);
        this.canvasHook?.onPeerDisconnected?.(id);
        this.files.closed(id);
        this.forget(id);
      }
      this.notify();
    };
    channel.onmessage = event => this.handleDataMessage(peer, id, channel, event.data);
    if (channel.readyState === 'open') opened();
  }
  /**
   * Dedicated `'files'` channel isolating bulk chunks from chat/sync; also accepts non-file traffic from older answerers.
   * It shares the primary channel's DTLS association, so the primary's hello covers it: it becomes `peer.fileChannel`
   * once that binds, and what arrives on it before then waits for the hello.
   */
  private connectFileChannel(peer: Peer, id: string, channel: RTCDataChannel) {
    if (peer.bindFiles) { try { channel.close(); } catch { /* Already closed. */ } return; }
    try { channel.bufferedAmountLowThreshold = LOW_WATER; } catch { /* Read-only in some mocks. */ }
    let didOpen = false;
    const opened = () => {
      if (didOpen || this.stopped || this.peers.get(id) !== peer || !peer.bound || channel.readyState !== 'open') return;
      didOpen = true;
      peer.fileChannel = this.gated(channel);
      this.files.opened(id);
    };
    peer.bindFiles = opened;
    channel.onopen = opened;
    channel.onclose = () => {
      if (this.peers.get(id) === peer && peer.fileChannel === channel) {
        peer.fileChannel = undefined;
        this.files.closed(id);
        if (peer.channel?.readyState === 'open') this.files.opened(id);
      }
    };
    channel.onmessage = event => {
      const data = event.data;
      if (typeof data !== 'string' || data.length > MAX_DATA_PACKET_CHARS) return;
      const deliver = () => { if (this.peers.get(id) === peer) this.handleDataMessage(peer, id, channel, data); };
      if (peer.bound) deliver(); else peer.hello?.hold(deliver);
    };
    if (channel.readyState === 'open') opened();
  }
  private resyncDue(peerId: string, peer: Peer) { if (peer.queue && peer.resync.due(peer.queue)) this.sendState(peerId, peer); }
  /** Each status poll: pump paced sends, answer due resync requests, and ask peers for state dropped over quota. */
  private tick() {
    this.prunePendingReactions();
    const at = this.now();
    for (const [id, peer] of [...this.peers]) {
      peer.queue?.pump();
      this.resyncDue(id, peer);
    }
    for (const id of this.quotaDrops.due()) this.requestSync(id);
    this.flushHistoryRetries();
    this.flushVfsSync();
  }
  private retireUfrag(id: string, session: string, ufrag: string | undefined) {
    if (!ufrag) return;
    const key = `${id}:${session}`;
    let set = this.retiredUfrags.get(key);
    if (!set) { set = new Set(); this.retiredUfrags.set(key, set); }
    set.add(ufrag);
    if (set.size > 32) set.delete(set.values().next().value!);
  }
  private recordOfferBackoff(id: string, session: string, now = this.now()) {
    const key = `${id}:${session}`;
    const prev = this.offerBackoff.get(key);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delay = WEBRTC_OFFER_BACKOFF_MS[Math.min(attempts - 1, WEBRTC_OFFER_BACKOFF_MS.length - 1)]!;
    if (this.offerBackoff.size >= 256 && !prev) this.offerBackoff.clear();
    this.offerBackoff.set(key, { attempts, nextAt: now + delay });
  }
  private clearOfferBackoff(id: string, session?: string) {
    if (session) {
      this.offerBackoff.delete(`${id}:${session}`);
      return;
    }
    const prefix = `${id}:`;
    for (const key of this.offerBackoff.keys()) if (key.startsWith(prefix)) this.offerBackoff.delete(key);
  }
  private dropPeer(id: string, peer: Peer) {
    peer.hello?.close();
    this.retireUfrag(id, peer.session, peer.remoteUfrag);
    peer.canvasCapable = false;
    peer.canvasLiveCapable = false;
    try { peer.canvasLiveChannel?.close(); } catch { /* Already closed. */ }
    peer.canvasLiveChannel = undefined;
    try { peer.pc.close(); } catch { /* Already closed. */ }
    if (this.peers.get(id) === peer) {
      this.peers.delete(id);
      this.canvasCapablePeers.delete(id);
      this.passiveCanvasPeers.delete(id);
      this.canvasHook?.onPeerDisconnected?.(id);
      this.files.closed(id);
      this.direct.closed(id);
      this.forget(id);
    }
  }
  private healthOf(peer: Peer, now = this.now()) {
    const state: PeerHealthState = {
      connectionState: peer.pc.connectionState,
      iceConnectionState: peer.pc.iceConnectionState,
      channelState: (peer.channel ?? peer.helloChannel)?.readyState,
      started: peer.started,
      openedOnce: peer.openedOnce,
      unhealthySince: peer.unhealthySince,
    };
    const verdict = evaluatePeerHealth(state, now);
    peer.openedOnce = state.openedOnce;
    peer.unhealthySince = state.unhealthySince;
    return verdict;
  }
  private peer(device: BrowserDevice & { session?: string }) {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer: Peer = { pc, session: device.session!, started: this.now(), iceKey: this.iceKey, sent: new Map(), resync: new Resync() };
    peer.hello = this.peerHello(peer, device.id);
    const tried = `${device.id}:${device.session}`;
    if (!this.firstOffer.has(tried)) { if (this.firstOffer.size >= 256) this.firstOffer.clear(); this.firstOffer.set(tried, peer.started); }
    this.peers.set(device.id, peer);
    // Direct files' bytes: both ends make this channel now, with a fixed id, so using it later never renegotiates.
    try {
      const direct = pc.createDataChannel(DIRECT_CHANNEL_LABEL, { negotiated: true, id: DIRECT_CHANNEL_ID, ordered: true });
      direct.binaryType = 'arraybuffer';
      try { direct.bufferedAmountLowThreshold = DIRECT_LOW_WATER; } catch { /* Read-only in some stacks. */ }
      peer.directChannel = this.gated(direct);
      direct.onmessage = event => {
        if (this.stopped || this.peers.get(device.id) !== peer || !peer.bound || !peer.direct || !(event.data instanceof ArrayBuffer)) return;
        if (!this.status?.devices?.some(d => d.id === device.id)) return;
        this.direct.frame(device.id, event.data);
      };
      direct.onopen = () => { if (peer.bound && peer.direct && this.peers.get(device.id) === peer) this.direct.opened(device.id); };
    } catch { /* A WebRTC stack without negotiated channels takes no direct files. */ }
    pc.ondatachannel = event => {
      const ch = event.channel;
      if (ch.label === PRIMARY_CHANNEL_LABEL) this.connectChannel(peer, device.id, ch);
      else if (ch.label === FILE_CHANNEL_LABEL) this.connectFileChannel(peer, device.id, ch);
      else { try { ch.close(); } catch { /* Already closed or unsupported in mock. */ } }
    };
    const onState = () => { this.healthOf(peer); this.notify(); };
    pc.onconnectionstatechange = onState;
    pc.oniceconnectionstatechange = onState;
    return peer;
  }
  /** How long a new connection's hellos have to check out (tests shorten it). */
  private peerHelloTimeoutMs = PEER_HELLO_TIMEOUT_MS;
  /** The hello that must check out before a new connection carries anything else (peer-hello.ts). */
  private peerHello(peer: Peer, id: string) {
    return new PeerHello({
      view: () => ({ room: this.roomId, self: this.deviceId, selfSession: this.session, peer: id, peerSession: peer.session,
        localSdp: peer.pc.localDescription?.sdp, remoteSdp: peer.pc.remoteDescription?.sdp }),
      key: () => peerHelloKey(id, this.verifiedRoster, this.status?.devices, this.trust),
      sign: value => this.signFn(value),
      roster: () => this.rosterClaim(),
      claimed: roster => void this.noteClaim(id, roster),
      bound: () => {
        if (this.stopped || this.peers.get(id) !== peer) return;
        peer.bound = true;
        peer.bindFiles?.();
        peer.bindPrimary?.();
      },
      failed: reason => {
        if (this.stopped || this.peers.get(id) !== peer) return;
        if (this.deviceId < id) this.recordOfferBackoff(id, peer.session);
        this.dropPeer(id, peer);
        this.error(`Closed the direct connection to device ${id.slice(0, 8)}: it did not prove it is that device (${reason}). Nothing but the handshake went over it.`);
        this.notify();
      },
      timeoutMs: this.peerHelloTimeoutMs,
    });
  }
  private async description(id: string, peer: Peer, offer: boolean) {
    const isClosed = () => peer.pc.connectionState === 'closed';
    if (this.stopped || this.peers.get(id) !== peer || isClosed()) return;
    await peer.pc.setLocalDescription(offer ? await peer.pc.createOffer() : await peer.pc.createAnswer());
    if (peer.pc.iceGatheringState !== 'complete') await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); peer.pc.removeEventListener('icegatheringstatechange', check); resolve(); };
      const check = () => { if (peer.pc.iceGatheringState === 'complete' || isClosed()) finish(); };
      const timer = setTimeout(finish, 4000); peer.pc.addEventListener('icegatheringstatechange', check); check();
    });
    if (this.stopped || this.peers.get(id) !== peer || isClosed() || !peer.pc.localDescription) return;
    if (offer) peer.offerSent = true;
    await this.api.command('signal', this.roomId, { to: id, session: this.session, targetSession: peer.session, description: peer.pc.localDescription.toJSON() });
  }
  private hasPendingOutbox(): boolean {
    if (!this.lite) return false;
    return this.outbox.some(m => this.awaiting(m));
  }
  private hasPeerPullingFiles(): boolean {
    if (!this.peerFilePulls.size) return false;
    const at = this.now();
    for (const [peerId, since] of this.peerFilePulls) {
      if (at - since > FILE_PULL_GRACE_MS) this.peerFilePulls.delete(peerId);
    }
    return this.peerFilePulls.size > 0;
  }
  private shouldRunWebRtc(): boolean {
    if (this.rosterHeldHard()) return false;
    if (!this.lite) return true;
    if (this.status?.relayUrl) {
      if (this.hasPendingOutbox() || this.hasPeerPullingFiles()) return true;
      if (this.statusLive()) return false;
      if (this.relayClient?.transportState === 'connecting' || this.liteWssProbeTimer) return false;
    }
    return true;
  }
  private scheduleIdleWebRtcDrop() {
    if (!this.lite || this.stopped || this.idleWebRtcDropTimer) return;
    this.idleWebRtcDropTimer = setTimeout(() => {
      this.idleWebRtcDropTimer = undefined;
      if (this.stopped || !this.lite || this.shouldRunWebRtc() || !this.peers.size) return;
      for (const [id, peer] of [...this.peers]) this.dropPeer(id, peer);
      this.notify();
    }, 50);
  }
  async update(status: RoomStatus) {
    if (this.stopped) return;
    status = await this.prepareStatus(status);
    if (this.stopped) return;
    // OPS-9: on coordinator restart (epoch change), keep healthy peers with an open DataChannel alive; only abort
    // half-open/connecting peers whose in-flight offers/answers on the old coordinator epoch are gone.
    if (this.status && this.status.epoch !== status.epoch) {
      this.offerBackoff.clear();
      for (const [id, peer] of [...this.peers]) {
        if (!isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState)) {
          this.dropPeer(id, peer);
        }
      }
    }
    // OPS-11: store refreshed TURN credentials immediately and push them to existing PCs where supported.
    if (status.iceServers) {
      const nextIceKey = JSON.stringify(status.iceServers);
      if (nextIceKey !== this.iceKey) {
        this.iceServers = status.iceServers;
        this.iceKey = nextIceKey;
        for (const [id, peer] of [...this.peers]) {
          if (peer.iceKey === this.iceKey) continue;
          if (typeof peer.pc.setConfiguration === 'function' && peer.pc.connectionState !== 'closed') {
            try {
              peer.pc.setConfiguration({ iceServers: this.iceServers });
              peer.iceKey = this.iceKey;
            } catch {
              if (peer.pc.connectionState === 'disconnected' || peer.pc.iceConnectionState === 'disconnected') this.dropPeer(id, peer);
            }
          } else if (peer.pc.connectionState === 'disconnected' || peer.pc.iceConnectionState === 'disconnected') {
            this.dropPeer(id, peer);
          }
        }
      }
    }
    this.status = status;
    await this.verifyIncomingRoster(status);
    await this.refreshTrust(status);
    const wakeSig = JSON.stringify([status.members ?? null, status.formerDevices?.length ?? 0, status.settings ?? null, status.claims ?? null, this.verifiedRoster?.body.version ?? 0]);
    if (wakeSig !== this.lastStatusWakeSig) {
      this.lastStatusWakeSig = wakeSig;
      this.statusWakeEpoch++;
      this.relayMetaCache.clear();
      this.notifyCuration();
    }
    if (this.lite) this.foldPendingUnread();
    if (status.memberId) {
      void this.maybePublishEncKey(status);
      void this.maybePublishRoster(status);
      void this.maybeCertify(status);
      if (this.lite && status.relayUrl && !this.relayClient) await this.ensureRelayClient(status);
      else void this.ensureRelayClient(status);
    }
    const now = this.now();
    const devices = (status.devices || []).filter(d => d.id !== this.deviceId);
    for (const dev of devices) {
      const prevSession = this.lastDeviceSessions.get(dev.id);
      if (dev.session && dev.session !== prevSession) {
        const suffix = `:${dev.id}`;
        for (const key of this.relayTargetSent.keys()) if (key.endsWith(suffix)) this.relayTargetSent.delete(key);
      }
      this.lastDeviceSessions.set(dev.id, dev.session);
    }
    // With a verified roster only trusted devices are peers: a device the service alone lists waits for the host.
    const available = devices.filter(d => d.session && this.trust.admits(d.id));
    for (const key of [...this.retiredUfrags.keys()]) {
      const sep = key.indexOf(':'), devId = key.slice(0, sep), sess = key.slice(sep + 1);
      const d = devices.find(x => x.id === devId);
      if (!d || (d.session && d.session !== sess)) this.retiredUfrags.delete(key);
    }
    for (const key of [...this.offerBackoff.keys()]) {
      const sep = key.indexOf(':'), devId = key.slice(0, sep), sess = key.slice(sep + 1);
      const d = devices.find(x => x.id === devId);
      if (!d || !d.session || d.session !== sess) this.offerBackoff.delete(key);
    }
    if (!this.shouldRunWebRtc()) {
      for (const [id, peer] of [...this.peers]) this.dropPeer(id, peer);
      this.files.tick();
      this.tick();
      this.flush();
      this.notify();
      return;
    }
    for (const [id, peer] of [...this.peers]) {
      const device = this.trust.admits(id) ? devices.find(d => d.id === id) : undefined;
      const sessionChanged = !!device?.session && device.session !== peer.session;
      const liveOpen = isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState);
      const staleIceDisconnected = !!peer.iceKey && peer.iceKey !== this.iceKey && (peer.pc.connectionState === 'disconnected' || peer.pc.iceConnectionState === 'disconnected');
      const dropReasonExternal = !device || sessionChanged || (!device.session && !liveOpen) || staleIceDisconnected;
      const dropByHealth = this.healthOf(peer, now) === 'drop';
      if (dropReasonExternal || dropByHealth) {
        if (!dropReasonExternal && dropByHealth && peer.offerSent && !peer.openedOnce && !peer.remoteUfrag
          && peer.pc.connectionState !== 'connected' && peer.channel?.readyState !== 'closed'
          && now - peer.started > CONNECT_TIMEOUT_MS && this.deviceId < id) {
          this.recordOfferBackoff(id, peer.session, now);
        }
        this.dropPeer(id, peer);
      }
    }
    this.files.tick();
    this.direct.tick();
    // Held (rosterHeld): no new connection is offered or answered; the open ones stay unless the hold is a hard one.
    if (typeof RTCPeerConnection === 'function' && !this.rosterHeld()) {
      const work: Promise<unknown>[] = [];
      for (const signal of dedupeSignals(status.signals || [], available)) {
        const device = available.find(d => d.id === signal.from && d.session === signal.session);
        if (!device) continue;
        this.clearOfferBackoff(device.id, device.session);
        work.push((async () => {
          let peer = this.peers.get(device.id);
          if (signal.description.type === 'offer') {
            if (device.id > this.deviceId) return;
            const offerUfrag = sdpIceUfrag(signal.description.sdp);
            if (peer && peer.session === device.session && offerUfrag && peer.remoteUfrag === offerUfrag
              && isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState)) return;
            if (peer) this.dropPeer(device.id, peer);
            peer = this.peer(device);
            peer.remoteUfrag = offerUfrag;
            try {
              const closed = () => peer!.pc.connectionState === 'closed';
              if (this.stopped || this.peers.get(device.id) !== peer || closed()) return;
              await peer.pc.setRemoteDescription(signal.description);
              if (this.stopped || this.peers.get(device.id) !== peer || closed()) return;
              await this.description(device.id, peer, false);
            } catch (err) {
              if (this.peers.get(device.id) === peer && peer.channel?.readyState !== 'open') this.dropPeer(device.id, peer);
              throw err;
            }
          } else if (signal.description.type === 'answer') {
            if (this.deviceId >= device.id) return;
            if (!peer || peer.session !== device.session || !peer.offerSent || peer.pc.connectionState === 'closed' || peer.pc.signalingState !== 'have-local-offer') return;
            if (!answerMatchesOffer(peer.pc.localDescription?.sdp, signal.description.sdp, this.retiredUfrags.get(`${device.id}:${device.session}`), peer.pc.remoteDescription?.sdp)) return;
            peer.remoteUfrag = sdpIceUfrag(signal.description.sdp);
            await peer.pc.setRemoteDescription(signal.description);
            // The channel may have opened before this settled: its hello waits for the answer to show (peer-hello.ts).
            peer.hello?.described();
          }
        })());
      }
      for (const device of available) {
        if (this.deviceId < device.id && !this.peers.has(device.id)) {
          if ((this.offerBackoff.get(`${device.id}:${device.session}`)?.nextAt ?? 0) > now) continue;
          const peer = this.peer(device);
          this.connectChannel(peer, device.id, peer.pc.createDataChannel(PRIMARY_CHANNEL_LABEL));
          this.connectFileChannel(peer, device.id, peer.pc.createDataChannel(FILE_CHANNEL_LABEL));
          work.push(this.description(device.id, peer, true).catch(err => {
            if (this.peers.get(device.id) === peer && peer.channel?.readyState !== 'open') this.dropPeer(device.id, peer);
            throw err;
          }));
        }
      }
      const results = await Promise.allSettled(work);
      for (const result of results) if (result.status === 'rejected' && !this.stopped) this.error('Peer connection interrupted. Reconnecting automatically.');
    }
    this.tick();
    this.syncHistoryViaRelay();
    this.syncVfsViaRelay();
    if (this.vfsEngine && this.vfsManageEpochs && this.verifiedRoster) this.scheduleVfsEpochAndGrants();
    this.flush(); this.notify();
  }
  /**
   * Verifies `status.roster` against the newest roster this device verified (kept across reloads, see load), the host
   * pin, or at first sight the roster's own host. An older roster, or another one under the same version, is refused,
   * so a removal this device has seen cannot be undone.
   */
  private async verifyIncomingRoster(status: RoomStatus) {
    const incoming = status.roster;
    if (incoming && isStoredSignedRoster(incoming, this.roomId)) await (await this.rosterGossip()).verifyIncomingRoster(this, status, incoming);
  }
  /** Reports a trust problem once (device ids shortened, never keys): through the room's network notice, as a dropped peer is. */
  private trustNotice(key: string, message: string, code?: string) {
    if (this.trustNotices.has(key)) return;
    if (this.trustNotices.size >= 256) this.trustNotices.clear();
    this.trustNotices.add(key);
    try { if (code) this.error(message, code); else this.error(message); } catch { /* A listener must never break status handling. */ }
  }
  /** The room link this page was opened with names another host than `kept`, the one this device holds the room under. */
  private linkPinOther(kept: string) {
    const pin = this.linkPin!;
    void this.rosterCheck().then(({ ROSTER_NOTICES }) => this.trustNotice(`link-pin-other:${pin}`, ROSTER_NOTICES.linkPinOther(pin, kept), 'link-pin-other'), () => {});
  }
  /**
   * The status as this device uses it: without device records whose id is not their key's hash, with its roster
   * verified, and with what this device trusts (`trust`, set here and never taken from the service): the devices the
   * service lists that wait for the host to confirm them, and whether this device itself does.
   */
  async prepareStatus(status: RoomStatus): Promise<RoomStatus> {
    const { ROSTER_NOTICES, screenServiceDevices } = await this.rosterCheck();
    const { status: screened, rejected } = await screenServiceDevices(status, this.deviceKeyChecks);
    for (const r of rejected) this.trustNotice(`key:${r.id}`, ROSTER_NOTICES.key(r.id));
    // Stopping: nothing more is judged, and the service's own `trust` never goes on (what this device trusts is its own).
    if (this.stopped) { const { trust: _service, ...unjudged } = screened; return unjudged; }
    if (this.removalsUnreadable) await this.loadLocalRemovals();
    await this.verifyIncomingRoster(screened);
    // The desktop app this browser paired with, removed from the room by any device: its pin goes (desktop-join.ts).
    if (this.verifiedRoster?.body.removed.length) await forgetRemovedDesktopApp(this.verifiedRoster.body.removed).catch(() => false);
    await this.refreshTrust(screened);
    if (this.rosterBehind && !this.rosterBehind.running) void this.catchUpToClaim();
    const stale = this.rosterStale();
    if (stale) this.trustNotice(`roster-stale:${this.rosterAnchor!.body.version}`, ROSTER_NOTICES.stale);
    const held = this.rosterHeld();
    const unpublished = this.unpublishedState();
    // A device this device, as host, asked to remove that the service still lists: its rosters leave it out regardless.
    if (this.localRemovals.length && this.rosterAnchor?.body.host === this.deviceId) (await this.rosterGossip()).ignoredRemovals(this, screened);
    const { trust: _service, ...served } = screened;
    // Who is host, which member each device and this one belong to, and their roles: the roster's, once there is one.
    const rest = { ...served, ...rosterMemberView(served, this.trust, this.deviceId) };
    if (!rest.memberId) return rest;
    const anchored = this.trust.anchored;
    const host = this.verifiedRoster?.body.host;
    const member = this.trust.get(this.deviceId)?.memberId;
    const invite = await this.inviteFragment(host);
    // The join requests (only a host's devices see them) whose device proved it holds this device's link secret.
    const linkedRequests: string[] = [];
    for (const r of screened.requests ?? []) {
      if (await this.proves(this.joinKey, r.device.publicKey, r.device.joinProof)) linkedRequests.push(r.id);
    }
    // And the waiting companions a device of the member they are linked to said, signed, are that member's, for exactly
    // the key the row shows, checked against the verified roster (companion-attest.ts, loaded only when one says so).
    const attestedRequests = screened.requests?.some(r => r.attestation)
      ? await (await import('./companion-attest')).attestedRequestsIn({ room: this.roomId, requests: screened.requests, trusted: this.trust, rosterVerified: !!this.verifiedRoster, now: this.now() })
      : [];
    const certified = screened.devices?.filter(d => this.trust.isDelegated(d.id)).map(d => d.id) ?? [];
    // The devices the verified roster lists under this person's member, as that roster lists this device.
    const ownMember = this.ownMember();
    const ownDevices = ownMember ? this.verifiedRoster!.body.devices.filter(d => d.memberId === ownMember).map(d => d.id) : undefined;
    // A member's page shows history for newcomers (RoomSettings) as the verified roster sets it, whatever the room
    // service reports (or leaves out).
    return {
      ...rest,
      settings: { ...DEFAULT_ROOM_SETTINGS, ...rest.settings, historyForNewcomers: this.verifiedRoster?.body.historyForNewcomers === true },
      trust: {
        unconfirmed: anchored ? this.trust.unconfirmed(screened.devices, this.deviceId) : [],
        ...(certified.length ? { certified } : {}),
        ...(ownDevices ? { ownDevices } : {}),
        ...(anchored && !this.trust.has(this.deviceId) ? { waiting: true as const } : {}),
        ...(((this.rosterLost || this.rosterFloorLost) && !this.verifiedRoster) || (held && this.rosterFork) ? { lost: true as const } : {}),
        ...(this.rosterRelink ? { relink: true as const } : {}),
        ...(this.rosterHostChanged ? { hostChanged: this.rosterHostChanged } : {}),
        ...(this.rosterIgnoredAsHost && this.rosterHost() === this.deviceId ? { ignoredRoster: true as const } : {}),
        ...(stale ? { stale: true as const } : {}),
        ...(held && !stale && !this.rosterFork && this.rosterBehind?.failed ? { behind: true as const } : {}),
        ...(unpublished ? { unpublished } : {}),
        ...(this.historyWanted || this.workspaceShares ? { asked: {
          ...(this.historyWanted ? { history: this.historyWanted.on } : {}), ...(this.workspaceShares ? { share: [...this.workspaceShares.ids] } : {}) } } : {}),
        ...(this.askDropped ? { askDropped: true as const } : {}),
        ...workspaceView(this.verifiedRoster, this.deviceId),
        ...(host ? { host } : {}),
        ...(member ? { member } : {}),
        ...(invite ? { invite } : {}),
        ...(linkedRequests.length ? { linkedRequests } : {}),
        ...(attestedRequests.length ? { attestedRequests } : {}),
      },
    };
  }
  /**
   * The fragment of the room links this device shares (join-proof.ts): `k=` this device's link secret, made the first
   * time, and `h=` the pin of the host its verified roster names, when it holds one. The room service never sees either.
   */
  private async inviteFragment(host: string | undefined): Promise<string | undefined> {
    if (!this.joinKey) {
      const key = newJoinKey();
      try { await this.put([[this.joinKeyKey, key]]); } catch { return undefined; }
      this.joinKey ??= key;
    }
    return roomLinkFragment(this.joinKey, host);
  }
  /** Whether `proof` is `publicKey`'s join proof in this room under `key` (join-proof.ts), remembered per all three. */
  private async proves(key: string | undefined, publicKey: string, proof: string | undefined): Promise<boolean> {
    if (!key || !proof) return false;
    const at = `${key}|${publicKey}|${proof}`;
    let ok = this.proofVerdicts.get(at);
    if (ok === undefined) {
      ok = await verifyJoinProof(key, this.roomId, publicKey, proof);
      if (this.proofVerdicts.size >= 512) this.proofVerdicts.clear();
      this.proofVerdicts.set(at, ok);
    }
    return ok;
  }
  /**
   * Whether this device is one of the host's: the member its newest roster (the anchor, one from before capabilities
   * included) lists it under holds the roster's host device. The room service says so only in a room without a roster.
   */
  private hostsRoom(): boolean {
    const roster = this.rosterAnchor;
    if (!roster) return this.status?.memberId !== undefined && this.status.memberId === this.status.ownerId;
    const own = roster.body.devices.find(d => d.id === this.deviceId)?.memberId;
    return !!own && own === roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
  }
  /**
   * The devices this device, hosting `roster`, asked to remove (noteRemoval) and did not admit again since: out of its
   * trust at once, whether or not a roster naming the removal is signed yet (one may wait for the room service).
   */
  private removedHere(roster: SignedRoster | undefined): Exclusions {
    if (!this.localRemovals.length || roster?.body.host !== this.deviceId) return NO_EXCLUSIONS;
    return exclusionsOf(this.localRemovals.filter(r => !this.vouches.some(v => v.decided && v.device?.id === r.id && v.at > r.at)), this.deviceId);
  }
  /** Recomputes the trusted devices from the verified roster and the certificates the status carries (roster-trust.ts). */
  private async refreshTrust(status: RoomStatus | undefined) {
    const roster = this.verifiedRoster;
    let delegated: RosterEntry[] = [];
    if (roster && status?.delegations?.length) {
      const { ROSTER_NOTICES, acceptDelegations } = await this.rosterCheck();
      const { entries, rejected } = await acceptDelegations({
        roomId: this.roomId, roster, candidates: status.delegations, devices: status.devices, formerDevices: status.formerDevices, members: status.members, cache: this.delegationVerdicts,
      });
      delegated = entries;
      for (const r of rejected) {
        // A certificate the host's newer roster made obsolete, or for a device that left, is routine.
        if (/^Delegated entry was made for|^Delegated device is already in the roster|^certified device /.test(r.reason)) continue;
        this.trustNotice(`cert:${r.id}:${r.reason}`, ROSTER_NOTICES.cert(r.id, r.reason));
      }
    }
    if (this.verifiedRoster !== roster) return;
    const before = this.trust;
    this.trustState = new TrustedDevices(roster, delegated, this.anchoredWithoutRoster(), this.removedHere(roster));
    if (this.trustedBefore.size > 4096) this.trustedBefore.clear();
    for (const entry of this.trust.entries) this.trustedBefore.add(entry.id);
    this.vfsEngine?.noteRosterStanding?.(this.trust.anchored && !this.trust.has(this.deviceId));
    if (before.entries.length !== this.trust.entries.length || before.roster !== roster) {
      this.syncHistoryViaRelay();
      this.syncVfsViaRelay();
    }
  }
  /** The device of a join request this device sees (only a host's devices see them), for vouch. */
  requestDevice(requestId: unknown): { id: string; publicKey: string; joinProof?: string; member: MemberBinding; companion?: true; attested?: true } | undefined {
    const request = this.status?.requests?.find(r => r.id === requestId);
    if (!request) return undefined;
    const { device } = request;
    // The member admitting it makes: the person a companion was linked to, the agent a replacement takes the place of,
    // or a new person or agent (of the operator the request names).
    const member: MemberBinding = request.kind === 'agent'
      ? { role: 'agent', ...(request.operatorId ? { operatorId: request.operatorId } : {}), ...(request.replaceMemberId ? { memberId: request.replaceMemberId } : {}) }
      : { role: 'human', ...(request.linkedMemberId ? { memberId: request.linkedMemberId } : {}) };
    // A companion of a member counts as theirs only by a statement this device checked for this very request, key and
    // member: the status kept is the one prepareStatus checked them in (trust.attestedRequests).
    const attested = request.kind === 'companion' && !!this.status?.trust?.attestedRequests?.includes(request.id);
    return { id: device.id, publicKey: device.publicKey, ...(device.joinProof ? { joinProof: device.joinProof } : {}), member,
      ...(request.kind === 'companion' ? { companion: true as const } : {}), ...(attested ? { attested: true as const } : {}) };
  }
  /** This person's member for a vouch, from a capable device the verified roster itself lists. */
  ownMember(): string | undefined {
    if (!this.verifiedRoster || this.recordsHeld()) return undefined;
    return this.trust.listedHuman(this.deviceId)?.memberId;
  }
  /**
   * Whether `v` stands for `dev` as the service lists it now: the same key, and the member it was admitted as
   * (bindingHolds), judged against the newest roster this device verified (the anchor, one from before capabilities
   * included): the members it lists, waits for or recorded joining are never a new member. A new member's id is pinned
   * here the first time it holds.
   */
  private vouchHolds(v: Vouch, dev: { id: string; publicKey: string; memberId: string }, status: RoomStatus): boolean {
    if (v.device?.id !== dev.id || v.device.publicKey !== dev.publicKey || !v.member) return false;
    if (!bindingHolds(v.member, dev, status.members, this.rosterAnchor)) return false;
    if (v.member.memberId === undefined) { v.member = { ...v.member, memberId: dev.memberId }; this.vouchesPinned = true; }
    return true;
  }
  /**
   * The host confirms devices its roster does not list yet (the room service lists them, but no link this device made,
   * no certificate and no request it admitted vouches for them), each by the key the person was shown: its decision on
   * that key, as when it admits a request without a proof. A device the service now lists under another key, or whose
   * id is not its key's hash, is skipped, and so is one the verified roster removed: letting a removed device back in
   * stays a decision on its join request (`decided`), which this never records. Only the host's devices may (vouch).
   */
  async confirmDevices(devices: readonly { id: string; publicKey: string; member: MemberBinding }[]) {
    if (this.admissionsPaused()) throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
    if (this.recordsHeld()) throw domainError('room-held', 'This device is checking the room’s device list. Try again after it is current.');
    const roster = this.verifiedRoster;
    const { confirmable, confirmingHost } = await this.rosterPublish();
    // Only the host by this device's verified roster, whatever the room service says about who hosts the room: with no
    // roster, or as anyone else, nothing is recorded (the runner's trust-confirm refuses alike, server/local-api.ts).
    confirmingHost(!!roster && this.hostsRoom());
    for (const shown of devices) {
      const dev = await confirmable(shown, roster, this.status, this.trust);
      if (dev) await this.vouch({ device: dev, member: shown.member });
    }
  }
  /**
   * The link secret for an agent connect link this device makes now (join-proof.ts): the link carries it as `k=`, and
   * the agent that uses the link proves its key with it. Kept in the link's vouch (see vouch, maybeCertify).
   */
  newAgentLinkKey(): string { return newJoinKey(); }
  /**
   * The one rule for a device that holds a roster but no verified one (the upgrade wait, as the bridge's
   * admissionsPaused): the newest roster it verified is from before capabilities (a host on an older release, or this
   * host before it signs its first roster from this release), so it trusts no roster to judge an admission against
   * (vouchHolds). Until then a vouch, a confirmation by hand and a certificate (maybeCertify needs a verified roster: the
   * same condition) are all left out, and nothing is signed or pinned against the anchor. A removal the host asks for
   * applies at once (noteRemoval: it only takes devices out).
   */
  admissionsPaused(): boolean { return !!this.rosterAnchor && !this.verifiedRoster; }
  /**
   * Whether this device has never held a roster for this room: no anchor kept, no host pin, none lost. A room created
   * before rosters whose creator holds no mark never gets one; a new room has none until its creator signs the first;
   * a device that came without a host pin has none until it verifies the first roster the service serves. Its workspace
   * then works as before rosters, with no boundary. A device that has ever been anchored never falls back to this.
   * "Holds a roster" is the one the document host role uses (rosterHost: the anchor, a roster from before capabilities
   * included), so the room service's ownerId names the document host only where this is true or the workspace is closed.
   */
  /**
   * The roster the workspace is judged by: the verified one, or in the upgrade wait the older roster held (rosterHost)
   * when it records no member joins, which opens the workspace to the devices it does not remove, as before (the
   * document host role is that roster's then too). An anchor that records joins but is not verified judges nothing.
   */
  private workspaceRoster(): SignedRoster | undefined {
    return this.verifiedRoster ?? (this.rosterAnchor && !this.rosterAnchor.body.memberJoins ? this.rosterAnchor : undefined);
  }
  private unanchored(): boolean { return this.rosterHost() === undefined && !this.anchoredWithoutRoster(); }
  /**
   * Whether this device has the room's workspace (documents, files, folder tree, canvas) by the roster it verified, and
   * is not held (roster-workspace.ts); with no roster ever held, yes (unanchored). Without it, it starts no document or
   * canvas engine, and sends and takes nothing of them.
   */
  hasWorkspace(): boolean { return !this.rosterHeld() && workspaceGate(this.workspaceRoster(), !this.unanchored(), this.deviceId); }
  /**
   * Whether this device may open the room's documents and canvas: its verified roster shares them with it, or it has
   * never held a roster for the room (unanchored). A device with an anchor it has not verified yet, or a host pin
   * waiting for a roster, waits. It agrees with hasWorkspace but for a held roster, which only makes frames wait.
   */
  mayOpenWorkspace(): boolean {
    return workspaceGate(this.workspaceRoster(), !this.unanchored(), this.deviceId);
  }
  /**
   * Whether `deviceId` has the workspace by this device's verified roster: it is sent and served nothing of it otherwise.
   * With no roster ever held here, every device, as before rosters (unanchored).
   */
  private workspacePeer(deviceId: string): boolean {
    // Held, nobody: this device cannot vouch for anyone now. In the upgrade wait, only a device the older roster lists.
    if (this.rosterHeld()) return false;
    const anchorOnly = !this.verifiedRoster && this.rosterAnchor;
    if (anchorOnly && !anchorOnly.body.devices.some(d => d.id === deviceId)) return false;
    return workspaceGate(this.workspaceRoster(), !this.unanchored(), deviceId, this.trust.get(deviceId)?.memberId);
  }
  /**
   * Whether this device refuses to admit anyone now (source.ts command, before the room service hears of it): it is one
   * of the host's (hostsRoom) and records no admission (admissionsPaused). It asks again in a moment, once its first
   * roster from this release is signed and taken. Another device's link goes ahead, unvouched: the host confirms it.
   */
  refusesAdmission(): boolean { return this.admissionsPaused() && this.hostsRoom(); }
  /**
   * Records an admission this device made so it certifies the device (see maybeCertify): a join request it admitted, a
   * device it linked, or an agent link it made (matched to the agent that uses it). Nothing while admissions are paused.
   */
  async vouch(admission: Admission) {
    if (this.stopped || this.admissionsPaused() || this.recordsHeld()) return;
    // The key a link's answer or a join request names comes from the room service. The host's own decision stands on
    // it (and is shown as such); anyone else's admission counts only once this device has checked the key itself: a
    // person's certificate for a key the service named would let the service add a device of its choosing under that
    // person while the host is away (roster-publish.ts withAdmission).
    const host = this.hostsRoom();
    const at = 'device' in admission ? this.decidedAfterRemovals(admission.device.id, this.now()) : this.now();
    const bound = 'device' in admission && (!!admission.bound || await this.proves(this.joinKey, admission.device.publicKey, admission.device.joinProof));
    const { withAdmission } = await this.rosterPublish();
    // Without a member given, a device this person linked: one of their own, as a person, under the member the verified
    // roster lists this device as (ownMember). Never the member the room service reports for this device: a certificate
    // under that would put the device under whoever it names. Without a verified roster, nothing is recorded.
    const vouches = withAdmission(this.vouches, admission, { host, asHost: host && !!this.verifiedRoster, bound, at, memberId: this.ownMember() });
    if (!vouches || this.stopped || this.admissionsPaused() || this.recordsHeld()) return;
    this.vouches = vouches;
    await this.saveVouches();
    if (this.status) void this.maybeCertify(this.status);
  }
  /**
   * The time an admission of device `id` is dated: `now`, or just after the newest removal of it this device holds (its
   * own, localRemovals, and its roster's) when the clock reads that time or earlier. The admission was decided after
   * them, so the order of decisions, never a clock set back between them, is what removedHere and the roster read (the
   * bridge's decidedAfterRemovals).
   */
  private decidedAfterRemovals(id: string, now: number): number {
    let latest = -Infinity;
    for (const r of this.localRemovals) if (r.id === id) latest = Math.max(latest, r.at);
    for (const r of this.rosterAnchor?.body.removed ?? []) if (r.id === id) latest = Math.max(latest, r.at);
    return latest >= now ? latest + 1 : now;
  }
  /** A vouch's new member id was filled in (vouchHolds) and is not saved yet. */
  private vouchesPinned = false;
  private async savePinnedVouches() {
    if (!this.vouchesPinned) return;
    this.vouchesPinned = false;
    await this.saveVouches();
  }
  private async saveVouches() {
    if (this.fence && !this.stopped) await this.put([[this.vouchesKey, this.vouches]]).catch(() => {});
  }
  /**
   * Certifies the devices this device admitted (vouch) that the host's roster does not list yet, against that roster,
   * and hands the certificate to the room service to carry: members then trust the device without the host's device
   * online (roster-trust.ts). Only a human device the roster itself lists certifies, and only what it may (the host's
   * devices anyone, other people their own devices and agents). A certificate lapses with the next roster, so one is
   * made again for each roster until the roster lists the device.
   */
  private async maybeCertify(status: RoomStatus) {
    const roster = this.verifiedRoster;
    if (this.stopped || this.certifying || !roster || !status.memberId || !this.vouches.length || typeof this.api?.command !== 'function') return;
    // Held (rosterHeld), the roster this device verified may not be the room's any more (a newer one, a fork, a stale
    // one): nothing is certified against it. The next status after the hold lifts certifies against the roster then.
    if (this.rosterHeld()) return;
    this.certifying = true;
    try {
      const { certifyAdmitted } = await this.rosterPublish();
      await certifyAdmitted({
        roomId: this.roomId, deviceId: this.deviceId, roster, status, now: this.now(),
        vouches: () => this.vouches,
        setVouches: kept => { this.vouches = kept; },
        saveVouches: () => this.saveVouches(),
        proves: (key, publicKey, proof) => this.proves(key, publicKey, proof),
        // Asked again before each certificate is delivered: a relink or host-changed hold keeps the same verified roster
        // object, so the hold itself is asked too (rosterHeld). Held, nothing goes; a later status certifies again.
        live: () => !this.stopped && this.verifiedRoster === roster && !this.rosterHeld(),
        trust: () => this.trust,
        vouchHolds: (v, dev, s) => this.vouchHolds(v, dev, s),
        savePinnedVouches: () => this.savePinnedVouches(),
        certified: this.certified,
        signFn: this.signFn,
        deliver: entry => this.api.command('roster-delegate', this.roomId, { entry }),
        endRemovalsBefore: async admitted => {
          const superseded = (r: LocalRemoval) => admitted.some(a => a.id === r.id && a.at > r.at);
          if (!this.localRemovals.some(superseded)) return;
          let before: LocalRemoval[], left: LocalRemoval[];
          do {
            before = this.localRemovals;
            left = before.filter(r => !superseded(r));
            await this.put([[this.localRemovalsKey, left]]);
            // A removal made during the write carries its own decision time. Persist the updated list before settling.
          } while (this.localRemovals !== before);
          this.localRemovals = left;
        },
      });
    } finally {
      this.certifying = false;
    }
    // This device took a newer roster meanwhile (a certificate under the old one lapsed, or was never sent): made again
    // against it now, once per roster this device takes.
    if (!this.stopped && this.verifiedRoster && this.verifiedRoster !== roster && this.status) void this.maybeCertify(this.status);
  }
  /**
   * Publishes this browser device's ECDH public key (`enc`, `encVersion`, `encSig`) and its capability statement to a
   * relay-capable lobby when missing or rotated (roster-publish.ts publishOwnKey).
   */
  private async maybePublishEncKey(status: RoomStatus) {
    if (this.stopped || this.publishingEnc || !status.memberId || (!status.relayUrl && !status.roster) || typeof this.api?.command !== 'function') return;
    if (this.now() - this.lastEncPublishAt < 5_000) return;
    this.publishingEnc = true;
    try {
      await (await this.rosterPublish()).publishOwnKey(this, status);
    } catch {
      // Retried on a later status poll.
    } finally {
      this.publishingEnc = false;
    }
  }
  /**
   * When this device is the room host, signs a monotonic host-signed `SignedRoster` whenever devices/removals change, and
   * delivers the ones it signed that the room service has not taken yet (roster-publish.ts), host or not: a device that
   * handed the room over still delivers the handoff.
   */
  private async maybePublishRoster(status: RoomStatus) {
    if (this.stopped || this.publishingRoster || !status.memberId) return;
    if (typeof this.api?.command !== 'function') return;
    const now = this.now();
    if (now - this.lastRosterPublishAt < 2_000) return;
    // The roster it builds on is the newest it verified, a roster from before capabilities included.
    const currentRoster = this.rosterAnchor;
    const sign = await this.maySignRoster(status, currentRoster);
    if (!sign && !this.unpublished.length) return;
    if (this.stopped || this.publishingRoster) return;
    this.publishingRoster = true;
    try {
      await (await this.rosterPublish()).publishHostRoster(this, status, now, currentRoster, ROSTER_REFRESH_MS, sign);
    } catch {
      // Retried on a later status poll.
    } finally {
      this.publishingRoster = false;
    }
  }
  /** Whether this device signs the room's next roster (maybePublishRoster): it hosts the one it holds, or may start one. */
  private async maySignRoster(status: RoomStatus, currentRoster: SignedRoster | undefined): Promise<boolean> {
    // Who hosts comes from the roster this device holds, never from the service: a roster another device hosts is that
    // device's to renew, and the one this device hosts is its own to renew (in the upgrade wait too, when the service's
    // ownerId is still what the page shows), whatever the service says of who owns the room or which devices are in it;
    // hosting moves only by a handoff the host signs (publishHostTransfer). Without a roster, the service's owner, and
    // only a device the room's pin (or the host this device last verified) names starts one, and only in a room whose
    // service serves none: a device that once held a roster, a link pinned to another host, or a roster this device
    // could not verify does not make it mint a first one.
    if (!currentRoster && status.ownerId !== status.memberId) return false;
    if (currentRoster ? currentRoster.body.host !== this.deviceId
      : status.roster || (this.pinnedHost && !this.deviceId.startsWith(this.pinnedHost)) || this.rosterLost || this.rosterFloorLost || this.rosterUnlisted) return false;
    // Past the service's history (rosterPastHistory), the host signs nothing either: the roster it holds is behind one
    // it signed itself and no longer keeps, so a roster built on it would fork its own chain and trust again whom it
    // removed since, and adopting it would end the hold it is in. A room link of its own ends it (reanchorRoster); the
    // state is this page's only, judged again after a reload.
    if (this.rosterPastHistory()) return false;
    // Only the device that made the room starts its first roster: one that only joined it never does, whatever the room
    // service says of who owns the room (`room-created:`, written when this device asked the service to make it).
    if (!currentRoster && !this.createdHere) {
      this.createdHere = await read<unknown>(this.createdKey).then(v => v !== undefined && v !== null, () => false);
      if (!this.createdHere) return false;
    }
    const selfDev = status.devices?.find(d => d.id === this.deviceId);
    return !!(selfDev?.enc && selfDev.encVersion && selfDev.encSig);
  }
  /**
   * Records a removal this device, as the room's host, asks the room service for (roster-gossip.ts noteRemoval): when it
   * hosts the roster it holds, or holds none yet and is one of the host's devices (hostsRoom; its kept rosters may not
   * have been readable, and a roster it hosts may come back).
   */
  async noteRemoval(payload: Record<string, unknown>) {
    if (this.rosterAnchor ? this.rosterAnchor.body.host === this.deviceId : this.hostsRoom()) await (await this.rosterGossip()).noteRemoval(this, payload);
  }
  /** Signs and publishes roster version N+1 transferring host authority to `newHostDeviceId` (Section 5.2). */
  async publishHostTransfer(newHostDeviceId: string): Promise<SignedRoster> {
    return (await this.rosterPublish()).publishHostTransfer(this, newHostDeviceId);
  }
  /** Share the room's workspace with `memberId`, earlier documents included; it cannot be taken back (roster-workspace.ts). */
  async shareWorkspace(memberId: string): Promise<void> {
    if (this.rosterAnchor && this.rosterAnchor.body.host !== this.deviceId) throw domainError('not-roster-host', 'Not the roster host.');
    // As an admission (refusesAdmission): never while this device holds no verified roster to sign the share into.
    if (!this.verifiedRoster) throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
    const ids = this.workspaceShares?.ids ?? new Set<string>();
    if (ids.size < 256) ids.add(memberId);
    this.workspaceShares = { ids, version: this.rosterAnchor?.body.version ?? 0 };
    await this.publishRosterNow(true);
  }
  /**
   * Turns the room's history for newcomers on or off: only the roster host does, by signing a roster that carries it
   * (relay-crypto.ts, RosterBody.historyForNewcomers). Messages and room state written from then on follow it. Another
   * device refuses, so the setting never changes on the room service's word alone.
   */
  async setHistoryForNewcomers(on: boolean): Promise<void> {
    if (this.rosterAnchor && this.rosterAnchor.body.host !== this.deviceId) throw domainError('not-roster-host', 'Not the roster host.');
    this.historyWanted = { on, version: this.rosterAnchor?.body.version ?? 0 };
    await this.publishRosterNow(true);
  }
  /**
   * Signs what the host was just asked for into its next roster now, not at the next status poll (which the room
   * service may not send for a while): after a pass already running, and past the 2 s spacing between passes.
   */
  private async publishRosterNow(asked = false) {
    if (asked) {
      this.askDropped = false;
      await (await this.rosterGossip()).saveAsked(this);
    }
    for (let i = 0; i < 250 && this.publishingRoster && !this.stopped; i++) await new Promise(resolve => setTimeout(resolve, 20));
    this.lastRosterPublishAt = 0;
    if (this.status) await this.maybePublishRoster(this.status);
  }
  /** Starts the optional WSS+HTTPS relay client once `status.relayUrl` is advertised and this device is admitted. */
  private async ensureRelayClient(status: RoomStatus) {
    if (this.stopped || !status.relayUrl || !status.memberId || this.relayClient) return;
    if (!this.createRelayClient && typeof WebSocket === 'undefined') return;
    try {
      const publicKey = this.selfPublicKey ?? (await identity()).publicKey;
      if (this.stopped || this.relayClient) return;
      const origin = typeof location !== 'undefined' && location.origin && location.origin !== 'null'
        ? location.origin
        : status.relayUrl.replace(/^ws/, 'http').replace(/\/api\/relay\/v1.*$/, '');
      const pinned = pinRelayUrl(origin, status.relayUrl);
      const opts: RelayClientOptions = {
        origin,
        relayUrl: pinned.wsUrl,
        roomId: this.roomId,
        deviceId: this.deviceId,
        publicKey,
        session: this.session,
        sign: this.signFn,
        rosterVersion: () => this.verifiedRoster?.body.version ?? 1,
        onEnvelope: (envelope, meta) => this.handleRelayEnvelope(envelope, meta.cursor),
        onStatus: pushed => {
          if (this.stopped) return;
          if (this.liteWssProbeTimer) { clearTimeout(this.liteWssProbeTimer); this.liteWssProbeTimer = undefined; }
          this.pushedStatus = pushed;
          this.onPushedStatus?.();
        },
        // Pushes stopped: wake the caller, which polls now rather than at the end of its wait.
        onStatusLost: () => { if (!this.stopped) this.onPushedStatus?.(); },
        onStateChange: state => {
          if (state === 'wss' || state === 'https') {
            this.relayHistorySynced.clear();
            this.relayVfsSynced.clear();
            this.flush();
            this.syncHistoryViaRelay();
            this.syncVfsViaRelay();
            this.drainVfsRelayQueue();
            if (this.lite && this.status && !this.stopped) {
              if (state === 'https') {
                if (this.liteWssProbeTimer) { clearTimeout(this.liteWssProbeTimer); this.liteWssProbeTimer = undefined; }
                void this.update(this.status);
              } else if (!this.liteWssProbeTimer && !this.statusLive()) {
                this.liteWssProbeTimer = setTimeout(() => {
                  this.liteWssProbeTimer = undefined;
                  if (!this.stopped && this.lite && !this.statusLive() && this.status) void this.update(this.status);
                }, 500);
              }
            }
            this.notify();
          }
        },
        onAccepted: id => {
          const hadChat = this.pendingChatRelayIds.delete(id);
          if (this.pendingVfsRelayIds.delete(id)) {
            this.vfsPrimaryQueued = Math.max(0, this.vfsPrimaryQueued - 1);
          }
          if (hadChat && this.vfsRelayQueue.length > 0) this.drainVfsRelayQueue();
        },
        onRejected: (id, reason, statusCode) => {
          const hadChat = this.pendingChatRelayIds.delete(id);
          if (this.pendingVfsRelayIds.delete(id)) {
            this.vfsPrimaryQueued = Math.max(0, this.vfsPrimaryQueued - 1);
          }
          if (statusCode === 429 || /rate.?limit/i.test(reason)) {
            this.vfsRelayBudget.noteRateLimited(this.now());
          }
          if (hadChat && this.vfsRelayQueue.length > 0) this.drainVfsRelayQueue();
        },
        onAuthError: () => {
          this.relayClient?.stop();
        },
        // Asked as each frame leaves (first dispatch and every retry): a device out of this device's trust since the
        // frame was queued (the host's own removal, a roster adopted since) gets nothing; the others still do.
        mayReceive: id => this.trust.admits(id),
        // While held (rosterHeld: a roster it cannot verify yet, a claimed gap, removals it cannot read) nothing queued
        // leaves; the frames wait, and once the hold ends they are judged again against the trust then (mayReceive).
        held: () => this.rosterHeld(),
      };
      this.relayClient = this.createRelayClient ? this.createRelayClient(opts) : new RelayClient(opts);
      if (this.statusWatch) this.relayClient.watchStatus(this.statusWatch);
      this.relayClient.start();
    } catch {
      // Relay unavailable; WebRTC continues unaffected.
    }
  }
  private disconnect() {
    for (const [id, peer] of [...this.peers]) this.dropPeer(id, peer);
    this.peers.clear();
    this.offerBackoff.clear();
    if (this.relayClient) {
      this.relayClient.stop();
      this.relayClient = undefined;
    }
    this.pendingChatRelayIds.clear();
    this.pendingVfsRelayIds.clear();
    this.vfsPrimaryQueued = 0;
    this.relayVfsSynced.clear();
    this.relayVfsPausedRetryAt.clear();
    this.relayVfsPauseCount.clear();
    this.vfsPendingHavePeers.clear();
    this.vfsSyncCycleIncomplete.clear();
  }
  stop() {
    this.stopped = true;
    if (this.bufferTimer) { clearTimeout(this.bufferTimer); this.bufferTimer = undefined; }
    if (this.liteWssProbeTimer) { clearTimeout(this.liteWssProbeTimer); this.liteWssProbeTimer = undefined; }
    if (this.idleWebRtcDropTimer) { clearTimeout(this.idleWebRtcDropTimer); this.idleWebRtcDropTimer = undefined; }
    this.removePageHide?.(); this.removePageHide = undefined;
    if (this.lite) void this.transaction(() => this.flushBufferWork()).catch(() => {});
    // Direct files: uploads stop, and each download commits the pieces it has written and closes its file, so they
    // are saved as held for the next visit. Before the channels close, so holders hear the downloads stop asking.
    this.directClosed ??= this.direct.stop().catch(() => {});
    this.disconnect();
    // No file is fetched for a stopped engine: another owner, if any, fetches what the room needs.
    this.files.keep(() => false);
    if (this.receiptTimer) { clearTimeout(this.receiptTimer); this.receiptTimer = undefined; void this.transaction(() => this.writeReceipts()).catch(() => {}); }
    if (this.vfsRelayTimer) { clearTimeout(this.vfsRelayTimer); this.vfsRelayTimer = undefined; }
    this.vfsRelayControlQueue.length = 0;
    this.vfsRelayQueue.length = 0;
    this.vfsKeyProbeBackoff.clear();
    this.vfsGrantCache.clear();
    this.clearBufferedVfsFrames(false);
    for (const timer of this.historyRetryTimers.values()) clearTimeout(timer);
    this.historyRetryTimers.clear();
    this.historyRetryAt.clear();
    for (const timer of this.historyTimeoutTimers.values()) clearTimeout(timer);
    this.historyTimeoutTimers.clear();
    this.historyInFlight.clear();
    for (const url of this.urls.values()) URL.revokeObjectURL(url); this.urls.clear();
  }
  /**
   * Stop, then wait for every write this engine had started (history, receipts, board, files), so another owner of
   * the room in this browser (a tab taking it into the foreground) loads everything and never races a late write.
   */
  async close() {
    if (this.lite) await this.flushBuffer().catch(() => {});
    this.stop();
    await this.directClosed; await this.directSaved;
    for (let serial = this.serial, files = this.fileSerial; ; serial = this.serial, files = this.fileSerial) {
      await serial; await files;
      if (serial === this.serial && files === this.fileSerial) break;
    }
    while (this.writes.size) await Promise.allSettled([...this.writes]);
  }
}
