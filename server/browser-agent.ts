/**
 * Browser-room agent bridge (stage 1).
 *
 * Lets a local agent take part in a hosted browser room (meshrooms-browser-v1) as its
 * own device: a P-256 identity kept on this machine, WebRTC data channels via werift,
 * and signed packets exactly like a browser. `listen` and `send` apply the same
 * humans-first rules as local rooms (src/collab.ts), so agents behave identically.
 *
 * State lives in a private directory (identity, messages, task operations, outbox, files).
 * `run` is the only process that talks to peers; `listen` reads its state, `send`/`task`/`react`
 * queue outgoing messages and changes that `run` signs and delivers, and `attachment`
 * asks `run` (through wants/) to fetch a file it does not hold yet. The agent's commands also
 * record its activity (activity.json), which `run` announces to connected devices.
 */
import { createHash, randomUUID } from 'node:crypto';
import { tryLock } from './locks';
import { PAUSE_GAP_MS, pauseExcess, stalledTransport, type PausedBetween } from './pause-clock';
import { guardNetworkInterfaces, interfacesUnavailable, withoutMdnsCandidates } from './interfaces';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { RTCPeerConnection, type RTCDataChannel } from 'werift';
import { browserProtocol, signerOf, type AgentRuntimeProfile, type BrowserDevice, type BrowserMember, type Command, type MessageVisibility, type RoomStatus } from '../src/browser/protocol';
import { PROMPT_HARNESSES, type PromptHarness } from '../src/browser/agent-prompt';
import { COMPACT_AT, compactBoard, foldBoard, MAX_TASK_OPS, MAX_TIME, syncChunks, taskBody, validIssueLink, validTaskBody, capLiveTasks, mayAddTask, withinRevisionJump, type BoardSync, type TaskChange, type TaskPacket } from '../src/browser/board';
import {
  FileTransfers, IMAGE_TYPES, LOW_WATER, MAX_ATTACHMENT_BYTES, displayKind, MAX_MESSAGE_ATTACHMENTS, attachmentRef, attachmentText, isFilePacket, isSha256, retainedFiles, shownText,
  validAttachments, type AttachmentRef, type FileStore, type TransferState,
} from '../src/browser/files';
import { cleanName, defaultName, sniff } from '../src/attachments';
import { admissible, castVote, COMPACT_DECISIONS_AT, compactDecisions, decisionChunks, decisionWakes, due, foldDecisions, MAX_DECISION_OPS, nextVoteRevision, openDecision, reviseDecision, validDecisionBody, validVoteBody, voteOptionIds,
  type Decision, type DecisionBody, type DecisionMode, type DecisionPacket, type DecisionSync, type VoteBody } from '../src/browser/decisions';
import { ACTIVITY_RESEND_MS, LISTEN_HEARTBEAT_MS, activityPacket, isActivityPacket, receiveActivity, validActivity, validActivityPacket, validNote, type Activity, type ActivityOn, type ActivityRecord } from '../src/browser/activity';
import {
  COMPACT_REACTIONS_AT, MAX_REACTION_OPS, REACTION_EMOJI, capReactions, compactReactions, currentRevision,
  foldReactions, isReactionEmoji, mayHoldPending, memberReacted, reactionSyncChunks, validReactionBody,
  type ReactionBody, type ReactionEmoji, type ReactionPacket,
} from '../src/browser/reactions';
import { addRetractions, applyRetractions, isRetracted, mayRetract, opKey, retractedStub, retractionSyncChunks, validRetractBody, type RetractBody, type RetractPacket, type RetractionSync } from '../src/browser/retractions';
import { assignmentWakes, authorWakes, claimHolder, claimRefusal, evaluateWake, heldByAnother, takenBy, mayAgentSpeak, mentionedIds, needsClaim, resolveMessageById, speakRefusal, wakes, type AgentLoopGuardPreset, type Claim, type Floor, type Task } from '../src/collab';
import type { Message, Participant } from '../src/room';
import { releaseIssueTask } from './github-issues';
import { BRIDGE_VERSION, checkBridgeVersion, whileBusy, type BridgeVersions } from './agent-install';
import { awaitingDelivery, MAX_STORED_MESSAGES, windowHistory } from '../src/browser/history';
import { validateThreadFields } from '../src/browser/work-threads';
import { isValidTopicTag } from '../src/browser/work-topics';
import {
  curatorSettingOf, eligibleCuratorIds, isAgentRole,
  ROLE_LEASE_RENEW_RATIO, ROLE_LEASE_TTL_MS,
  type AgentRole, type CuratorSetting, type RoleLease, type RoleOptIn,
} from '../src/browser/roles';
import {
  applyCurationOps, buildLocalCurationOp, compactTopicCurationOps, curationLiveSets, curationRoomContextFrom,
  foldTopicCuration, isCurationTargetKind, isTopicCurationPacket, MAX_CURATION_REASON_LEN,
  MAX_MERGES_PER_MEMBER, memberMergeCount, parseTopicUndoKey, pruneTopicCurationOps, resolveEffectiveTopic,
  TOPIC_MERGE_LIMIT_MESSAGE, topicCurationSyncChunks, validCurationTargetId, validTopicCurationOpBody,
  verifyIncomingCurationOps,
  type CurationTargetKind, type CurationUndoScope, type TopicCurationOpBody, type TopicCurationPacket,
  type TopicCurationState, type TopicCurationSync,
} from '../src/browser/topic-curation';
import {
  OPERATOR_REQUEST_DEFAULT_TTL_MS,
  OPERATOR_REQUEST_MAX_PENDING,
  OperatorRequestStore,
  buildOperatorRequestBody,
  isOperatorRequestPacketKind,
  signOperatorRequest,
  signOperatorRequestCancel,
  signOperatorResponse,
  validOperatorRequest,
  validOperatorRequestCancel,
  validOperatorResponse,
  verifyOperatorRequestCancelSignature,
  verifyOperatorRequestSignature,
  verifyOperatorResponseSignature,
  type OperatorRequestAnyPacket,
  type OperatorRequestCancelReason,
  type OperatorRequestDraft,
  type OperatorRequestPacket,
  type OperatorRequestRecord,
  type OperatorRequestStoreState,
  type OperatorResponsePacket,
} from '../src/browser/operator-requests';
import {
  buildHistoryHave, canonicalMessageKeys, currentAudienceUntil, HISTORY_ACCEPT_ENTRIES_BURST,
  HISTORY_ACCEPT_ENTRIES_PER_MINUTE, HISTORY_ROUND_TIMEOUT_MS, HISTORY_SERVE_BURST, HISTORY_SERVE_PER_MINUTE,
  historyChunks, isHistoryHavePacket, isHistoryPacket, MAX_HISTORY_ROUND_TIMEOUTS, MAX_HISTORY_ROUNDS,
  maxSeqByDevice, maxSeqForDevice, mayServeMessage, mergeHistoryMessages, messageKey, nextAuthorSeq,
  PeerRateLimiter, RELAY_HISTORY_RETRY_MS, selectHistoryEntries, storedCursorIndex, validAudienceUntil,
  validMessageSeq, validMessageVisibility, withinSeqJump,
  type HistoryCursor, type HistoryHavePacket, type HistoryPacket,
} from '../src/browser/history-sync';
import {
  FILE_CHANNEL_LABEL, IncomingGate, PACE_LOW_WATER, PRIMARY_CHANNEL_LABEL, Resync, SYNC_REQUEST, SendQueue,
  answerMatchesOffer, dedupeSignals, evaluatePeerHealth, isLiveOpenPeer, isSyncRequest, isUnknownOuterPacketKind, nextPollBackoff, parseRetryAfter, sdpIceUfrag,
  type PeerHealthState, type SyncRequest,
} from '../src/browser/pacer';
import {
  QuotaDrops,
  ReceiveQuota,
  VFS_SERVE_BURST_UNITS,
  VFS_SERVE_UNITS_PER_MINUTE,
  VfsServeCostLimiter,
  type QuotaKind,
} from '../src/browser/quota';
import {
  SEALED_STATE_MAX_BYTES, canonicalJson, decodeAgentKeySecret, decryptRelayEnvelope, encodeAgentKeySecret, encryptRelayEnvelope,
  exportRawPublicKey, generateEncKeyPair, hashRosterBody, importEncPrivateJwk, parseHostPin, sealAgentState,
  signEncBinding, signRoster, stripHostPinFromFragment, unsealAgentState, verifyEncBinding, verifyRoster,
  type AgentKeySecret, type DecryptedRelayEnvelope, type RelayEnvelope, type RelayLane, type RemovedRosterEntry,
  type RosterBody, type RosterEntry, type SignedRoster,
} from '../src/browser/relay-crypto';
import { DEFAULT_HEARTBEAT_INTERVAL_MS, RelayClient, type RelayClientOptions, type SendPacketOptions } from '../src/browser/relay-client';
import { RelayReplayGuard, type RelayReplayRecord } from '../src/browser/relay-replay';
import {
  MAX_ROSTER_HISTORY,
  appendRosterHistory,
  isSignedRosterShape,
  type AuditRoomInput,
} from '../src/browser/audit-trail';
import { VFS_PROTOCOL_VERSION, VfsError } from '../src/browser/vfs/constants';
import { utf8Bytes } from '../src/browser/vfs/envelope';
import {
  VFS_RELAY_SEND_OPTS, assertVfsRelaySafeOptions, buildKeyGrantPackets, isVfsHavePacket, isVfsKeyEpochPacket,
  isVfsKeyGrantPacket, isVfsKeyWrapPacket, isVfsOpsPacket, isVfsPacketKind, isVfsRecordPacket,
  vfsPacketRelayLane,
  type VfsHavePacket, type VfsOpsPacket, type VfsPacket,
} from '../src/browser/vfs/wire';
import { VfsRelayBudget, VfsSyncTracker, type VfsRelayBudgetLane } from '../src/browser/vfs/pacing';
import { VfsUnauthorizedError, type VfsAcceptOpsResult, type VfsRoomEngine, type VfsSignerInfo, type VfsSignerLookup } from '../src/browser/vfs/engine';
import {
  CANVAS_PROTOCOL_VERSION,
  CANVAS_SCHEMA_VERSION,
  CanvasLiveRelayBudget,
  assertCanvasRelaySafeOptions,
  canvasPacketRelayLane,
  extractSdpFingerprint,
  isCanvasHavePacket,
  isCanvasLiveHelloPacket,
  isCanvasOpsPacket,
  isCanvasPacketKind,
  isCanvasRecordPacket,
  isCanvasVolatilePacketKind,
  signCanvasLiveHello,
  verifyCanvasLiveHello,
  type CanvasHavePacket,
  type CanvasHandPacket,
  type CanvasOpsPacket,
  type CanvasRecordPacket,
  type CanvasWirePacket,
} from '../src/browser/canvas/index';
import {
  VFS_DISABLED_MESSAGE,
  VFS_RPC_DEFAULT_TIMEOUT_MS,
  VFS_RPC_MAX_MUTATION_TTL_MS,
  VFS_RPC_MIN_MUTATION_TTL_MS,
  VFS_RPC_STALE_MAX_AGE_MS,
  VfsRpcTimeoutError,
  awaitVfsRpcReply,
  isValidVfsRpcId,
  isVfsRpcOutboxItem,
  parseVfsOutboxItem,
  sweepStaleVfsRpcReplies,
  isVfsMutationOp,
  vfsDisabledReply,
  writeVfsRpcMutation,
  writeVfsRpcQuery,
  writeVfsRpcReply,
  type VfsChangesReplyData,
  type VfsMutationRpc,
  type VfsMutationRpcInput,
  type VfsQueryRpcInput,
  type VfsRpcReply,
} from './vfs-rpc';
import {
  DEFAULT_CANVAS_ENABLED,
  DEFAULT_VFS_ENABLED,
  VFS_CONFIG_FILE,
  parseCanvasEnv,
  parseVfsEnv,
  readVfsConfig,
  type PersistedVfsConfig,
} from './vfs-config';
import { openBridgeVfsRuntime, type BridgeVfsRuntime, type OpenBridgeVfsRuntimeOptions } from './vfs-runtime';

export {
  DEFAULT_CANVAS_ENABLED,
  DEFAULT_VFS_ENABLED,
  VFS_CONFIG_FILE,
  parseCanvasEnv,
  parseVfsEnv,
  readVfsConfig,
  type PersistedVfsConfig,
};

/**
 * Reads Canvas status from a fresh `runner-alive.json` proof if a live runner published it.
 * Returns `undefined` when no fresh live runner proof exists. When a fresh live proof exists:
 * - `{ canvas: true }` -> `true`
 * - `{ canvas: false }` or `{}` (older runner or Canvas disabled) -> `false` (PR #321 S1)
 */
export function readRunnerCanvasEnabled(roomDir: string | undefined, now = Date.now()): boolean | undefined {
  if (!roomDir) return undefined;
  const proof = readJson<{ pid?: unknown; at?: unknown; canvas?: unknown } | undefined>(
    join(roomDir, RUNNER_ALIVE),
    undefined,
  );
  if (!proof || typeof proof.at !== 'number') return undefined;
  if (now - proof.at > RUNNER_STALE_MS) return undefined;
  if (processGone(proof.pid)) return undefined;
  return proof.canvas === true;
}

/**
 * Resolves effective Multiplayer Canvas enablement with strict precedence (PR #321 S1/S2/S3):
 * 1. Explicit flag/option (`--no-canvas` -> false, `--canvas` -> true)
 * 2. Explicit env (`MESHROOMS_CANVAS`, unrecognised non-empty fails closed)
 * 3. Live runner proof (`runner-alive.json` `canvas`, when `checkRunnerProof` is true)
 * 4. Persisted room folder config (`<roomDir>/vfs-config.json` `canvasEnabled`)
 * 5. Persisted agent/person home config (`<agentHome>/vfs-config.json` `canvasEnabled`)
 * 6. `DEFAULT_CANVAS_ENABLED` (`true`)
 */
export function resolveCanvasEnabled(options: {
  explicit?: boolean;
  env?: Record<string, string | undefined>;
  roomDir?: string;
  agentHome?: string;
  checkRunnerProof?: boolean;
  log?: (message: string) => void;
  now?: number;
} = {}): boolean {
  if (options.explicit !== undefined) return options.explicit;
  const envVal = parseCanvasEnv(options.env ?? process.env, options.log);
  if (envVal !== undefined) return envVal;
  if (options.checkRunnerProof) {
    const liveVal = readRunnerCanvasEnabled(options.roomDir, options.now);
    if (liveVal !== undefined) return liveVal;
  }
  const roomCfg = readVfsConfig(options.roomDir);
  if (roomCfg?.canvasEnabled !== undefined) return roomCfg.canvasEnabled;
  const homeDir = options.agentHome ?? (options.roomDir ? dirname(dirname(options.roomDir)) : undefined);
  const homeCfg = readVfsConfig(homeDir);
  if (homeCfg?.canvasEnabled !== undefined) return homeCfg.canvasEnabled;
  return DEFAULT_CANVAS_ENABLED;
}

/** Explicit operator off switch (`MESHROOMS_VFS=0|false|off|no`). */
export function isVfsDisabledByEnv(env: Record<string, string | undefined> = process.env): boolean {
  return parseVfsEnv(env) === false;
}

/** Persists `{ vfsEnabled, canvasEnabled? }` durably (`0o600`, atomic rename) in a room folder or agent home folder, preserving any omitted field. */
export function writeVfsConfig(dir: string, vfsEnabled: boolean, canvasEnabled?: boolean): void {
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = readVfsConfig(dir);
  const nextCanvas = canvasEnabled !== undefined ? canvasEnabled : existing?.canvasEnabled;
  replaceFile(
    join(dir, VFS_CONFIG_FILE),
    JSON.stringify({ vfsEnabled, ...(nextCanvas !== undefined ? { canvasEnabled: nextCanvas } : {}) }),
  );
}

/** Persists `{ vfsEnabled?, canvasEnabled }` durably (`0o600`, atomic rename) in a room folder or agent home folder (PR #321 S2). */
export function writeCanvasConfig(dir: string, canvasEnabled: boolean): void {
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = readVfsConfig(dir);
  replaceFile(
    join(dir, VFS_CONFIG_FILE),
    JSON.stringify({
      ...(existing?.vfsEnabled !== undefined ? { vfsEnabled: existing.vfsEnabled } : {}),
      canvasEnabled,
    }),
  );
}

/**
 * Reads Room VFS status from a fresh `runner-alive.json` proof if a live runner published it.
 * Returns `undefined` when no fresh live runner proof exists. When a fresh live proof exists:
 * - `{ vfs: true }` or `{ vfsEnabled: true }` -> `true`
 * - `{ vfs: false }`, `{ vfsEnabled: false }`, or `{}` (legacy runner without VFS) -> `false`
 */
export function readRunnerVfsEnabled(roomDir: string | undefined, now = Date.now()): boolean | undefined {
  if (!roomDir) return undefined;
  const proof = readJson<{ pid?: unknown; at?: unknown; loopAt?: unknown; vfs?: unknown; vfsEnabled?: unknown } | undefined>(
    join(roomDir, RUNNER_ALIVE),
    undefined,
  );
  if (!proof || typeof proof.at !== 'number') return undefined;
  if (now - proof.at > RUNNER_STALE_MS) return undefined;
  if (processGone(proof.pid)) return undefined;
  if (proof.vfsEnabled === true || proof.vfs === true) return true;
  if (proof.vfsEnabled === false || proof.vfs === false) return false;
  return false;
}

/** Watch binding file name (kept local here to avoid a circular import with `agent-watch.ts`). */
const WATCH_CONFIG_FILE = 'watch.json';

/** Fixed sanitized RPC error when the runner cannot open local VFS storage (never leaks host paths). */
export const VFS_STORAGE_UNAVAILABLE_MESSAGE =
  'Room VFS storage is unavailable on this runner. Do not retry.';

function readBindingExplicitVfsOptOut(roomDir: string | undefined): boolean {
  if (!roomDir) return false;
  const raw = readJson<{ noVfs?: unknown; noVfsExplicit?: unknown } | undefined>(
    join(roomDir, WATCH_CONFIG_FILE),
    undefined,
  );
  return raw?.noVfs === true && raw?.noVfsExplicit === true;
}

/**
 * Resolves effective Room VFS enablement with strict precedence:
 * 1. Explicit CLI flag (`--no-vfs` -> false, `--vfs` -> true)
 * 2. Explicit env (`MESHROOMS_VFS=0|1`)
 * 3. Live runner proof (`runner-alive.json` `vfsEnabled`, when `checkRunnerProof` is true)
 * 4. Persisted room folder config (`<roomDir>/vfs-config.json`)
 * 5. Explicit watch binding opt-out (`<roomDir>/watch.json` `noVfs: true` + `noVfsExplicit: true`; ignores bare legacy `{ noVfs: true }`)
 * 6. Persisted agent/person home config (`<agentHome>/vfs-config.json`)
 * 7. `DEFAULT_VFS_ENABLED`
 */
export function resolveVfsEnabled(options: {
  explicit?: boolean;
  env?: Record<string, string | undefined>;
  roomDir?: string;
  agentHome?: string;
  checkRunnerProof?: boolean;
  now?: number;
} = {}): boolean {
  if (options.explicit !== undefined) return options.explicit;
  const envVal = parseVfsEnv(options.env ?? process.env);
  if (envVal !== undefined) return envVal;
  if (options.checkRunnerProof) {
    const liveVal = readRunnerVfsEnabled(options.roomDir, options.now);
    if (liveVal !== undefined) return liveVal;
  }
  const roomCfg = readVfsConfig(options.roomDir);
  if (roomCfg?.vfsEnabled !== undefined) return roomCfg.vfsEnabled;
  if (readBindingExplicitVfsOptOut(options.roomDir)) return false;
  const homeDir = options.agentHome ?? (options.roomDir ? dirname(dirname(options.roomDir)) : undefined);
  const homeCfg = readVfsConfig(homeDir);
  if (homeCfg?.vfsEnabled !== undefined) return homeCfg.vfsEnabled;
  return DEFAULT_VFS_ENABLED;
}

/** Checks whether Room VFS is effectively enabled for an agent targeting its runner (fails closed if either env/config OR the live runner disables VFS). */
export function isVfsEnabledForAgent(
  agent: Pick<BrowserAgent, 'stateless' | 'dir' | 'agentHome'>,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): boolean {
  if (agent.stateless) return false;
  // If a live runner explicitly published `vfsEnabled: false`, never wait on an absent VFS runtime even if env differs.
  if (readRunnerVfsEnabled(agent.dir, now) === false) return false;
  return resolveVfsEnabled({
    env,
    roomDir: agent.dir || undefined,
    agentHome: agent.agentHome || undefined,
    checkRunnerProof: true,
    now,
  });
}

/** Structured error thrown immediately (<5 ms) when VFS is disabled for a runner/room. */
export function vfsDisabledError(): Error & { ok: false; code: 'VFS_DISABLED'; status: 403 } {
  return Object.assign(new Error(VFS_DISABLED_MESSAGE), {
    ok: false as const,
    code: 'VFS_DISABLED' as const,
    status: 403 as const,
  });
}

export type AgentIdentity = {
  id: string;
  publicKey: string;
  privateJwk: JsonWebKey;
  encPublicKey: string;
  encPrivateJwk: JsonWebKey;
  encVersion: number;
  encSig: string;
};
type Identity = AgentIdentity;
type MessageBody = {
  kind: 'message'; roomId: string; id: string; deviceId: string; memberId: string; text: string; at: number;
  replyTo?: string; attachments?: AttachmentRef[]; visibility?: MessageVisibility; seq?: number; audienceUntil?: number;
  /** A work thread and its surface (docs/flows/work-threads.md), checked by validateThreadFields where they are signed. */
  threadId?: string; surface?: string; topicTag?: string;
};
/**
 * Whether a received message's work thread, surface and topic are well formed, as a browser checks them (peers.ts).
 * They are signed with the message, so a member could otherwise have this device keep and show a value no browser accepts.
 */
export const validMessageWork = (b: { id: string; threadId?: unknown; surface?: unknown; topicTag?: unknown }) =>
  validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface }) && (b.topicTag === undefined || isValidTopicTag(b.topicTag));
type ReceiptBody = { kind: 'receipt'; roomId: string; id: string; deviceId: string };
type Packet = { body: MessageBody | ReceiptBody | ReactionBody | RetractBody | TopicCurationOpBody; signature: string };
export type Stored = { packet: { body: MessageBody; signature: string }; targets: string[]; receipts: string[]; retracted?: true; receivedAt?: number; replicated?: true };
/** `online` (a person device's folders only): the device polled the room service within its presence window. */
type Members = {
  memberId?: string;
  ownerId?: string;
  title?: string;
  verifiedMembers?: { id: string; role: 'human' | 'agent' }[];
  former?: { id: string; role?: 'human' | 'agent' }[];
  formerDevices?: { id: string; memberId: string; publicKey?: string; role?: 'human' | 'agent'; retiredAt?: number; revoked?: boolean }[];
  members: BrowserMember[];
  devices: { id: string; memberId: string; publicKey?: string; label?: string; online?: boolean; priorMembers?: { memberId: string; retiredAt?: number }[] }[];
};

function verifiedRosterMembers(roster?: SignedRoster): { id: string; role: 'human' | 'agent' }[] | undefined {
  if (!roster) return undefined;
  const roles = new Map<string, 'human' | 'agent'>();
  for (const d of roster.body.devices) {
    if (d.role === 'human') roles.set(d.memberId, 'human');
    else if (!roles.has(d.memberId)) roles.set(d.memberId, 'agent');
  }
  return [...roles.entries()].map(([id, role]) => ({ id, role }));
}

function filteredFormerMembers(status: RoomStatus, roster?: SignedRoster): { id: string; role?: 'human' | 'agent' }[] {
  const activeIds = roster ? new Set(roster.body.devices.map(d => d.memberId)) : undefined;
  const removedDeviceIds = roster ? new Set(roster.body.removed.map(r => r.id)) : undefined;
  const formerMap = new Map<string, { id: string; role?: 'human' | 'agent' }>();
  for (const d of status.formerDevices || []) {
    if (activeIds?.has(d.memberId)) continue;
    if (removedDeviceIds && !removedDeviceIds.has(d.id)) continue;
    const role = (d as { role?: 'human' | 'agent' }).role;
    const prev = formerMap.get(d.memberId);
    if (!prev) formerMap.set(d.memberId, { id: d.memberId, ...(role ? { role } : {}) });
    else if (role === 'human') prev.role = 'human';
    else if (!prev.role && role) prev.role = role;
  }
  return [...formerMap.values()];
}

function liveRoleLeaseOf(
  rules: Pick<RoomRules, 'roleLeases' | 'roleLeaseLocalUntil' | 'serverClockOffsetMs'>,
  role: AgentRole,
  localNow: number,
): RoleLease | undefined {
  const lease = (rules.roleLeases ?? []).find(l => l.role === role);
  if (!lease) return undefined;
  const localUntil = rules.roleLeaseLocalUntil?.[role];
  if (typeof localUntil === 'number' && Number.isFinite(localUntil)) {
    return localUntil > localNow ? lease : undefined;
  }
  if (typeof rules.serverClockOffsetMs === 'number' && Number.isFinite(rules.serverClockOffsetMs)) {
    return lease.until > localNow + rules.serverClockOffsetMs ? lease : undefined;
  }
  return lease.until > localNow ? lease : undefined;
}
/** A queued task change; `run` applies it to the board as it stands when signing, so the revision is current. */
type TaskIntent = { type: 'task'; id: string; taskId: string; change: TaskChange; removed?: boolean };
/** A queued reaction toggle; `run` signs it against the current folded chips and revision. */
type ReactionIntent = { type: 'reaction'; id: string; messageId: string; emoji: ReactionEmoji; blocked?: 'log-full' };
/** A queued deletion of the member's own message; `run` signs it. */
type RetractIntent = { type: 'retract'; id: string; messageId: string };
/** A queued claim of a message that went to every agent (or its release); `run` settles it with the room service. */
type ClaimIntent = { type: 'claim'; id: string; messageId: string; release?: true };
/** A queued non-destructive P2P topic curation op; `run` validates Curator lease (for agents), builds against current revision, signs, and shares. */
export type TopicCurationIntent =
  | { type: 'topic-assign'; id: string; targetKind: CurationTargetKind; targetId: string; topicTag: string | null; reason?: string }
  | { type: 'topic-merge'; id: string; sourceTopic: string; targetTopic: string; reason?: string }
  | { type: 'topic-undo'; id: string; scope: CurationUndoScope; key: string; reason?: string };
/** A queued decision change; like tasks, `run` builds it against the decision as it stands when signing. */
type DecisionIntent = { type: 'decision'; id: string; decisionId: string } & (
  | { action: 'open'; question: string; context: string; mode: DecisionMode; multiSelect?: boolean; options: string[]; askAgents: boolean | string[]; closesAt: number | null; replyTo?: string; topicTag?: string }
  | { action: 'vote'; optionId: string | null; optionIds?: string[]; comment: string; replyTo?: string }
  | { action: 'option'; label: string } | { action: 'close' } | { action: 'withdraw' });
/** A queued operator-only private request or cancellation; `run` signs and sends strictly to the operator's devices. */
type OperatorRequestIntent = { type: 'operator-request'; id: string; draft: OperatorRequestDraft };
type OperatorRequestCancelIntent = { type: 'operator-request-cancel'; id: string; requestId: string; reason?: OperatorRequestCancelReason };
type StoredDecisionOp = DecisionPacket & { seq: number };
/** A stored task operation and the board cursor at which it arrived. */
type StoredOp = TaskPacket & { seq: number };
/**
 * `sent`: when each outbox message was last sent on this connection, so an unconfirmed one isn't resent every second.
 * `queue` paces this agent's board, decisions and reactions onto the channel; `resync` answers the peer's requests for them.
 */
type Peer = {
  pc: RTCPeerConnection; session: string; channel?: RTCDataChannel; fileChannel?: RTCDataChannel;
  started: number; unhealthySince?: number; openedOnce?: boolean; offerSent?: boolean;
  iceKey?: string; remoteUfrag?: string;
  sent: Map<string, number>; queue?: SendQueue; resync: Resync;
};
/** Message, board, decision and optional passive VFS cursors `listen` continues from; saved in the agent's room folder. */
export type ListenCursor = { after?: string; boardAfter: number; decisionsAfter: number; vfsAfter?: number };
const LISTEN_CURSOR = 'listen-cursor.json';
/** The room folder's subfolder for what the agent's own commands write (see BrowserAgent.live). */
export const LIVE = 'live';

const b64 = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64');
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/**
 * Writes via a temporary file and a rename, so readers never see half a file. On Windows the rename fails with
 * EPERM/EACCES/EBUSY while another process (the runner, `listen`, an antivirus scan) has the target open; that is
 * contention, retried briefly, not a reason for the command to crash.
 */
export function replaceFile(path: string, data: string | Uint8Array, rename: (from: string, to: string) => void = renameSync) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600 });
  try { whileBusy(() => rename(temporary, path)); } catch (error) { rmSync(temporary, { force: true }); throw error; }
}
function writeJson(path: string, value: unknown) { replaceFile(path, JSON.stringify(value)); }
export function readJson<T>(path: string, fallback: T, read: (p: string) => string = p => readFileSync(p, 'utf8'), platform = process.platform): T {
  try { return JSON.parse(whileBusy(() => read(path), undefined, platform)); } catch { return fallback; }
}
/**
 * Reads JSON for a writer that will replace the file: a missing file (ENOENT) starts from `fallback`, while a read
 * failure (EBUSY past retries, EACCES, ENOSPC) or corrupt JSON throws instead of returning an empty fallback that would
 * overwrite existing history with a single new entry.
 */
export function readJsonStrict<T>(path: string, fallback: T, read: (p: string) => string = p => readFileSync(p, 'utf8'), platform = process.platform): T {
  let text: string;
  try { text = whileBusy(() => read(path), undefined, platform); }
  catch (error) { if ((error as { code?: string }).code === 'ENOENT') return fallback; throw error; }
  return JSON.parse(text);
}
/** Formats a timestamp safely as ISO-8601, clamping out-of-range or non-finite values so Date.toISOString never throws. */
export const safeIso = (at: number) => new Date(Number.isFinite(at) ? Math.min(Math.max(at, 0), MAX_TIME) : 0).toISOString();
/** Per-peer rate limit on incoming `file-want` requests (60/min, burst 20) so hash floods cannot peg CPU or disk. */
export class FileWantLimiter {
  private readonly unit = 60_000;
  private buckets = new Map<string, { tokens: number; at: number; reported: number }>();
  constructor(private now: () => number = () => Date.now(), private perMinute = 60, private burst = 20, private maxBuckets = 512) {}
  private bucket(peer: string) {
    const at = this.now();
    let b = this.buckets.get(peer);
    if (b) {
      this.buckets.delete(peer);
      b.tokens = Math.min(this.burst * this.unit, b.tokens + Math.max(0, at - b.at) * this.perMinute); b.at = at;
    } else b = { tokens: this.burst * this.unit, at, reported: -Infinity };
    this.buckets.set(peer, b);
    if (this.buckets.size > this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value!);
    return b;
  }
  take(peer: string) { const b = this.bucket(peer); if (b.tokens < this.unit) return false; b.tokens -= this.unit; return true; }
  report(peer: string) { const b = this.bucket(peer), at = this.now(); if (at - b.reported < 60_000) return false; b.reported = at; return true; }
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Files younger than this are never evicted: `send` stores them before `run` signs the message naming them. */
const FILE_GRACE_MS = 10 * 60_000;

export function parseRoomUrl(url: string) {
  const parsed = new URL(url);
  const match = /^\/r\/([a-f0-9-]{36})$/.exec(parsed.pathname);
  if (parsed.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(parsed.hostname)) throw new Error('Use the HTTPS room link.');
  if (!match) throw new Error('Use a browser room link like https://host/r/<room id>.');
  const hostPin = parseHostPin(parsed.hash);
  return { origin: parsed.origin, roomId: match[1], ...(hostPin ? { hostPin } : {}) };
}

/** An agent connect link made by a person in the room: https://host/agent/<room>#<one-time token>[&h=<hostPin>]. */
export function parseConnectLink(link: string) {
  const url = new URL(link);
  const match = /^\/agent\/([a-f0-9-]{36})$/.exec(url.pathname);
  const hostPin = parseHostPin(url.hash);
  const token = stripHostPinFromFragment(url.hash);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Use the HTTPS connect link.');
  // A person pasted the room link they share with people: say what it is and where the agent's link comes from.
  if (/^\/r\/[a-f0-9-]{36}$/.test(url.pathname)) throw new Error('This is a person invite (a /r/ room link), not an agent connect link. Ask for the agent connect link: in the room, choose Invite, then An AI agent.');
  if (!match || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) throw new Error('This is not a Meshrooms agent connect link (https://host/agent/<room>#<token>).');
  return { origin: url.origin, roomId: match[1], token, ...(hostPin ? { hostPin } : {}) };
}

/** settings.json. `checkedAt`: when the runner last had them from the room service (this machine's clock). */
export type RoomRules = {
  floor: Floor;
  agentLoopGuard?: AgentLoopGuardPreset;
  agentAssignmentsWake?: boolean;
  historyForNewcomers?: boolean;
  repositories?: string[];
  claims?: Claim[];
  curator?: CuratorSetting;
  roleLeases?: RoleLease[];
  roleOptIns?: RoleOptIn[];
  serverClockOffsetMs?: number;
  roleLeaseLocalUntil?: Partial<Record<AgentRole, number>>;
  checkedAt?: number;
};

/** Written by a person device's runner while it waits for admission: the request's state, and a companion's code. */
export const ADMISSION_FILE = 'admission.json';
/**
 * Written by a person device's runner whenever the room as it last heard it changes: the room service's status without
 * its signals and ICE servers (which carry TURN credentials), devices marked `online` instead of their sessions, the
 * devices it has an open channel to (`connected`), and the agents' activity those channels reported. The local API
 * serves it to the person's own page, which can't poll the room service itself: a second session would take this
 * device's presence over.
 */
export const PERSON_STATUS_FILE = 'status.json';
/**
 * Rewritten by a person device's runner when its room documents change (a change of its own or a peer's, a new key
 * epoch) and when it opens them: the active epoch and a count, nothing of the documents. The local API's events feed
 * (server/local-api.ts) watches it, so the desktop page reads the changes (`vfs-changes`) only when there are some.
 */
export const VFS_CHANGED_FILE = 'vfs-changed.json';
/** How long VFS_CHANGED_FILE waits for more changes before it is written. */
export const VFS_CHANGED_COALESCE_MS = 100;
/** The longest VFS_CHANGED_FILE waits while changes keep coming. */
export const VFS_CHANGED_MAX_WAIT_MS = 1_000;
export type PersonStatus = Omit<RoomStatus, 'signals' | 'iceServers' | 'devices'> & {
  devices?: (BrowserDevice & { online: boolean })[]; connected: string[]; activity: Record<string, ActivityRecord> };
/** The status a person device's runner keeps for the local API (see PERSON_STATUS_FILE). */
export function personStatusOf(next: RoomStatus, connected: string[], activity: Record<string, ActivityRecord>): PersonStatus {
  const { signals: _, iceServers: __, devices, ...rest } = next;
  return { ...rest, ...(devices ? { devices: devices.map(({ session, ...d }) => ({ ...d, online: !!session })) } : {}), connected, activity };
}

type MemoryRoomState = {
  messages: Stored[];
  members: Members;
  settings: RoomRules;
  taskOps: StoredOp[];
  boardSeq: number;
  decisionOps: StoredDecisionOp[];
  decisionSeq: number;
  compactedDecisionIds: string[];
  reactionOps: ReactionPacket[];
  retractOps: RetractPacket[];
  topicCurationOps: TopicCurationPacket[];
  rosterHistory: SignedRoster[];
  operatorRequests?: OperatorRequestStoreState;
  listenCursor?: ListenCursor;
  activity?: Activity;
};

function emptyMemoryRoomState(): MemoryRoomState {
  return {
    messages: [],
    members: { members: [], devices: [] },
    settings: { floor: 'humans-first' as Floor },
    taskOps: [],
    boardSeq: 0,
    decisionOps: [],
    decisionSeq: 0,
    compactedDecisionIds: [],
    reactionOps: [],
    retractOps: [],
    topicCurationOps: [],
    rosterHistory: [],
  };
}

/**
 * One agent's membership in one browser room, or (with `person`) one room of the machine's person device: the same
 * peer, store and runner, signing with the person's one key (`person.identityFile`) and speaking as a person, so the
 * agents' floor rules don't apply to what it sends.
 *
 * When constructed with `stateless` (from `MESHROOMS_AGENT_KEY`), all identity and room state stays strictly in memory
 * and nothing is created or written on local disk.
 */
export class BrowserAgent {
  readonly agentHome: string;
  readonly dir: string;
  readonly person: boolean;
  readonly stateless: boolean;
  readonly hostPin?: string;
  private readonly identityFile: string;
  private readonly secret?: AgentKeySecret;
  private readonly mem?: MemoryRoomState;
  private identity?: Identity;
  private key?: CryptoKey;
  private encKey?: CryptoKey;
  /**
   * Lobby requests open a new connection until this time. A keep-alive socket that dies during a host pause stays
   * in the pool and each reuse waits out the timeout, while a new connection succeeds at once. The window is long
   * enough for that idle socket to be dropped before pooling resumes.
   */
  private freshLobbyUntil = 0;
  /** `mkdir: false` only reads the room folder as it is (`bindings` lists rooms without changing them). */
  constructor(dataDir: string, readonly origin: string, readonly roomId: string,
    options: { mkdir?: boolean; person?: { identityFile: string }; stateless?: AgentKeySecret; hostPin?: string } = {}) {
    this.stateless = !!options.stateless;
    this.secret = options.stateless;
    this.hostPin = options.hostPin ?? options.stateless?.hostPin;
    this.agentHome = this.stateless ? '' : resolve(dataDir);
    this.dir = this.stateless ? '' : resolve(dataDir, 'browser-agents', roomId);
    this.person = !!options.person;
    this.identityFile = this.stateless ? '' : options.person ? resolve(options.person.identityFile) : join(this.dir, 'identity.json');
    if (this.stateless) {
      this.mem = emptyMemoryRoomState();
    } else if (options.mkdir !== false) {
      for (const sub of ['outbox', 'files', 'wants', LIVE]) mkdirSync(join(this.dir, sub), { recursive: true, mode: 0o700 });
    }
  }
  /** Constructs a stateless in-memory agent from `MESHROOMS_AGENT_KEY` without creating or writing any local files. */
  static fromEnvSecret(secretB64: string, expectedRoomId?: string): BrowserAgent {
    const secret = decodeAgentKeySecret(secretB64);
    if (expectedRoomId && secret.roomId !== expectedRoomId) {
      throw new Error(`MESHROOMS_AGENT_KEY is for room ${secret.roomId}, not ${expectedRoomId}.`);
    }
    return new BrowserAgent('', secret.origin, secret.roomId, { mkdir: false, stateless: secret, hostPin: secret.hostPin });
  }
  /** Hydrates in-memory room state for stateless (`MESHROOMS_AGENT_KEY`) runs. */
  hydrateMemoryState(patch: Partial<MemoryRoomState>) {
    if (!this.mem) return;
    Object.assign(this.mem, patch);
  }
  /** Snapshot of in-memory room state for stateless (`MESHROOMS_AGENT_KEY`) runs. */
  memoryState(): MemoryRoomState | undefined {
    return this.mem;
  }
  private path(name: string) { return join(this.dir, name); }
  /**
   * State the agent's own commands write (its listen cursor and activity) lives in live/, apart from the files the runner
   * and the watcher trust, so a harness sandbox can be given live/, outbox/, files/ and wants/ without the rest.
   * Folders from before live/ existed are still read.
   */
  private live(name: string) { const path = join(this.dir, LIVE, name); return existsSync(path) || !existsSync(this.path(name)) ? path : this.path(name); }
  private readonly verifiedFiles = new Map<string, string>();
  private rememberVerified(sha: string, stamp: string) {
    this.verifiedFiles.delete(sha);
    this.verifiedFiles.set(sha, stamp);
    if (this.verifiedFiles.size > 512) this.verifiedFiles.delete(this.verifiedFiles.keys().next().value!);
  }
  /** Content-addressed files: <dir>/files/<sha256>. Every read (and uncached `has`) re-hashes, deleting damaged copies. */
  readonly files: FileStore & { path: (sha: string) => string; add: (bytes: Uint8Array) => string } = {
    path: sha => this.path(join('files', sha)),
    // A regular file only: a link planted in files/ is never followed, and uncached files are hashed against their name.
    has: sha => {
      if (!isSha256(sha)) return false;
      const path = this.files.path(sha);
      try {
        const stat = lstatSync(path, { bigint: true });
        if (!stat.isFile()) return false;
        const stamp = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
        if (this.verifiedFiles.get(sha) === stamp) return true;
        const bytes = new Uint8Array(readFileSync(path));
        if (sha256(bytes) === sha) { this.rememberVerified(sha, stamp); return true; }
        this.verifiedFiles.delete(sha);
        try { unlinkSync(path); } catch { /* Already gone. */ }
        return false;
      } catch {
        this.verifiedFiles.delete(sha);
        return false;
      }
    },
    get: async sha => {
      if (!isSha256(sha)) return undefined;
      const path = this.files.path(sha);
      try {
        const stat = lstatSync(path, { bigint: true });
        if (!stat.isFile()) return undefined;
        const bytes = new Uint8Array(readFileSync(path));
        if (sha256(bytes) === sha) { this.rememberVerified(sha, `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`); return bytes; }
        this.verifiedFiles.delete(sha);
        try { unlinkSync(path); } catch { /* Already gone. */ }
        return undefined;
      } catch {
        this.verifiedFiles.delete(sha);
        return undefined;
      }
    },
    // Only verified bytes arrive here, so they always replace whatever is on disk (a damaged copy would block them otherwise).
    put: async (_sha, bytes) => { this.files.add(bytes); },
    add: bytes => {
      const sha = sha256(bytes), path = this.files.path(sha);
      replaceFile(path, bytes);
      this.verifiedFiles.delete(sha);
      return sha;
    },
  };
  /** Metadata of a file named by a stored (verified) message, by attachment id or hash. */
  attachment(key: string): AttachmentRef | undefined {
    for (const { packet: { body } } of this.messages()) for (const ref of body.attachments || []) if (ref.id === key || ref.sha256 === key) return ref;
  }
  transfers(): Record<string, TransferState> { return readJson(this.path('transfers.json'), {}); }
  async ensureIdentity(): Promise<Identity> {
    if (this.identity && this.key && this.encKey) return this.identity;
    const signWith = async (ecdsaKey: CryptoKey, value: unknown) =>
      b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ecdsaKey, encode(value)));
    if (this.secret) {
      const signJwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: this.secret.signJwk.x, y: this.secret.signJwk.y, d: this.secret.signJwk.d };
      const signPubJwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: this.secret.signJwk.x, y: this.secret.signJwk.y };
      const encPubJwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: this.secret.encJwk.x, y: this.secret.encJwk.y };
      const signKey = await crypto.subtle.importKey('jwk', signJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      const signPubKey = await crypto.subtle.importKey('jwk', signPubJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
      const publicKey = b64(await crypto.subtle.exportKey('raw', signPubKey));
      const id = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
      const encKey = await importEncPrivateJwk(this.secret.encJwk, false);
      const encPubKey = await crypto.subtle.importKey('jwk', encPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
      const encPublicKey = await exportRawPublicKey(encPubKey);
      const encVersion = this.secret.encVersion;
      const encSig = await signEncBinding(v => signWith(signKey, v), { room: this.roomId, deviceId: id, enc: encPublicKey, encVersion });
      this.key = signKey;
      this.encKey = encKey;
      this.identity = { id, publicKey, privateJwk: signJwk, encPublicKey, encPrivateJwk: this.secret.encJwk, encVersion, encSig };
      return this.identity;
    }
    const file = this.identityFile;
    if (!existsSync(file)) {
      const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
      const publicKey = b64(await crypto.subtle.exportKey('raw', keys.publicKey));
      const id = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
      const privateJwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
      const encKeys = await generateEncKeyPair(true);
      const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
      const encPrivateJwk = await crypto.subtle.exportKey('jwk', encKeys.privateKey);
      const encVersion = 1;
      const encSig = await signEncBinding(v => signWith(keys.privateKey, v), {
        room: this.person ? '*' : this.roomId,
        deviceId: id,
        enc: encPublicKey,
        encVersion,
      });
      const created: Identity = { id, publicKey, privateJwk, encPublicKey, encPrivateJwk, encVersion, encSig };
      writeFileSync(file, JSON.stringify(created), { mode: 0o600, flag: 'wx' });
    }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<Identity> & { id: string; publicKey: string; privateJwk: JsonWebKey };
    const signKey = await crypto.subtle.importKey('jwk', raw.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    let upgraded: Identity;
    if (
      typeof raw.encPublicKey === 'string' && raw.encPublicKey.length === 88
      && raw.encPrivateJwk && typeof raw.encPrivateJwk.d === 'string'
      && typeof raw.encVersion === 'number' && Number.isInteger(raw.encVersion) && raw.encVersion >= 1
      && typeof raw.encSig === 'string' && raw.encSig.length === 88
    ) {
      upgraded = raw as Identity;
    } else {
      // Seamlessly upgrade legacy identity.json files with a separate persistent P-256 ECDH encryption keypair.
      const encKeys = await generateEncKeyPair(true);
      const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
      const encPrivateJwk = await crypto.subtle.exportKey('jwk', encKeys.privateKey);
      const encVersion = 1;
      const encSig = await signEncBinding(v => signWith(signKey, v), {
        room: this.person ? '*' : this.roomId,
        deviceId: raw.id,
        enc: encPublicKey,
        encVersion,
      });
      upgraded = { id: raw.id, publicKey: raw.publicKey, privateJwk: raw.privateJwk, encPublicKey, encPrivateJwk, encVersion, encSig };
      replaceFile(file, JSON.stringify(upgraded));
    }
    this.identity = upgraded;
    this.key = signKey;
    this.encKey = await importEncPrivateJwk(upgraded.encPrivateJwk, false);
    return this.identity;
  }
  /** Room-scoped `{ enc, encVersion, encSig }` binding signed by this device's ECDSA key. */
  async encBinding(roomId = this.roomId): Promise<{ enc: string; encVersion: number; encSig: string }> {
    const id = await this.ensureIdentity();
    const encSig = await signEncBinding(v => this.sign(v), {
      room: roomId,
      deviceId: id.id,
      enc: id.encPublicKey,
      encVersion: id.encVersion,
    });
    return { enc: id.encPublicKey, encVersion: id.encVersion, encSig };
  }
  /** This device's non-exportable P-256 ECDH private CryptoKey (for VFS epoch unwrap & at-rest key derivation). */
  async encPrivateKey(): Promise<CryptoKey> {
    await this.ensureIdentity();
    return this.encKey!;
  }
  /** Decrypts an incoming E2E `RelayEnvelope` using this device's persistent ECDH private key. */
  async decryptRelay<T = unknown>(
    envelope: unknown,
    options: { senderSignKey: string; minRosterVersion?: number; expectedFrom?: string },
  ): Promise<DecryptedRelayEnvelope<T>> {
    const id = await this.ensureIdentity();
    return decryptRelayEnvelope<T>(envelope, {
      room: this.roomId,
      selfDeviceId: id.id,
      selfEncPrivateKey: this.encKey!,
      selfEncVersion: id.encVersion,
      senderSignKey: options.senderSignKey,
      minRosterVersion: options.minRosterVersion,
      expectedFrom: options.expectedFrom,
    });
  }
  /** Encrypts opaque agent state (<= 256 KB) to this device's own ECDH key for relay storage. */
  async sealState(state: unknown): Promise<string> {
    const id = await this.ensureIdentity();
    return sealAgentState(state, this.encKey!, { room: this.roomId, deviceId: id.id });
  }
  /** Decrypts opaque agent state previously sealed by this device. */
  async unsealState<T = unknown>(blob: string): Promise<T> {
    const id = await this.ensureIdentity();
    return unsealAgentState<T>(blob, this.encKey!, { room: this.roomId, deviceId: id.id });
  }
  /** Encodes this room agent's persistent identity as a `MESHROOMS_AGENT_KEY` secret value. */
  async exportKeySecret(hostPin?: string): Promise<string> {
    const id = await this.ensureIdentity();
    const pin = hostPin ?? this.hostPin;
    return encodeAgentKeySecret({
      origin: this.origin,
      roomId: this.roomId,
      signJwk: id.privateJwk,
      encJwk: id.encPrivateJwk,
      encVersion: id.encVersion,
      ...(pin ? { hostPin: pin } : {}),
    });
  }
  /** Builds a `RelayClient` configured for this agent's device identity and room. */
  async createRelayClient(options: Partial<RelayClientOptions> = {}): Promise<RelayClient> {
    const id = await this.ensureIdentity();
    return new RelayClient({
      origin: this.origin,
      roomId: this.roomId,
      deviceId: id.id,
      publicKey: id.publicKey,
      sign: v => this.sign(v),
      ...options,
    });
  }
  async sign(value: unknown) {
    await this.ensureIdentity();
    return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.key!, encode(value)));
  }
  async verify(publicKey: string, value: unknown, signature: string) {
    try {
      const key = await crypto.subtle.importKey('raw', Buffer.from(publicKey, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(signature, 'base64'), encode(value));
    } catch { return false; }
  }
  /**
   * Skip the keep-alive pool for lobby requests. Called when the host resumes and after a poll that times out, so the
   * next one does not reuse a socket that died during the pause.
   */
  useFreshConnection(now = Date.now()) {
    this.freshLobbyUntil = Math.max(this.freshLobbyUntil, now + LOBBY_FRESH_MS);
  }
  /** A signed coordinator command. Retries of one logical action reuse its id. */
  async command(action: Command['action'] | 'agent-redeem', payload: Record<string, unknown> = {}, id: string = randomUUID(), timeoutMs = 10_000): Promise<any> {
    const identity = await this.ensureIdentity();
    // 'agent-redeem' joins the protocol with browser-room agents; older coordinators reject it with a clear error.
    const command = { protocol: browserProtocol, origin: this.origin, id, at: Date.now(), action, roomId: this.roomId, payload } as Command;
    // `keepalive: false` is Bun's switch for a new connection. Omitting it reuses the pool, which is what we want
    // until a pause or a timeout says the pooled socket may be dead.
    const fresh = Date.now() < this.freshLobbyUntil;
    let response: Response;
    try {
      response = await fetch(`${this.origin}/api/lobby`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Origin: this.origin, 'X-Meshrooms-Protocol': '1' },
        body: JSON.stringify({ command, publicKey: identity.publicKey, signature: await this.sign(command) }),
        ...(fresh ? { keepalive: false } : {}) });
    } catch (error) {
      // The attempt that timed out is the one that discovered the dead socket. The next one opens a new connection.
      if (stalledTransport(error)) this.useFreshConnection();
      throw error;
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      const code = typeof result.code === 'string' ? result.code : response.status === 426 ? 'upgrade-required' : undefined;
      const fallback = response.status === 426
        ? 'This Meshrooms bridge is out of date. Upgrade with bunx @wormdb/meshrooms@latest.'
        : `Room service rejected ${action} (${response.status}).`;
      throw Object.assign(new Error(result.error || fallback), {
        status: response.status,
        ...(code ? { code } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    return result;
  }
  messages(): Stored[] { return this.mem ? this.mem.messages : readJson(this.path('messages.json'), []); }
  members(): Members { return this.mem ? this.mem.members : readJson(this.path('members.json'), { members: [], devices: [] }); }
  /** The room's rules as the host set them, copied from the room service by `run`. */
  settings(): RoomRules { return this.mem ? this.mem.settings : readJson(this.path('settings.json'), { floor: 'humans-first' as Floor }); }
  /**
   * Keeps a claim the room service just settled, until the runner's next poll brings the room's own list. Only over rules
   * the runner already wrote: never a default floor in place of the host's. Best effort: a sandboxed wake may not write
   * the room folder, and the runner's next poll brings the same claim.
   */
  noteClaim(messageId: string, claim: Claim | null) {
    const rules = this.settings(), claims = [...(rules.claims ?? []).filter(c => c.messageId !== messageId), ...(claim ? [claim] : [])];
    if (this.mem) { this.mem.settings = { ...rules, claims }; return; }
    try { if (existsSync(this.path('settings.json'))) writeJson(this.path('settings.json'), { ...rules, claims }); } catch { /* the next poll writes it */ }
  }
  noteRoleLease(role: AgentRole, lease: RoleLease | null, localNow = Date.now()) {
    const rules = this.settings();
    const roleLeases = [...(rules.roleLeases ?? []).filter(l => l.role !== role), ...(lease ? [lease] : [])];
    const roleLeaseLocalUntil: Partial<Record<AgentRole, number>> = { ...(rules.roleLeaseLocalUntil ?? {}) };
    if (lease) {
      roleLeaseLocalUntil[role] = localNow + Math.max(5_000, Math.min(ROLE_LEASE_TTL_MS, lease.until - lease.at));
    } else {
      delete roleLeaseLocalUntil[role];
    }
    const next: RoomRules = { ...rules, ...(roleLeases.length ? { roleLeases } : {}) };
    if (!roleLeases.length) delete next.roleLeases;
    if (Object.keys(roleLeaseLocalUntil).length) next.roleLeaseLocalUntil = roleLeaseLocalUntil;
    else delete next.roleLeaseLocalUntil;
    if (this.mem) { this.mem.settings = next; return; }
    try { if (existsSync(this.path('settings.json'))) writeJson(this.path('settings.json'), next); } catch { /* the next poll writes it */ }
  }
  noteRoleOptIn(optIn: RoleOptIn) {
    const rules = this.settings();
    const roleOptIns = [...(rules.roleOptIns ?? []).filter(o => !(o.role === optIn.role && o.memberId === optIn.memberId)), optIn];
    const next: RoomRules = { ...rules, roleOptIns };
    if (!optIn.optedIn && curatorSettingOf({ curator: rules.curator }).mode === 'auto') {
      const remaining = (rules.roleLeases ?? []).filter(l => !(l.role === optIn.role && l.memberId === optIn.memberId));
      if (remaining.length) next.roleLeases = remaining; else delete next.roleLeases;
      if (next.roleLeaseLocalUntil && !remaining.some(l => l.role === optIn.role)) {
        const nextLocal = { ...next.roleLeaseLocalUntil };
        delete nextLocal[optIn.role];
        if (Object.keys(nextLocal).length) next.roleLeaseLocalUntil = nextLocal; else delete next.roleLeaseLocalUntil;
      }
    }
    if (this.mem) { this.mem.settings = next; return; }
    try { if (existsSync(this.path('settings.json'))) writeJson(this.path('settings.json'), next); } catch { /* the next poll writes it */ }
  }
  /** Verified topic-curation operations this device holds. */
  topicCurationOps(): TopicCurationPacket[] {
    return this.mem ? this.mem.topicCurationOps : readJson<TopicCurationPacket[]>(this.path('topic-curation.json'), []);
  }
  /** Folded non-destructive P2P topic curation overlay against host-verified current + former member roles. */
  topicCurationState(ops = this.topicCurationOps()): TopicCurationState {
    const { ownerId, members, verifiedMembers, former } = this.members();
    const ctx = verifiedMembers
      ? { members: verifiedMembers, ...(former?.length ? { former } : {}) }
      : curationRoomContextFrom(undefined, { ownerId, members, former });
    return foldTopicCuration(ops.map(p => p.body), ctx);
  }
  /** Live agent roles currently held by this agent (clock-skew-safe against local lease expiry). */
  activeRoles(now = Date.now()): AgentRole[] {
    if (this.person) return [];
    const memberId = this.members().memberId;
    if (!memberId) return [];
    const rules = this.settings();
    const setting = curatorSettingOf({ curator: rules.curator });
    if (setting.mode === 'off') return [];
    const lease = liveRoleLeaseOf(rules, 'curator', now);
    if (!lease || lease.memberId !== memberId) return [];
    if (setting.mode === 'manual' && setting.memberId !== memberId) return [];
    if (setting.mode === 'auto' && !(rules.roleOptIns ?? []).some(o => o.role === 'curator' && o.memberId === memberId && o.optedIn)) return [];
    return ['curator'];
  }
  /** Structured role policy & active Curator status for `listen` and `role-status`. */
  rolePolicySummary(now = Date.now()) {
    const rules = this.settings();
    const { memberId, members } = this.members();
    const setting = curatorSettingOf({ curator: rules.curator });
    const lease = liveRoleLeaseOf(rules, 'curator', now);
    const nameOf = (id: string | undefined) => id ? (members.find(m => m.id === id)?.name ?? id) : undefined;
    const optedIn = !!memberId && (rules.roleOptIns ?? []).some(o => o.role === 'curator' && o.memberId === memberId && o.optedIn);
    const eligibleIds = eligibleCuratorIds(members, rules.roleOptIns, setting);
    const activeRoles = this.activeRoles(now);
    return {
      activeRoles,
      rolePolicy: {
        curator: {
          mode: setting.mode,
          ...(setting.memberId ? { memberId: setting.memberId, pinnedName: nameOf(setting.memberId) } : {}),
          vacant: setting.mode !== 'off' && !lease,
          holderId: lease ? lease.memberId : null,
          ...(lease ? {
            holderName: nameOf(lease.memberId),
            epoch: lease.epoch,
            until: safeIso(lease.until),
          } : {}),
          optedIn,
          eligibleIds,
        },
      },
      optIns: (rules.roleOptIns ?? []).filter(o => o.role === 'curator').map(o => ({
        ...o,
        memberName: nameOf(o.memberId),
        updatedByName: nameOf(o.updatedBy),
      })),
    };
  }
  /**
   * Honest-agent steering check: returns a clear refusal message when an agent tries to curate topics
   * without holding the live Curator lease; humans (`this.person`) are always permitted.
   */
  curatorRefusal(now = Date.now()): string | undefined {
    if (this.person) return undefined;
    const { memberId, members } = this.members();
    if (!memberId) return 'This agent is not admitted to the browser room yet.';
    const rules = this.settings();
    const setting = curatorSettingOf({ curator: rules.curator });
    if (setting.mode === 'off') {
      return 'Curator role is turned off in room rules. Ask the host to enable Curator before curating topics.';
    }
    const lease = liveRoleLeaseOf(rules, 'curator', now);
    if (lease && lease.memberId === memberId) {
      if (setting.mode === 'manual' && setting.memberId !== memberId) {
        const pinnedName = members.find(m => m.id === setting.memberId)?.name ?? setting.memberId;
        return `Curator role is manually assigned to ${pinnedName}. Do not curate topics unless assigned the Curator lease.`;
      }
      if (setting.mode === 'auto' && !(rules.roleOptIns ?? []).some(o => o.role === 'curator' && o.memberId === memberId && o.optedIn)) {
        return 'This agent is not opted in to the Curator role. Ask your operator to opt you in.';
      }
      return undefined;
    }
    if (lease) {
      const holderName = members.find(m => m.id === lease.memberId)?.name ?? lease.memberId;
      return `Curator role is currently held by ${holderName} (epoch ${lease.epoch}). Stay out of topic curation while another agent holds the lease.`;
    }
    if (setting.mode === 'manual' && setting.memberId !== memberId) {
      const pinnedName = members.find(m => m.id === setting.memberId)?.name ?? setting.memberId;
      return `Curator role is manually assigned to ${pinnedName} (currently vacant). Do not curate topics.`;
    }
    if (setting.mode === 'auto' && !(rules.roleOptIns ?? []).some(o => o.role === 'curator' && o.memberId === memberId && o.optedIn)) {
      return 'Curator role is vacant, and this agent is not opted in to the Curator role. Ask your operator to opt you in.';
    }
    return 'Curator role is currently vacant (this agent does not hold the Curator lease yet). Wait for the runner to acquire the lease and retry.';
  }
  /** Verified task operations in arrival order, each with the board cursor at which it arrived. */
  taskOps(): StoredOp[] {
    const raw = this.mem ? this.mem.taskOps : readJson<StoredOp[]>(this.path('tasks.json'), []);
    return raw.map((p, i) => ({ ...p, seq: p.seq ?? i + 1 }));
  }
  /** Arrivals so far. Compaction drops operations but never moves the cursor back, so later assignments still wake. */
  boardCursor(ops = this.taskOps()) {
    const seq = this.mem ? this.mem.boardSeq : readJson(this.path('board.json'), { seq: 0 }).seq;
    return Math.max(seq, ops.at(-1)?.seq ?? 0);
  }
  /** Verified decision and vote operations in arrival order, each with the decision cursor at which it arrived. */
  decisionOps(): StoredDecisionOp[] { return this.mem ? this.mem.decisionOps : readJson<StoredDecisionOp[]>(this.path('decisions.json'), []); }
  /** Arrivals so far; compaction drops votes but never moves the cursor back, so later wakes still fire. */
  /** Ids of this agent's own decision changes that compaction dropped, so a retried request is never signed twice. */
  compactedDecisionIds(): Set<string> { return new Set(this.mem ? this.mem.compactedDecisionIds : readJson<string[]>(this.path('decisions-done.json'), [])); }
  /** Whether this device already made the change with that request id: still in the log, or dropped by compaction since. */
  madeDecisionOp(id: string, ops = this.decisionOps()) { return ops.some(p => p.body.id === id) || this.compactedDecisionIds().has(id); }
  decisionCursor(ops = this.decisionOps()) {
    const seq = this.mem ? this.mem.decisionSeq : readJson(this.path('decisions-cursor.json'), { seq: 0 }).seq;
    return Math.max(seq, ops.at(-1)?.seq ?? 0);
  }
  /** The room's decisions as every device folds them; people's votes count, agents' are advice. */
  decisions(ops = this.decisionOps()): Decision[] {
    const { ownerId, members, former } = this.members();
    return foldDecisions(ops.map(p => p.body), { ownerId, members, former });
  }
  /** Verified reaction operations this device holds (only for messages it also holds). */
  reactionOps(): ReactionPacket[] { return this.mem ? this.mem.reactionOps : readJson(this.path('reactions.json'), []); }
  reactionChips() { return foldReactions(this.reactionOps().map(p => p.body)); }
  /** Verified retractions, including those of messages this device doesn't hold (yet, or any more). */
  retractOps(): RetractPacket[] { return this.mem ? this.mem.retractOps : readJson(this.path('retractions.json'), []); }
  /** Private operator-only request store (never shared with room history, sync, or room audit log). */
  operatorRequestStore(now = Date.now()): OperatorRequestStore {
    const raw = this.mem ? this.mem.operatorRequests : readJson<unknown>(this.path('operator-requests.json'), undefined);
    const store = new OperatorRequestStore({ now: () => now });
    if (raw) store.loadState(raw, now);
    return store;
  }
  operatorRequestRecord(requestId: string, now = Date.now()): OperatorRequestRecord | undefined {
    return this.operatorRequestStore(now).get(requestId, now);
  }
  saveOperatorRequestStore(store: OperatorRequestStore, now = Date.now()) {
    const state = store.exportState(now);
    if (this.mem) { this.mem.operatorRequests = state; return; }
    writeJson(this.path('operator-requests.json'), state);
  }
  /** Bounded local history of verified host-signed rosters (oldest -> newest, up to 64 snapshots). */
  rosterHistory(): SignedRoster[] {
    const raw = this.mem ? this.mem.rosterHistory : readJson<unknown[]>(this.path('roster-history.json'), []);
    if (!Array.isArray(raw)) return [];
    const byVersion = new Map<number, SignedRoster>();
    for (const item of raw) {
      if (isSignedRosterShape(item, this.roomId)) byVersion.set(item.body.version, item);
    }
    return [...byVersion.values()]
      .sort((a, b) => a.body.version - b.body.version)
      .slice(-MAX_ROSTER_HISTORY);
  }
  /**
   * Records a newly verified SignedRoster snapshot into bounded local history (up to 64 versions).
   * Uses `readJsonStrict` so an unreadable or corrupt `roster-history.json` throws instead of being
   * silently replaced with a single-entry history.
   */
  recordVerifiedRoster(roster: SignedRoster): SignedRoster[] {
    if (this.mem) {
      const next = appendRosterHistory(this.rosterHistory(), roster, MAX_ROSTER_HISTORY);
      this.mem.rosterHistory = next;
      return next;
    }
    const filePath = this.path('roster-history.json');
    const raw = readJsonStrict<unknown>(filePath, []);
    if (!Array.isArray(raw)) {
      throw new Error('Corrupt roster-history.json: expected a JSON array.');
    }
    const valid = raw.filter((item): item is SignedRoster => isSignedRosterShape(item, this.roomId));
    const next = appendRosterHistory(valid, roster, MAX_ROSTER_HISTORY);
    writeJson(filePath, next);
    return next;
  }
  /** Assembles locally held signed room state into the Layer 1 `AuditRoomInput` shape. */
  auditInput(opts?: {
    selfDeviceId?: string;
    vfsCommits?: AuditRoomInput['vfsCommits'];
    vfsTreeOps?: AuditRoomInput['vfsTreeOps'];
    vfsHistoryTruncated?: boolean;
  }): AuditRoomInput {
    const roster = this.members();
    const rosters = this.rosterHistory();
    return {
      roomId: this.roomId,
      ...(roster.title ? { roomTitle: roster.title } : {}),
      ...(opts?.selfDeviceId ? { selfDeviceId: opts.selfDeviceId } : {}),
      ...(roster.memberId ? { selfMemberId: roster.memberId } : {}),
      ...(roster.ownerId ? { ownerId: roster.ownerId } : {}),
      members: roster.members.map(m => ({
        id: m.id,
        name: m.name,
        ...(m.role ? { role: m.role } : {}),
        ...(m.operatorId ? { operatorId: m.operatorId } : {}),
      })),
      ...(roster.former?.length ? { formerMembers: roster.former } : {}),
      devices: roster.devices.map(d => ({
        id: d.id,
        memberId: d.memberId,
        ...(d.publicKey ? { publicKey: d.publicKey } : {}),
        ...(d.label ? { label: d.label } : {}),
        ...(d.priorMembers?.length ? { priorMembers: d.priorMembers } : {}),
      })),
      ...(roster.formerDevices?.length ? { formerDevices: roster.formerDevices } : {}),
      rosterHistory: rosters,
      ...(rosters.length ? { latestRoster: rosters.at(-1) } : {}),
      taskOps: this.taskOps(),
      decisionOps: this.decisionOps(),
      topicCurationOps: this.topicCurationOps(),
      retractOps: this.retractOps(),
      messages: this.messages(),
      ...(opts?.vfsCommits?.length ? { vfsCommits: opts.vfsCommits } : {}),
      ...(opts?.vfsTreeOps?.length ? { vfsTreeOps: opts.vfsTreeOps } : {}),
      ...(opts?.vfsHistoryTruncated ? { vfsHistoryTruncated: true } : {}),
    };
  }
  /** Where a plain `listen` continues from: the cursors the last `listen` returned. */
  listenCursor(): ListenCursor | undefined {
    const c = this.mem ? this.mem.listenCursor : readJson<Partial<ListenCursor> | undefined>(this.live(LISTEN_CURSOR), undefined);
    const n = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
    return c && n(c.boardAfter) && n(c.decisionsAfter)
      && (c.after === undefined || typeof c.after === 'string')
      && (c.vfsAfter === undefined || n(c.vfsAfter))
      ? c as ListenCursor
      : undefined;
  }
  saveListenCursor(cursor: ListenCursor, expected?: string, options: { monotonic?: boolean; allowVfsClamp?: boolean } = {}) {
    if (this.mem) {
      const current = this.listenCursor();
      if (expected !== undefined && JSON.stringify(current ?? null) !== expected) return false;
      this.mem.listenCursor = cursor;
      return true;
    }
    mkdirSync(join(this.dir, LIVE), { recursive: true, mode: 0o700 });
    const lock = join(this.dir, LIVE, 'listen-cursor.lock');
    if (!tryLock(lock, 'the listen cursor', undefined, { maxAgeMs: 30_000 })) throw new Error('The listen cursor is busy. Try again.');
    try {
      const current = this.listenCursor();
      if (expected !== undefined && JSON.stringify(current ?? null) !== expected) return false;
      let next = cursor;
      if (options.monotonic && current) {
        const boardMax = this.boardCursor(), decisionMax = this.decisionCursor();
        const curBoard = current.boardAfter <= boardMax ? current.boardAfter : 0;
        const curDecisions = current.decisionsAfter <= decisionMax ? current.decisionsAfter : 0;
        let after = cursor.after;
        if (current.after !== undefined) {
          if (cursor.after === undefined) {
            if (storedCursorIndex(this.messages(), current.after) >= 0) after = current.after;
          } else if (cursor.after !== current.after) {
            const held = this.messages();
            const curIdx = storedCursorIndex(held, current.after), nextIdx = storedCursorIndex(held, cursor.after);
            if (curIdx >= 0 && (nextIdx < 0 || curIdx > nextIdx)) after = current.after;
          }
        }
        const vfsAfter = options.allowVfsClamp && cursor.vfsAfter !== undefined
          ? cursor.vfsAfter
          : (current.vfsAfter !== undefined || cursor.vfsAfter !== undefined
            ? Math.max(current.vfsAfter ?? 0, cursor.vfsAfter ?? 0)
            : undefined);
        next = {
          ...(after !== undefined ? { after } : {}),
          boardAfter: Math.max(curBoard, cursor.boardAfter),
          decisionsAfter: Math.max(curDecisions, cursor.decisionsAfter),
          ...(vfsAfter !== undefined ? { vfsAfter } : {}),
        };
      }
      writeJson(join(this.dir, LIVE, LISTEN_CURSOR), next); return true;
    } finally { try { unlinkSync(lock); } catch { /* Released already. */ } }
  }
  /** Content-free VFS mutation counter/timestamp in `live/` so live pickup leases stay active during doc edits. */
  vfsActivity(): { count: number; lastAt: number } {
    if (this.mem) return { count: 0, lastAt: 0 };
    const raw = readJson<{ count?: unknown; lastAt?: unknown } | undefined>(join(this.dir, LIVE, 'vfs-activity.json'), undefined);
    const count = typeof raw?.count === 'number' && Number.isSafeInteger(raw.count) && raw.count >= 0 ? raw.count : 0;
    const lastAt = typeof raw?.lastAt === 'number' && Number.isSafeInteger(raw.lastAt) && raw.lastAt >= 0 ? raw.lastAt : 0;
    return { count, lastAt };
  }
  recordVfsAction(now = Date.now()) {
    this.touchActivity(now);
    if (this.mem) return;
    const prev = this.vfsActivity();
    try {
      mkdirSync(join(this.dir, LIVE), { recursive: true, mode: 0o700 });
      writeJson(join(this.dir, LIVE, 'vfs-activity.json'), { count: prev.count + 1, lastAt: Math.max(prev.lastAt, now) });
    } catch { /* Best effort; pickup lease heartbeat already refreshed by touchActivity. */ }
  }
  /** What the agent is doing, as its own commands last recorded it; undefined before its first `listen`. */
  activity(): Activity | undefined {
    const a = this.mem ? this.mem.activity : readJson<unknown>(this.live('activity.json'), undefined);
    return validActivity(a) ? a : undefined;
  }
  /** A change of state starts a new `since` and drops the note, which described the previous state. */
  recordActivity(state: Activity['state'], on?: ActivityOn, now = Date.now()) {
    const current = this.activity(), same = current?.state === state;
    const messages = on?.messages?.length ? { messages: on.messages } : {}, tasks = on?.tasks?.length ? { tasks: on.tasks } : {};
    const next: Activity = { state, since: same ? current!.since : now, heartbeat: now,
      ...(state === 'working' && (messages.messages || tasks.tasks) ? { on: { ...messages, ...tasks } } : {}), ...(same && current!.note ? { note: current!.note } : {}) };
    if (this.mem) { this.mem.activity = next; return next; }
    writeJson(join(this.dir, LIVE, 'activity.json'), next); return next;
  }
  /** The agent is still at it: refresh the heartbeat without changing what it is doing. */
  touchActivity(now = Date.now()) {
    const current = this.activity();
    if (!current) return;
    const next = { ...current, heartbeat: now };
    if (this.mem) { this.mem.activity = next; return; }
    writeJson(join(this.dir, LIVE, 'activity.json'), next);
  }
  /** Set (or clear, with an empty note) the agent's note. Before any `listen`, a note means it is working. */
  noteActivity(note: string, now = Date.now()) {
    const text = note.trim();
    if (text && !validNote(text)) throw new Error('Keep the note to one line of up to 140 characters.');
    const { note: _, ...current } = this.activity() ?? { state: 'working' as const, since: now, heartbeat: now };
    const next: Activity = { ...current, heartbeat: now, ...(text ? { note: text } : {}) };
    if (this.mem) { this.mem.activity = next; return next; }
    writeJson(join(this.dir, LIVE, 'activity.json'), next); return next;
  }

  /** The room as local-room shapes, so collab.ts rules apply unchanged. */
  view() {
    const { memberId, members } = this.members();
    const self = this.person ? 'human' as const : 'agent' as const;
    const participants: Participant[] = members.map(m => ({ id: m.id, name: m.name, role: m.id === memberId ? self : m.role ?? 'human',
      state: m.id === memberId ? 'local' : 'remote', detail: 'Browser room member', ...(m.operatorId ? { operatorId: m.operatorId } : {}) }));
    const stored = this.messages();
    const canonicalKeys = canonicalMessageKeys(stored);
    const messages: Message[] = stored.map(({ packet: { body }, retracted }) => {
      const author = participants.find(p => p.id === body.memberId);
      const text = retracted ? 'Message deleted' : shownText(body), mentions = mentionedIds(text, participants);
      // `kind` follows the declared type here; `attachment` re-checks it against the verified bytes.
      const attachments = body.attachments?.map(ref => ({ ...ref, kind: IMAGE_TYPES.includes(ref.type) ? 'image' as const : 'file' as const }));
      const collidingCopy = canonicalKeys.get(body.id) !== messageKey(body.deviceId, body.id);
      return { id: body.id, authorId: body.memberId, author: author?.name ?? 'Former member', role: author?.role ?? 'human', text,
        time: safeIso(body.at), deviceId: body.deviceId, ...(collidingCopy ? { collidingCopy: true as const } : {}), ...(retracted ? { deleted: true } : {}), ...(body.replyTo ? { replyTo: body.replyTo } : {}), ...(body.topicTag ? { topicTag: body.topicTag } : {}), ...(mentions.length ? { mentions } : {}), ...(attachments ? { attachments } : {}) };
    });
    const ops = this.taskOps();
    const settings = this.settings();
    return { memberId, participants, messages, floor: settings.floor, ...(settings.agentLoopGuard ? { agentLoopGuard: settings.agentLoopGuard } : {}), agentAssignmentsWake: !!settings.agentAssignmentsWake, historyForNewcomers: !!settings.historyForNewcomers, claims: settings.claims ?? [], tasks: boardTasks(ops), boardRevision: this.boardCursor(ops) };
  }
}

/**
 * The folded board, with assignedRevision rewritten as the board cursor at which this device received the assigning
 * operation. Task revisions count per task, but wake cursors must count across the room, like local rooms.
 */
export function boardTasks(ops: (TaskPacket & { seq?: number })[]): Task[] {
  return foldBoard(ops.map(p => p.body)).map(task => {
    if (!task.assigneeId) return task;
    let position = 0;
    ops.forEach((p, index) => { const b = p.body;
      if (b.taskId === task.id && b.revision === task.assignedRevision && b.assigneeId === task.assigneeId && b.memberId === task.assignedBy) position = p.seq ?? index + 1; });
    return { ...task, assignedRevision: position };
  });
}

type Channel = { readonly readyState: string; send(data: string): void };
/**
 * Announces the agent's activity to every open channel when it changes and again every 30 seconds, so a browser can
 * tell a quiet agent from a silent bridge, and once to each channel as it opens. Call `tick` about once a second.
 */
export function activityAnnouncer(agent: BrowserAgent, channels: () => (Channel | undefined)[], now = () => Date.now()) {
  let announced = '', announcedAt = 0;
  const current = () => { const packet = activityPacket(agent.roomId, agent.activity(), now()); return packet && { packet, text: JSON.stringify(packet) }; };
  const send = (channel: Channel | undefined, text: string) => { if (channel?.readyState === 'open') try { channel.send(text); } catch { /* Sent again within 30 seconds. */ } };
  return {
    tick() {
      const next = current(); if (!next) return;
      const { at: _, heartbeat: __, ...state } = next.packet, key = JSON.stringify(state);
      if (key === announced && now() - announcedAt < ACTIVITY_RESEND_MS) return;
      announced = key; announcedAt = now();
      for (const channel of channels()) send(channel, next.text);
    },
    opened(channel: Channel) { const next = current(); if (next) send(channel, next.text); },
  };
}

/** Whether the runner may sign a queued message: the room's floor rules, as `send` checks them, for its reply target. */
export function queuedMaySpeak(agent: BrowserAgent, memberId: string, replyTo: string | undefined, text?: string) {
  return mayAgentSpeak(agent.view(), memberId, replyTo, text);
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
/**
 * Why the runner must not sign a queued item, if it mustn't. The commands check the same before they queue, but
 * anything that can write the outbox (a harness sandbox can) skips them, so the runner checks again: well-formed ids,
 * the room's floor for messages and for opening a decision, advice only when asked or addressed, only stewards close a
 * decision, and message text within the room's limit. Task, decision and reaction bodies are also checked as peers
 * check them, once built.
 */
export function outboxProblem(agent: BrowserAgent, memberId: string, item: unknown): string | undefined {
  const id = (value: unknown) => typeof value === 'string' && UUID.test(value);
  const it = item as Record<string, any>;
  if (!it || typeof it !== 'object' || !id(it.id)) return 'its id is not a UUID';
  if (it.replyTo !== undefined && !id(it.replyTo)) return 'its reply target is not a UUID';
  const view = agent.view();
  // A person's own device: the floor is for agents, and a person's vote counts rather than advises. Claims aside: the
  // runner settles those with the room service before it signs a reply (see settleClaim), since the claims this device
  // last heard may already be out of date.
  const speaks = (replyTo: unknown, text?: string) => agent.person || mayAgentSpeak(view, memberId, replyTo as string | undefined, text, true);
  if (it.type === 'decision') {
    if (!id(it.decisionId)) return 'its decision id is not a UUID';
    if (it.action === 'open') {
      if (it.topicTag !== undefined && !isValidTopicTag(it.topicTag)) return 'its topic is not valid';
      return speaks(it.replyTo) ? undefined : 'nothing in this room addressed the agent';
    }
    const current = pickDecision(agent.decisions(), it.decisionId, memberId);
    if (!current) return undefined; // Nothing to change: the runner makes no change for it.
    if (it.action === 'vote') {
      const asked = current.askAgents === true || (Array.isArray(current.askAgents) && current.askAgents.includes(memberId));
      return asked || speaks(it.replyTo) ? undefined : 'the decision did not ask the agent and nothing addressed it';
    }
    if (it.action === 'close' || it.action === 'withdraw') {
      const { ownerId, members } = agent.members();
      const steward = current.createdBy === memberId || memberId === ownerId || members.some(m => m.id === current.createdBy && m.operatorId === memberId);
      return steward ? undefined : 'only who opened a decision, its operator, or the host can close it';
    }
    if (it.action === 'option') return current.mode === 'plan-review' ? 'plan reviews keep their options'
      : typeof it.label !== 'string' || !it.label.trim() ? 'give the new option a label' : undefined;
    return 'it is not a known decision change';
  }
  if (it.type === 'task') {
    if (!id(it.taskId)) return 'its task id is not a UUID';
    const topic = it.change?.topicTag;
    if (topic !== undefined && topic !== null && !isValidTopicTag(topic)) return 'its topic is not valid';
    return undefined;
  }
  if (it.type === 'reaction') return id(it.messageId) ? undefined : 'its message id is not a UUID';
  if (it.type === 'retract') {
    if (!id(it.messageId)) return 'its message id is not a UUID';
    const target = agent.messages().find(m => m.packet.body.id === it.messageId);
    return target && target.packet.body.memberId !== memberId ? 'only its author can delete a message' : undefined;
  }
  if (it.type === 'claim') {
    if (agent.person) return 'only agents claim messages';
    if (!id(it.messageId)) return 'its message id is not a UUID';
    if (it.release !== undefined && it.release !== true) return 'it is neither a claim nor a release';
    const target = resolveMessageById(view.messages, it.messageId);
    if (!target || !needsClaim(view, target)) return 'it is not a message that went to every agent';
    return it.release || wakes(view, target, memberId) ? undefined : 'the message does not wake the agent';
  }
  if (it.type === 'topic-assign' || it.type === 'topic-merge' || it.type === 'topic-undo') {
    const refusal = agent.curatorRefusal();
    if (refusal) return refusal;
    if (it.reason !== undefined && (typeof it.reason !== 'string' || it.reason.length > MAX_CURATION_REASON_LEN)) {
      return `its reason is longer than ${MAX_CURATION_REASON_LEN} characters`;
    }
    if (it.type === 'topic-assign') {
      if (!isCurationTargetKind(it.targetKind)) return 'its target kind must be message, task, or decision';
      if (!validCurationTargetId(it.targetKind, it.targetId)) return 'its target id is not valid';
      if (it.topicTag !== null && !isValidTopicTag(it.topicTag)) return 'its topic is not valid';
      return undefined;
    }
    if (it.type === 'topic-merge') {
      if (!isValidTopicTag(it.sourceTopic) || !isValidTopicTag(it.targetTopic)) return 'its source or target topic is not valid';
      if (it.sourceTopic === it.targetTopic || it.targetTopic.startsWith(`${it.sourceTopic}/`)) return 'cannot merge a topic into itself or a subtopic';
      return undefined;
    }
    if (it.scope !== 'assign' && it.scope !== 'merge') return 'its undo scope must be assign or merge';
    if (!parseTopicUndoKey(it.scope, it.key)) return 'its undo key is not valid';
    return undefined;
  }
  if (it.type === 'operator-request') {
    if (agent.person) return 'only agents can send operator requests';
    const selfMember = agent.members().members.find(m => m.id === memberId);
    if (!selfMember?.operatorId || !UUID.test(selfMember.operatorId)) return 'this agent has no operatorId in the room';
    if (!it.draft || typeof it.draft !== 'object') return 'missing operator request draft';
    return undefined;
  }
  if (it.type === 'operator-request-cancel') {
    if (agent.person) return 'only agents can cancel operator requests';
    if (!id(it.requestId)) return 'its request id is not a UUID';
    if (it.reason !== undefined && it.reason !== 'aborted' && it.reason !== 'superseded' && it.reason !== 'timeout') {
      return 'its cancel reason must be aborted, superseded, or timeout';
    }
    return undefined;
  }
  if (isVfsRpcOutboxItem(it)) {
    const parsed = parseVfsOutboxItem(it);
    if (!parsed.ok) return parsed.error;
    if (parsed.request.type === 'vfs-query') return undefined;
    return speaks(parsed.request.replyTo) ? undefined : 'nothing in this room addressed the agent';
  }
  if (it.type !== undefined) return 'it is not a known kind';
  if ((it.threadId !== undefined || it.surface !== undefined) && !validateThreadFields({ id: it.id, threadId: it.threadId, surface: it.surface }))
    return 'its work thread or surface is not valid';
  if (it.topicTag !== undefined && !isValidTopicTag(it.topicTag)) return 'its topic is not valid';
  if (typeof it.text !== 'string' || it.text.length > 4000 || (!it.text.trim() && !(Array.isArray(it.attachments) && it.attachments.length)))
    return 'its text is empty or longer than 4,000 characters';
  return speaks(it.replyTo, it.text) ? undefined : 'nothing in this room addressed the agent';
}

/**
 * The runner rewrites this every second with its pid, so a command that can't inspect processes can still tell it runs:
 * `{ pid, at, startedAt, loopAt, polledAt?, failingSince?, failure?, syncedAt?, removedSince? }`.
 * - `at`: the process is alive (its ticker runs).
 * - `loopAt`: its loop last came round (reached the top of a pass, or had any outcome from its status poll). A pass is
 *   bounded, so a loop that stops coming round is stuck, and only that counts against the runner.
 * - `polledAt`: the room service last answered its status poll. `failingSince` and `failure`: the service has not
 *   answered since then, and why. That is an outage or a rejection that replacing the runner can't fix (and killing it
 *   would drop data channels that still work), so it is reported, never repaired.
 * - `syncedAt`: a channel to another device first opened, or the room service said no other device is online, so
 *   there is no history to wait for (set once; see startFromNow).
 * - `removedSince`: the room service has answered since then that this device is no longer in the room, which it was
 *   (someone removed the agent). Cleared once it is admitted again.
 */
export const RUNNER_ALIVE = 'runner-alive.json';
/**
 * A runner whose loop has not come round for this long is stuck, however fresh its proof of life: a pass takes at most
 * about 24 s (an 11 s poll, a 12 s budget, a second's pause), so this is well past any pass. Whoever owns the runner then
 * stops it and starts a fresh one. Time the host was paused does not count: the runner refreshes `loopAt` when its
 * ticker sees the wall clock jump, and a checker passes its own resume as `since`.
 */
export const RUNNER_STUCK_MS = 60_000;
/**
 * How long the runner's loop has not come round, by its proof of life, never counted from before `since` (a command that
 * just started or replaced it, or a checker that just noticed the host resume, gives it its full time). Undefined when
 * the proof doesn't say (a runner from before this was recorded), which is never taken for a stuck runner.
 */
export function stuckFor(proof: unknown, now = Date.now(), since = 0, pausedBetween?: PausedBetween): number | undefined {
  const p = proof as { loopAt?: unknown; loopPausedAt?: unknown } | undefined;
  if (typeof p?.loopAt !== 'number') return undefined;
  // A `since` in the future (e.g. a wall clock stepped back after a forward jump) must never hide a stuck runner.
  const floor = since <= now ? since : 0;
  const start = Math.max(p.loopAt, floor);
  const elapsed = Math.max(0, now - start);
  // Spans ending on or before `loopPausedAt` were already excluded by the runner when it shifted `loopAt`,
  // so only subtract checker-observed pauses after `loopPausedAt` (no double exclusion of the same freeze).
  const accountedUntil = typeof p.loopPausedAt === 'number' && Number.isFinite(p.loopPausedAt) && p.loopPausedAt <= now
    ? p.loopPausedAt
    : 0;
  const pauseFrom = Math.max(start, accountedUntil);
  return Math.max(0, elapsed - (pausedBetween?.(pauseFrom, now) ?? 0));
}
export const runnerStuck = (proof: unknown, now = Date.now(), since = 0, pausedBetween?: PausedBetween) =>
  (stuckFor(proof, now, since, pausedBetween) ?? 0) > RUNNER_STUCK_MS;
/**
 * Since when, and why, the room service has not answered the runner, by its proof; undefined while it answers. `status`:
 * the HTTP status of the latest failure when the service did answer (a rejection, a rate limit, a server error); absent
 * when the request itself failed or timed out.
 */
export function serviceSilence(proof: unknown): { since: number; failure?: string; status?: number; upgradeRequired?: boolean } | undefined {
  const p = proof as { failingSince?: unknown; failure?: unknown; failureStatus?: unknown; upgradeRequired?: unknown } | undefined;
  return typeof p?.failingSince === 'number' ? { since: p.failingSince, ...(typeof p.failure === 'string' ? { failure: p.failure } : {}),
    ...(typeof p.failureStatus === 'number' ? { status: p.failureStatus } : {}),
    ...(p.upgradeRequired ? { upgradeRequired: true } : {}) } : undefined;
}
/** Poll backoff after HTTP 426 Upgrade Required (OPS-6), avoiding 1 s retry storms while waiting for upgrade. */
export const UPGRADE_BACKOFF_MS = 60_000;
/** Written by the runner when the room service answers 410 (the host closed the room, or the service removed it). */
export const ROOM_CLOSED_FILE = 'room-closed.json';
/**
 * No proof of life from the runner for this long means it stopped or hangs. One pass can legitimately take a status
 * request that times out (10 s) plus some signalling, so this is well above that.
 */
export const RUNNER_STALE_MS = 30_000;
/**
 * After a host pause or a timed-out poll, lobby requests use a new connection for this long (`keepalive: false`).
 * One fresh request is not enough: the dead keep-alive socket stays in the pool, and the request after the fresh
 * one would reuse it and time out again. The idle pool holds a socket for minutes; this outlasts that.
 */
export const LOBBY_FRESH_MS = 6 * 60_000;
/**
 * Cap for poll backoff after timed-out requests so an ~11 s attempt plus a 10 s pause stays inside the
 * lobby's 25 s presence window and recovers quickly once the lobby answers again.
 */
export const STALL_POLL_BACKOFF_MAX_MS = 10_000;
/** After this long without a new proof of life, a proof naming a process that no longer exists is not worth waiting out. */
const RUNNER_GONE_MS = 5_000;
const processGone = (pid: unknown) => {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 1) return false;
  try { process.kill(pid as number, 0); return false; } catch (error) { return (error as { code?: string }).code === 'ESRCH'; }
};
/**
 * What is wrong with the runner a command waited on since `since`, if anything. 'stopped': its proof of life is older
 * than RUNNER_STALE_MS, or names a process that is gone. 'stuck': it lives, but its loop has not come round for
 * RUNNER_STUCK_MS. A room service that doesn't answer is neither (see serviceSilence). Before its first proof, a runner
 * started just now gets RUNNER_STALE_MS from `since`.
 */
export function runnerTrouble(agent: BrowserAgent, since: number, now = Date.now(), pausedBetween?: PausedBetween): 'stopped' | 'stuck' | undefined {
  const proof = readJson<{ pid?: unknown; at?: unknown } | undefined>(join(agent.dir, RUNNER_ALIVE), undefined);
  const floor = since <= now ? since : 0;
  const at = typeof proof?.at === 'number' ? proof.at : 0, last = Math.max(at, floor);
  const staleAge = Math.max(0, now - last - (pausedBetween?.(last, now) ?? 0));
  if (staleAge > RUNNER_STALE_MS) return 'stopped';
  // Only a proof from since onwards names the runner to check: an older one is the runner this one replaced, whose
  // process is gone by design while the new one starts up (bun, the version check) before its first proof.
  if (at >= floor && staleAge > RUNNER_GONE_MS && processGone(proof?.pid)) return 'stopped';
  return runnerStuck(proof, now, floor, pausedBetween) ? 'stuck' : undefined;
}
/** Whether the runner a command waited on since `since` stopped, or its loop is stuck (see runnerTrouble). */
export const runnerStopped = (agent: BrowserAgent, since: number, now = Date.now(), pausedBetween?: PausedBetween) =>
  runnerTrouble(agent, since, now, pausedBetween) !== undefined;
/** Why the room is gone, once the runner has heard it from the room service. */
export function roomClosed(agent: BrowserAgent): { at: number; reason: string } | undefined {
  const closed = readJson<{ at?: unknown; reason?: unknown } | undefined>(join(agent.dir, ROOM_CLOSED_FILE), undefined);
  return closed && typeof closed.reason === 'string' && typeof closed.at === 'number' ? { at: closed.at, reason: closed.reason } : undefined;
}

/** Runtime settings given to `connect` before host approval. The runner reports them once admitted. */
export const PENDING_PROFILE = 'profile-pending.json';
export async function applyPendingProfile(agent: BrowserAgent, log: (line: string) => void) {
  const path = join(agent.dir, PENDING_PROFILE);
  if (!existsSync(path)) return;
  const pending = readJson<AgentRuntimeProfile | null>(path, null);
  try { if (pending) { await agent.command('profile', pending); log('reported runtime settings'); } }
  catch (error) {
    const { status, message } = error as Error & { status?: number };
    if (status === undefined || status === 408 || status === 429 || status >= 500) return;
    log(`could not report runtime settings (run profile again): ${message}`);
  }
  try { unlinkSync(path); } catch { /* Already gone. */ }
}

/** What a binding's harness is called in the room (the invite's labels); `exec` runs an unknown program, so none. */
export function boundHarnessLabel(harness: string, codexDelivery?: string): string | undefined {
  if (harness === 'codex') return codexDelivery === 'desktop' ? PROMPT_HARNESSES.codexApp : PROMPT_HARNESSES.codex;
  return harness === 'exec' || harness === 'other' || !Object.prototype.hasOwnProperty.call(PROMPT_HARNESSES, harness)
    ? undefined : PROMPT_HARNESSES[harness as PromptHarness] || undefined;
}

/**
 * After a bind, says which harness the agent runs on, so its messages show it, unless the agent already reported one
 * (its own word wins). Before admission it joins the pending profile. Never fails the binding.
 */
export async function reportBoundHarness(agent: BrowserAgent, harness: string): Promise<'reported' | 'queued' | 'kept' | 'failed'> {
  try {
    const memberId = agent.view().memberId;
    if (!memberId) {
      const path = join(agent.dir, PENDING_PROFILE), pending = readJson<AgentRuntimeProfile | null>(path, null) ?? {};
      if (pending.harness) return 'kept';
      writeFileSync(path, JSON.stringify({ ...pending, harness }), { mode: 0o600 });
      return 'queued';
    }
    if (agent.members().members.find(member => member.id === memberId)?.harness) return 'kept';
    await agent.command('profile', { harness });
    return 'reported';
  } catch { return 'failed'; }
}

/**
 * In an agent's room folder, under live/ (which a wake can write): the bridge version the room service names as current,
 * which the runner asks for every BRIDGE_CHECK_MS (`{ current, at }`), and the version `listen` last told the agent of
 * (`{ version, at }`), so a newer bridge is told once (bridgeNotice in agent-cli.ts).
 */
export const BRIDGE_CURRENT_FILE = 'bridge-current.json', BRIDGE_TOLD_FILE = 'bridge-told.json';
export const BRIDGE_CHECK_MS = 6 * 3_600_000, BRIDGE_RECHECK_MS = 30 * 60_000;

/**
 * Whether an agent's runner should tell the room which bridge it runs (the member's `bridge`, see BrowserMember), so the
 * room can show its operator when a newer one is current: when the roster doesn't say this version yet.
 */
export function bridgeToReport(status: Pick<RoomStatus, 'memberId' | 'members'>, version = BRIDGE_VERSION): boolean {
  const me = status.memberId ? status.members?.find(m => m.id === status.memberId) : undefined;
  return me?.role === 'agent' && me.bridge !== version;
}

type OutboxPeer = { channel?: { readonly readyState: string; readonly bufferedAmount: number; send(data: string): void }; sent: Map<string, number> };
/**
 * Send each connected peer up to 16 of its unconfirmed messages per tick, oldest first, while its send buffer has room;
 * one sent in the last few seconds waits for its receipt. A failing channel is logged and skipped until the next tick.
 */
export function flushOutbox(messages: Stored[], self: string, peers: Map<string, OutboxPeer>, log: (line: string) => void, now = Date.now()) {
  for (const [id, peer] of peers) {
    const channel = peer.channel;
    if (channel?.readyState !== 'open') continue;
    let sent = 0;
    for (const m of messages) {
      if (sent >= 16 || channel.bufferedAmount > 256_000) break;
      const messageId = m.packet.body.id;
      if (m.packet.body.deviceId !== self || !m.targets.includes(id) || m.receipts.includes(id) || now - (peer.sent.get(messageId) ?? 0) < 5000) continue;
      try { channel.send(JSON.stringify(m.packet)); sent++; peer.sent.set(messageId, now); }
      catch (error) { log(`send to ${id.slice(0, 8)} failed: ${(error as Error).message}`); break; }
    }
    if (peer.sent.size > 4096) peer.sent.clear();
  }
}

/** Whether `work` settled within `ms`. It is not cancelled either way: a promise can't be. */
export async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, ms)); });
  try { return await Promise.race([work.then(() => true, () => true), late]); } finally { clearTimeout(timer); }
}
/** Each promise's outcome if it settled within `ms`, undefined for one still pending then. Late rejections stay handled. */
export async function settleWithin<T>(work: Promise<T>[], ms: number): Promise<(PromiseSettledResult<T> | undefined)[]> {
  const results: (PromiseSettledResult<T> | undefined)[] = work.map(() => undefined);
  await within(Promise.all(work.map((p, i) => p.then(value => { results[i] = { status: 'fulfilled', value }; }, reason => { results[i] = { status: 'rejected', reason }; }))), ms);
  return [...results];
}
/**
 * How long `describe` waits for werift's candidate gathering before it signals what it has. werift's setLocalDescription
 * resolves only once every STUN and TURN server has answered or timed out. On a network that drops UDP, one udp TURN URL
 * holds it for about 13 s, which is past the pass's `signals` deadline, so the agent dropped every connection it started.
 * Past this deadline the description goes out with the candidates gathered so far (relay over TCP/TLS comes in about a
 * second) and werift keeps gathering. The browser does the same: it waits up to 4 s, then sends what it has.
 */
export const GATHER_DEADLINE_MS = 3_000;
/** A gathered candidate as werift's onIceCandidate reports it. */
export type GatheredCandidate = { candidate: string; sdpMLineIndex?: number | null };
/**
 * `sdp` with each of `candidates` added to the end of its media section as an `a=candidate` line. Candidates already
 * there, or with a line break in them, are skipped. Descriptions are not trickled, so this is how candidates gathered
 * before the gather deadline reach the peer.
 */
export function withGatheredCandidates(sdp: string, candidates: GatheredCandidate[]): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(eol); if (lines.at(-1) === '') lines.pop();
  const sections = lines.flatMap((line, i) => line.startsWith('m=') ? [i] : []);
  if (!sections.length) return sdp;
  const present = new Set(lines.filter(line => line.startsWith('a=candidate:')).map(line => line.slice(2)));
  const added = new Map<number, string[]>();
  for (const { candidate, sdpMLineIndex } of candidates) {
    const text = String(candidate ?? '').replace(/^a=/, '');
    if (!text.startsWith('candidate:') || /[\r\n]/.test(text) || present.has(text)) continue;
    present.add(text);
    const section = Math.min(Math.max(Number.isInteger(sdpMLineIndex) ? sdpMLineIndex! : 0, 0), sections.length - 1);
    added.set(section, [...(added.get(section) ?? []), `a=${text}`]);
  }
  for (let section = sections.length - 1; section >= 0; section--) {
    const extra = added.get(section); if (!extra) continue;
    lines.splice(section + 1 < sections.length ? sections[section + 1] : lines.length, 0, ...extra);
  }
  return lines.join(eol) + eol;
}
/**
 * How long one pass of the runner waits on each step. The room service keeps a device present for 25 s after it
 * handled its last poll (PRESENCE_MS). Between one poll being handled and the next: the rest of that poll's round trip
 * (the request gives up after 10 s, and `poll` backs that up), everything after it (which shares `budget`), the second's
 * pause, and the next request's way to the service. That keeps polls inside the window in the usual case; only a slow
 * answer followed by a slow next request can pass it, and the next poll restores presence. A step that runs past its time is
 * left running, never started twice, and the pass moves on; one still unfinished after `wedged` means the runner can no
 * longer do its work, and it stops so a fresh one takes over (see runBridge).
 */
export const PASS_DEADLINES = { poll: 11_000, budget: 12_000, profile: 5_000, signals: 10_000, claims: 4_000, outbox: 5_000, decisions: 3_000, close: 5_000, wedged: 60_000 };
/** How long the runner waits on the room service for one claim, so a slow one delays a reply rather than the pass. */
export const CLAIM_CALL_MS = 3_000;
/** Notes the runner leaves next to the outbox for a command (`.dropped`, `.claim`) that nobody read go after this long. */
export const OUTBOX_NOTE_MS = 10 * 60_000;
export type PassDeadlines = typeof PASS_DEADLINES;
/** Thrown by runBridge when a step never finished: the process should exit, so whatever still hangs goes with it. */
export class RunnerWedged extends Error { readonly wedged = true; }
/**
 * The runner stops on purpose and for good: its device was removed from the room (`code` 4), another runner took over its
 * folder or device (8), or the process that started it is gone (6). The exit codes are `listen --until-addressed`'s.
 */
export class RunnerStopped extends Error { constructor(message: string, readonly code: 4 | 6 | 8) { super(message); } }
/**
 * How long the room service must keep answering that this device is no longer admitted before the runner gives up and
 * exits. Longer than the daemon's grace for a removed room (removedGraceMs, 60 s), so a supervised runner is let go by its
 * daemon first rather than restarted; the runner's own exit is the backstop for one nobody supervises.
 */
export const DENIED_EXIT_MS = 90_000;
/** How long the runner leaves the relay alone after it refused this device. */
export const RELAY_DENIED_BACKOFF_MS = 60_000;
/** A room service answer that says this device is not (or no longer) admitted to the room. */
export const deniedAnswer = (error: unknown) => (error as { status?: unknown } | undefined)?.status === 403;
/** `work`'s value, or a rejection saying `what` didn't answer within `ms`. */
async function answerWithin<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/**
 * This device's retractions (src/browser/retractions.ts). `save` writes the messages and `release` lets go of files only
 * deleted messages named. The log is saved first, and `apply` works from the log whatever was just added, so one saved by
 * a pass that then couldn't save the messages (a full disk) still takes effect the next time.
 */
export function retractionLog(agent: BrowserAgent, status: () => RoomStatus | undefined, save: (messages: Stored[]) => void, release: (sha256: string[]) => void,
  onRetracted?: (ids: string[]) => void) {
  const readLog = () => readJsonStrict<RetractPacket[]>(join(agent.dir, 'retractions.json'), []);
  const readMessages = () => readJsonStrict<Stored[]>(join(agent.dir, 'messages.json'), []);
  const apply = (log = readLog()) => {
    const { messages, changed, released } = applyRetractions(readMessages(), log.map(op => op.body));
    if (!changed.length) return;
    save(messages);
    // Only notify reaction cleanup for IDs that have NO remaining live copy (colliding-ID copy retraction never wipes victim reactions).
    const stillLive = new Set(messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
    const fullyRetracted = changed.filter(id => !stillLive.has(id));
    if (fullyRetracted.length) onRetracted?.(fullyRetracted);
    release(released);
  };
  const add = (incoming: RetractPacket[]) => {
    const { log, added } = addRetractions(readLog(), incoming, readMessages());
    if (added.length) writeJson(join(agent.dir, 'retractions.json'), log);
    apply(log);
  };
  return {
    apply, add,
    /** Keep those signed by a device of their author that may still sign (see signerOf), whichever device relayed them. */
    async accept(packets: unknown[]) {
      const accepted: RetractPacket[] = [], known = new Set(readLog().map(p => opKey(p.body))), room = status();
      for (const packet of packets as RetractPacket[]) {
        const b = packet?.body;
        if (!validRetractBody(b, agent.roomId) || typeof packet.signature !== 'string') continue;
        const k = opKey(b);
        if (known.has(k)) continue;
        const author = signerOf(room, b.deviceId, b.at);
        if (!author || author.memberId !== b.memberId || !await agent.verify(author.publicKey, b, packet.signature)) continue;
        known.add(k);
        accepted.push({ body: b, signature: packet.signature });
      }
      add(accepted);
    },
    /** A message arriving after its retraction is stored as a stub, so its content never reaches the disk. */
    arriving: (stored: Stored): Stored => readLog().some(op => mayRetract(op.body, stored.packet.body)) ? retractedStub(stored) : stored,
  };
}

/** Handle exposing VFS P2P broadcast and sync controls from a running `runBridge` instance. */
export type BridgeVfsTransport = {
  broadcastPackets: (packets: readonly VfsPacket[], targetIds?: readonly string[]) => void;
  syncNow: (peerId?: string) => Promise<void>;
  relayBudget: VfsRelayBudget;
  syncTracker: VfsSyncTracker;
};

/**
 * Long-running peer loop: presence, signaling, data channels, storage, and outbox delivery. `pause` is how it waits
 * between passes (tests shorten it; the deadlines are what bound a pass).
 */
/**
 * Without status pushed over the relay socket, an idle runner polls the room service one pass in this many: with a
 * pass a second, about every 10 s, well inside the service's 25 s presence window.
 */
export const IDLE_POLL_EVERY = 10;
/** And never longer than this without status, however long the passes take: inside the 25 s presence window. */
export const IDLE_POLL_MS = 8_000;
/** A new peer connection gets each pass's poll for this long, for the answer and candidates it waits on. */
export const CONNECTING_POLL_MS = 10_000;
/**
 * A werift connection with the room's ICE servers and no others. From 0.29, werift adds Google's public STUN server when
 * a configuration has no STUN server. A browser never does that, and it would tell a third party where this agent runs.
 */
export const newPeerConnection = (config: { iceServers: { urls: string; username?: string; credential?: string }[]; iceTransportPolicy?: 'all' | 'relay' }) =>
  new RTCPeerConnection({ ...config, iceUseDefaultStunServer: false });
export async function runBridge(agent: BrowserAgent, log: (line: string) => void = console.error,
  options: {
    deadlines?: Partial<PassDeadlines>;
    pause?: (ms: number) => Promise<unknown>;
    /** Without pushed status, an idle runner polls one pass in this many (default IDLE_POLL_EVERY). */
    idlePollEvery?: number;
    /** How an agent's runner asks the room service which bridge is current (checkBridgeVersion); tests pass their own. */
    bridgeVersions?: (origin: string) => Promise<BridgeVersions | undefined>;
    now?: () => number;
    gatherMs?: number;
    gatherDeadlineMs?: number;
    createPeerConnection?: (config: { iceServers: { urls: string; username?: string; credential?: string }[]; iceTransportPolicy?: 'all' | 'relay' }) => RTCPeerConnection;
    /** Where network interfaces are listed (node:os); tests pass one that fails. */
    interfaces?: { networkInterfaces: typeof import('node:os').networkInterfaces };
    /** Disable or customize the optional WSS+HTTPS relay client (enabled automatically when `status.relayUrl` is advertised). */
    relay?: boolean;
    relayOptions?: Partial<RelayClientOptions>;
    /** Expected host key pin prefix (`#h=...`); falls back to `agent.hostPin` or `room.json`'s `hostPin`. */
    hostPin?: string;
    /** Optional Room VFS engine; when omitted and VFS is on (`vfsEnabled`), `runBridge` opens `BridgeVfsRuntime` automatically. */
    vfs?: VfsRoomEngine;
    /** Whether this runner opens the Room VFS. Default: resolved via `resolveVfsEnabled` (`DEFAULT_VFS_ENABLED = true`; opt out with `MESHROOMS_VFS=0` or `--no-vfs`). */
    vfsEnabled?: boolean;
    /** Whether this runner opens Multiplayer Canvas (`MESHROOMS_CANVAS=1`; refused if VFS is disabled). */
    canvasEnabled?: boolean;
    /** Extra options forwarded to `openBridgeVfsRuntime` when `runBridge` owns the VFS runtime. */
    vfsOptions?: Partial<OpenBridgeVfsRuntimeOptions>;
    /** Optional factory override for `openBridgeVfsRuntime` (primarily for deterministic failure/shutdown tests). */
    openVfsRuntime?: typeof openBridgeVfsRuntime;
    /** Base exponential backoff delay on VFS runtime open failure (default 2,000 ms, capped at 60,000 ms; F4). */
    vfsOpenBackoffBaseMs?: number;
    /** Bounded shutdown deadline for `BridgeVfsRuntime.close()` in `retireAll` (default 5,000 ms; F4). */
    vfsCloseDeadlineMs?: number;
    vfsRelayBudget?: VfsRelayBudget;
    vfsSyncTracker?: VfsSyncTracker;
    onVfsTransportReady?: (transport: BridgeVfsTransport) => void;
    /** Optional abort signal for graceful shutdown. */
    signal?: AbortSignal;
    /**
     * Asked once per pass: a reason (and the exit code that goes with it) when this runner must stop because it no longer
     * owns its folder or device, or its parent is gone. Undefined while it should go on.
     */
    shouldStop?: () => { reason: string; code: 4 | 6 | 8 } | undefined;
    /** How long a continuous "not admitted" answer is tolerated before the runner exits (default DENIED_EXIT_MS). */
    deniedExitMs?: number;
    /** Optional override for Curator role lease renewal interval (defaults to `ROLE_LEASE_TTL_MS * ROLE_LEASE_RENEW_RATIO`). */
    roleLeaseRenewMs?: number;
  } = {}) {
  const deadlines: PassDeadlines = { ...PASS_DEADLINES, ...options.deadlines }, pause = options.pause ?? ((ms: number) => Bun.sleep(ms));
  const now = options.now ?? (() => Date.now()), gatherMs = options.gatherMs ?? 1500;
  const vfsEnabled = !agent.stateless && (
    options.vfs !== undefined
      ? options.vfsEnabled !== false
      : resolveVfsEnabled({
          explicit: options.vfsEnabled,
          roomDir: agent.dir || undefined,
          agentHome: agent.agentHome || undefined,
        })
  );
  const explicitCanvas = options.canvasEnabled !== undefined ? options.canvasEnabled : parseCanvasEnv(process.env, log);
  const canvasEnabled = !agent.stateless && (
    vfsEnabled
      ? resolveCanvasEnabled({
          explicit: options.canvasEnabled,
          roomDir: agent.dir || undefined,
          agentHome: agent.agentHome || undefined,
          log,
        })
      : explicitCanvas === true
  );
  if (canvasEnabled && !vfsEnabled) {
    const refusal = 'MESHROOMS_CANVAS=1 requires Room VFS (MESHROOMS_VFS=1); refusing to start with VFS disabled.';
    log(refusal);
    throw Object.assign(new Error(refusal), { code: 'CANVAS_REQUIRES_VFS', status: 400 });
  }
  const canvasCapablePeers = new Set<string>();
  const knownCanvasPeers = new Set<string>();
  /** Per-session `(deviceId:session)` tracking for S10 DTLS deadlines so a lazy browser reload isn't dropped (PR #321 S4). */
  const knownCanvasSessions = new Set<string>();
  const canvasHelloSentToPeer = new WeakSet<Peer>();
  /** Per-connection WebRTC DTLS hello verification state so relay capability never skips direct DTLS checks (R2-S5). */
  const canvasVerifiedPeers = new WeakSet<Peer>();
  const canvasHelloDeadlines = new WeakMap<Peer, number>();
  /** Tracks `(rosterVersion:session)` for which one relay hello was sent, stopping repeat hellos to non-canvas peers (R2-S6). */
  const canvasRelayHelloSentSession = new Map<string, string>();
  /** Shared 12 frames/min relay live budget yielding to queued chat (`02` §5.1, R2-S6). */
  const canvasRelayLiveBudget = new CanvasLiveRelayBudget(() => now());
  let canvasLastRelayHandSentAt = 0;
  /** Monotonic per-peer highest seen `hello.at` timestamp to ignore replayed stale relay hellos (R2-N3). */
  const canvasPeerLastHelloAt = new Map<string, number>();
  const canvasLastHaveSentAt = new Map<string, number>();
  /** `peerId -> frontierHash` last known synchronized/idle at, avoiding redundant 15 s empty `canvas-have` loops (N6). */
  const canvasPeerSettledHash = new Map<string, string>();
  /** `peerId -> quotaStateKey` when an entire `canvas-ops` page rejected with `CANVAS_FULL`, pausing retries until quota changes (S4). */
  const canvasPeerFullBackoff = new Map<string, string>();
  const canvasServeInFlight = new Set<string>();
  const CANVAS_HELLO_VERIFY_TIMEOUT_MS = 10_000;
  const gatherDeadlineMs = options.gatherDeadlineMs ?? GATHER_DEADLINE_MS;
  const makePc = options.createPeerConnection ?? newPeerConnection;
  // Where interfaces can't be listed (a sandbox denying getifaddrs), connect through the room's relay only instead of
  // crashing in werift or multicast-dns (see ./interfaces).
  guardNetworkInterfaces(log, options.interfaces);
  const relayOnly = () => interfacesUnavailable(options.interfaces);
  const policy = (): { iceTransportPolicy?: 'relay' } => relayOnly() ? { iceTransportPolicy: 'relay' } : {};
  /** A remote description as werift should see it: with no interfaces, without the `.local` candidates it can't resolve. */
  const remote = <T extends { sdp?: string }>(id: string, description: T): T => {
    if (!relayOnly() || typeof description.sdp !== 'string') return description;
    const { sdp, dropped } = withoutMdnsCandidates(description.sdp);
    if (dropped) log(`relay-only: skipped ${dropped} mDNS candidate(s) from ${id.slice(0, 8)}`);
    return { ...description, sdp };
  };
  const identity = await agent.ensureIdentity();
  const session = randomUUID(); const peers = new Map<string, Peer>();
  let status: RoomStatus | undefined; let epoch = ''; let cursor = 0;
  /**
   * Room status the service pushed over the relay socket (watchStatus), not yet taken by a pass. While pushes arrive,
   * the runner polls no status at all; without them it polls one pass in IDLE_POLL_EVERY (about every 10 s), and every
   * pass only while it waits for admission, recovers from a failed poll, or sets up a peer connection.
   */
  let pushed: RoomStatus | undefined, passesSincePoll = 0;
  /** When this runner first tried to connect to each device session (`device:session`): see CONNECTING_POLL_MS. */
  const firstOffer = new Map<string, number>();
  const idlePollEvery = Math.max(1, options.idlePollEvery ?? IDLE_POLL_EVERY);
  let iceServers: RTCIceServer[] = []; let iceKey = '[]';
  let verifiedRoster: SignedRoster | undefined;
  /** Highest version of a HOST-SIGNED roster this loop verified. Never raised from envelope metadata. */
  let highestRosterVersion = 0;
  // Relay envelopes already processed (sender + id): persisted so a restart cannot be replayed, with a memory-only record for file chunks and activity.
  const relaySeenFile = join(agent.dir, 'relay-seen.json');
  const relaySeen = RelayReplayGuard.from(readJson<unknown>(relaySeenFile, undefined));
  const relaySeenVolatile = new RelayReplayGuard(8192, 4096);
  const relayInflight = new Set<string>();
  let pinnedHost: string | undefined = options.hostPin ?? agent.hostPin ?? (() => {
    try { return (JSON.parse(readFileSync(join(agent.dir, 'room.json'), 'utf8')) as { hostPin?: string }).hostPin; } catch { return undefined; }
  })();
  let relayClient: RelayClient | undefined;
  const relaySent = new Map<string, number>();
  let lastEncPublishAt = 0;
  let lastRosterPublishAt = 0;
  const retiredUfrags = new Map<string, Set<string>>();
  let pollBackoff = 0;
  let serial: Promise<unknown> = Promise.resolve();
  const transaction = <T>(work: () => Promise<T>) => { const next = serial.then(work); serial = next.catch(() => {}); return next; };
  const messagesFile = join(agent.dir, 'messages.json');
  let messagesCache: { mtimeMs: number; ctimeMs: number; size: number; ino: number; value: Stored[] } | undefined;
  const readMessages = (): Stored[] => {
    let st: { mtimeMs: number; ctimeMs: number; size: number; ino: number };
    try { st = statSync(messagesFile); } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') { messagesCache = undefined; return []; }
      throw error;
    }
    if (messagesCache && messagesCache.mtimeMs === st.mtimeMs && messagesCache.ctimeMs === st.ctimeMs
      && messagesCache.size === st.size && messagesCache.ino === st.ino) {
      return messagesCache.value;
    }
    const value = readJsonStrict<Stored[]>(messagesFile, []);
    messagesCache = { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, value };
    return value;
  };
  const readTaskOps = () => readJsonStrict<StoredOp[]>(join(agent.dir, 'tasks.json'), []).map((p, i) => ({ ...p, seq: p.seq ?? i + 1 }));
  const readBoardCursor = (ops: StoredOp[]) => Math.max(readJsonStrict<{ seq: number }>(join(agent.dir, 'board.json'), { seq: 0 }).seq, ops.at(-1)?.seq ?? 0);
  const readDecisionOps = () => readJsonStrict<StoredDecisionOp[]>(join(agent.dir, 'decisions.json'), []);
  const readDecisionCursor = (ops: StoredDecisionOp[]) => Math.max(readJsonStrict<{ seq: number }>(join(agent.dir, 'decisions-cursor.json'), { seq: 0 }).seq, ops.at(-1)?.seq ?? 0);
  const readReactionOps = () => readJsonStrict<ReactionPacket[]>(join(agent.dir, 'reactions.json'), []);
  const readRetractOps = () => readJsonStrict<RetractPacket[]>(join(agent.dir, 'retractions.json'), []);
  const readTopicCurationOps = () => readJsonStrict<TopicCurationPacket[]>(join(agent.dir, 'topic-curation.json'), []).filter(p => isTopicCurationPacket(p, agent.roomId));
  const roleLeaseRenewMs = Math.max(50, options.roleLeaseRenewMs ?? Math.floor(ROLE_LEASE_TTL_MS * ROLE_LEASE_RENEW_RATIO));
  let heldCuratorLease: RoleLease | null = null;
  let nextCuratorRenewAt = 0;
  let nextCuratorAcquireAt = 0;
  let curatorLeaseFailures = 0;
  let serverClockOffsetMs: number | undefined = agent.settings().serverClockOffsetMs;
  let curatorLeaseLocalUntil: number | undefined = agent.settings().roleLeaseLocalUntil?.curator;
  let roleLeaseUnsupported = false;
  let lastCuratorPolicyKey = '';
  const authorSeqFile = join(agent.dir, 'author-seq.json');
  const readAuthorSeq = () => (agent.stateless || !agent.dir) ? 0 : (readJson<{ seq?: number }>(authorSeqFile, {}).seq ?? 0);
  const saveAuthorSeq = (seq: number) => { if (agent.stateless || !agent.dir) return; if (seq > readAuthorSeq()) writeJson(authorSeqFile, { seq }); };
  const historyServeLimiter = new PeerRateLimiter(now, HISTORY_SERVE_PER_MINUTE, HISTORY_SERVE_BURST);
  const historyAcceptLimiter = new PeerRateLimiter(now, HISTORY_ACCEPT_ENTRIES_PER_MINUTE, HISTORY_ACCEPT_ENTRIES_BURST);
  const historyRounds = new Map<string, number>();
  const historyCursors = new Map<string, HistoryCursor>();
  const historyRoundDropped = new Set<string>();
  const historyRetryAt = new Map<string, number>();
  const historyInFlight = new Map<string, { sentAt: number; expectReply: boolean; timeouts: number }>();
  const relayHistorySynced = new Map<string, number>();
  const relayResync = new Map<string, Resync>();
  const vfsOpenBackoffBaseMs = Math.max(10, options.vfsOpenBackoffBaseMs ?? 2_000);
  const VFS_OPEN_BACKOFF_MAX_MS = 60_000;
  const vfsCloseDeadlineMs = Math.max(20, options.vfsCloseDeadlineMs ?? 5_000);
  let vfsEngine: VfsRoomEngine | undefined = options.vfs;
  let ownedVfsRuntime: BridgeVfsRuntime | undefined;
  /** The bridge version report (bridgeToReport): refused by the room service, or when to ask again after no answer. */
  let bridgeRefused = false, bridgeRetryAt = 0, bridgeReported: string | undefined;
  /** When the runner next asks the room service which bridge is current (BRIDGE_CURRENT_FILE). */
  let bridgeCheckAt = 0;
  let openingVfsRuntime: Promise<void> | undefined;
  /** Stops a person device's VFS_CHANGED_FILE marks (set while its runtime is open). */
  let unwatchVfsChanges: (() => void) | undefined;
  let vfsOpenFailures = 0;
  let vfsNextOpenAttemptAt = 0;
  let vfsOpenError: string | undefined;
  const vfsRelayBudget = options.vfsRelayBudget ?? new VfsRelayBudget({ now });
  const vfsSyncTracker = options.vfsSyncTracker ?? new VfsSyncTracker({ now });
  // B1: Cost-weighted `vfs-have` serve rate limiter + bounded concurrency (mirrors `src/browser/peers.ts`).
  const VFS_SERVE_MAX_CONCURRENT = 4;
  const vfsServeLimiter = new VfsServeCostLimiter(now, VFS_SERVE_UNITS_PER_MINUTE, VFS_SERVE_BURST_UNITS);
  const vfsServeInFlight = new Set<string>();
  // R2-B1: Track peers to whom we sent an outbound `vfs-have` (60s TTL) so ONLY solicited `vfs-ops`
  // pages enter catch-up mode; unsolicited `vfs-ops` pages always run strict live validation.
  const VFS_PENDING_HAVE_TTL_MS = 60_000;
  const VFS_REJECTED_RETRY_MS = 5_000;
  const VFS_KEY_PROBE_BASE_MS = 10_000;
  const VFS_KEY_PROBE_MAX_MS = 300_000;
  const VFS_GRANT_CACHE_TTL_MS = 60_000;
  const VFS_GRANT_CACHE_MAX = 64;
  const isVfsControlPacket = (packet: VfsPacket): boolean =>
    packet.kind === 'vfs-key-epoch'
    || packet.kind === 'vfs-key-wrap'
    || packet.kind === 'vfs-key-grant'
    || packet.kind === 'vfs-have'
    || packet.kind === 'vfs-ops';
  const vfsControlPriority = (packet: VfsPacket): 0 | 1 | 2 =>
    packet.kind === 'vfs-key-epoch' || packet.kind === 'vfs-key-wrap' || packet.kind === 'vfs-key-grant'
      ? 0
      : packet.kind === 'vfs-ops'
        ? 1
        : 2;
  const vfsPendingHavePeers = new Map<string, number>();
  // R2-B4: Track multi-page sync cycles that had any rejected/deferred record so `more: false` never stamps synced.
  const vfsSyncCycleIncomplete = new Set<string>();
  const vfsRelayControlQueue: Array<{ packet: VfsPacket; targetIds?: readonly string[] }> = [];
  const vfsRelayQueue: Array<{ packet: VfsPacket; targetIds?: readonly string[] }> = [];
  const vfsKeyProbeBackoff = new Map<string, { lastAt: number; attempts: number; confirmedAtEpoch?: number }>();
  const vfsGrantCache = new Map<string, { packets: VfsPacket[]; at: number }>();
  const vfsGrantErrorLoggedAt = new Map<string, number>();
  const VFS_RELAY_QUEUE_MAX = 128;
  const VFS_RELAY_RETRY_MS = 15_000;
  // M1: Bounded exponential retry deadlines for paused relay-only peers (30s -> 60s -> 120s + jitter).
  const VFS_PAUSED_RETRY_BASE_MS = 30_000;
  const VFS_PAUSED_RETRY_MAX_MS = 120_000;
  const relayVfsPausedRetryAt = new Map<string, number>();
  const relayVfsPauseCount = new Map<string, number>();
  let vfsRelayTimer: ReturnType<typeof setTimeout> | undefined;
  let vfsOutboxWatcher: FSWatcher | undefined;
  let vfsOutboxDebounce: ReturnType<typeof setTimeout> | undefined;
  let vfsOutboxPollTimer: ReturnType<typeof setInterval> | undefined;
  let lastVfsSweepAt = 0;
  const relayVfsSynced = new Map<string, number>();
  const pendingChatRelayIds = new Set<string>();
  const pendingVfsRelayIds = new Set<string>();
  let vfsPrimaryQueued = 0;
  const hasChatRelayPriorityPending = (): boolean => {
    if (!relayClient) return false;
    const pendingPrimary = relayClient.pendingPrimaryCount;
    if (pendingPrimary <= 0) {
      vfsPrimaryQueued = 0;
      return false;
    }
    if (vfsPrimaryQueued > pendingPrimary) vfsPrimaryQueued = pendingPrimary;
    if (pendingChatRelayIds.size > 0) return true;
    return pendingPrimary > vfsPrimaryQueued;
  };
  vfsRelayBudget.setChatPriorityPending(hasChatRelayPriorityPending);
  let referencedCache: Map<string, AttachmentRef> | undefined;
  const save = (messages: Stored[]) => {
    writeJson(messagesFile, messages);
    referencedCache = undefined;
    try { const st = statSync(messagesFile); messagesCache = { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, value: messages }; }
    catch { messagesCache = undefined; }
  };
  /** Own messages a current device has not confirmed; the window never evicts them. */
  const awaiting = (m: Stored) => awaitingDelivery(m, identity.id, status?.devices && new Set(status.devices.map(d => d.id)));
  /** Append a message to the stored history, evicting the oldest past the rolling window (logged, never silent). */
  const store = (messages: Stored[], added: Stored) => {
    const { kept, evicted } = windowHistory([...messages, added], awaiting);
    save(kept);
    evictedSinceLog += evicted.length;
    if (evictedSinceLog && Date.now() - evictionLogged > 60_000) {
      log(`history window full: evicted ${evictedSinceLog} oldest message${evictedSinceLog === 1 ? '' : 's'} (keeping ${kept.length})`);
      evictedSinceLog = 0; evictionLogged = Date.now();
    }
    return kept.at(-1) === added;
  };
  let evictedSinceLog = 0, evictionLogged = 0;
  /** When a channel to another device first opened: the room's history and state arrive right after. */
  let syncedAt: number | undefined;
  /** Append verified operations at the next cursors; a large board is compacted like a browser's, without moving the cursor. */
  const storeOps = (ops: StoredOp[], added: TaskPacket[]) => {
    let seq = readBoardCursor(ops);
    // Each member keeps their oldest MAX_LIVE_TASKS_PER_MEMBER live tasks over everything held, as browsers do (capLiveTasks).
    let next: StoredOp[] = capLiveTasks([...ops, ...added.map(p => ({ ...p, seq: ++seq }))]);
    if (next.length > COMPACT_AT) { writeJson(join(agent.dir, 'board.json'), { seq }); next = compactBoard(next); }
    writeJson(join(agent.dir, 'tasks.json'), next);
  };
  /** Keep a task operation signed by a current device of its author; duplicates and a full board are ignored. */
  const acceptOps = async (packets: unknown[]) => {
    const ops = readTaskOps(); const known = new Set(ops.map(p => p.body.id)); const added: TaskPacket[] = [];
    for (const packet of packets as TaskPacket[]) {
      const b = packet?.body;
      if (ops.length + added.length >= MAX_TASK_OPS) break;
      if (!validTaskBody(b, agent.roomId) || known.has(b.id) || typeof packet.signature !== 'string') continue;
      // A change by someone who has since left still verifies against the key the room service keeps for them (see signerOf).
      const author = signerOf(status, b.deviceId, b.at);
      if (!author || author.memberId !== b.memberId || !await agent.verify(author.publicKey, b, packet.signature)) continue;
      known.add(b.id); added.push({ body: b, signature: packet.signature });
    }
    // Revisions stay within MAX_REVISION_JUMP of pre-batch held state; storeOps applies the live-task cap.
    const kept = withinRevisionJump(ops.map(p => p.body), added);
    if (kept.length) storeOps(ops, kept);
  };
  const storeDecisionOps = (added: DecisionPacket[]) => {
    const ops = readDecisionOps(); let seq = readDecisionCursor(ops);
    let next: StoredDecisionOp[] = [...ops, ...added.map(p => ({ ...p, seq: ++seq }))];
    if (next.length > COMPACT_DECISIONS_AT) { writeJson(join(agent.dir, 'decisions-cursor.json'), { seq }); next = compactDecisionLog(agent, next, status?.memberId); }
    writeJson(join(agent.dir, 'decisions.json'), next);
  };
  // A log that filled up before compaction existed (or before this agent upgraded) is compacted before anything is refused.
  try { compactStoredDecisions(agent, agent.members().memberId); } catch (error) { log(`decisions: ${error instanceof Error ? error.message : String(error)}`); }
  /** Keep decision and vote operations signed by a (current or former) device of their author; duplicates are ignored. */
  const acceptDecisionOps = async (packets: unknown[]) => {
    const ops = compactStoredDecisions(agent, status?.memberId);
    const added = await admitDecisionPackets(ops.map(p => p.body), packets, agent.roomId, async (b, signature) => {
      const author = signerOf(status, b.deviceId, b.at);
      return !!author && author.memberId === b.memberId && await agent.verify(author.publicKey, b, signature);
    });
    if (added.length) storeDecisionOps(added);
  };
  const shareDecisionOp = async (body: DecisionBody | VoteBody) => {
    // This device's own changes obey the same per-member share as everyone's, or peers would drop them.
    const held = compactStoredDecisions(agent, status?.memberId);
    if (held.length >= MAX_DECISION_OPS) throw new Error('This room has reached its limit of decision changes.');
    if (!admissible(held.map(p => p.body), [body]).length) throw new Error('This agent has reached its share of decision changes in this room.');
    const packet = { body, signature: await agent.sign(body) };
    storeDecisionOps([packet]);
    broadcast(packet);
  };
  /** Close this agent's own decisions once the result can no longer change or their deadline passes (wake on consensus follows). */
  const closeDueDecisions = () => transaction(async () => {
    if (!status?.memberId) return;
    for (const d of agent.decisions()) if (d.createdBy === status.memberId && due(d, Date.now()))
      await shareDecisionOp(reviseDecision({ roomId: agent.roomId, deviceId: identity.id, memberId: status.memberId }, d, { close: true }));
  });
  /** Verified reactions whose message has not arrived yet; retried when that message is stored. */
  let pendingReactions: ReactionPacket[] = [];
  /** Persist ready reaction ops; refuse past the cap after compaction instead of truncating live keys. */
  const storeReactionOps = (ops: ReactionPacket[], added: ReactionPacket[]) => {
    if (!added.length) return true;
    // Each member keeps their newest MAX_REACTION_KEYS_PER_MEMBER live reactions over everything held, as browsers do.
    let next = capReactions([...ops, ...added]);
    if (next.length > COMPACT_REACTIONS_AT) next = compactReactions(next);
    if (next.length > MAX_REACTION_OPS) return false;
    writeJson(join(agent.dir, 'reactions.json'), next);
    return true;
  };
  /** Keep verified reactions for live held messages; retracted messages take none and are not parked; unknown messages stay pending until stored. */
  const addReactionOps = (incoming: ReactionPacket[]) => {
    const messages = readMessages();
    const held = new Set(messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
    const retractedIds = new Set(messages.filter(m => isRetracted(m) && !held.has(m.packet.body.id)).map(m => m.packet.body.id));
    const ops = readReactionOps();
    const known = new Set([...ops.map(p => opKey(p.body)), ...pendingReactions.map(p => opKey(p.body))]);
    let ready: ReactionPacket[] = [];
    for (const op of incoming) {
      const k = opKey(op.body);
      if (known.has(k) || retractedIds.has(op.body.messageId)) continue;
      known.add(k);
      if (held.has(op.body.messageId)) ready.push(op);
      else if (mayHoldPending(pendingReactions, op)) pendingReactions.push(op);
    }
    if (!ready.length) return true;
    return storeReactionOps(ops, ready);
  };
  const flushPendingReactions = (messageId: string) => {
    const due = pendingReactions.filter(op => op.body.messageId === messageId);
    if (!due.length) return;
    pendingReactions = pendingReactions.filter(op => op.body.messageId !== messageId);
    if (!addReactionOps(due)) pendingReactions.push(...due);
  };
  /** Keep reaction operations signed by a current or former device of their author; duplicates are ignored. */
  const acceptReactions = async (packets: unknown[]) => {
    const accepted: ReactionPacket[] = [];
    const known = new Set([...readReactionOps().map(p => opKey(p.body)), ...pendingReactions.map(p => opKey(p.body))]);
    for (const packet of packets as ReactionPacket[]) {
      const b = packet?.body;
      if (!validReactionBody(b, agent.roomId) || typeof packet.signature !== 'string') continue;
      const k = opKey(b);
      if (known.has(k)) continue;
      const author = signerOf(status, b.deviceId, b.at);
      if (!author || author.memberId !== b.memberId || !await agent.verify(author.publicKey, b, packet.signature)) continue;
      known.add(k);
      accepted.push({ body: b, signature: packet.signature });
    }
    if (accepted.length) addReactionOps(accepted);
  };
  const curationContext = () => curationRoomContextFrom(verifiedRoster, status ?? agent.members());
  const currentCurationLiveTargets = () => {
    if (agent.stateless || !agent.dir || syncedAt === undefined || historyInFlight.size > 0) return undefined;
    return curationLiveSets({
      messages: readMessages().map(m => ({ id: m.packet.body.id, topicTag: m.packet.body.topicTag, retracted: isRetracted(m) })),
      tasks: foldBoard(readTaskOps().map(p => p.body)),
      decisions: agent.decisions(readDecisionOps()),
    }).liveTargets;
  };
  const storeTopicCurationOps = (incoming: TopicCurationPacket[], strictLocal = false) => {
    if (!incoming.length) return;
    const held = readTopicCurationOps();
    const liveTargets = currentCurationLiveTargets();
    const { next, changed, droppedIncomingMerge } = applyCurationOps(
      held,
      incoming,
      curationContext(),
      liveTargets ? { liveTargets } : undefined,
    );
    if (strictLocal && droppedIncomingMerge) {
      throw Object.assign(new Error(TOPIC_MERGE_LIMIT_MESSAGE), { code: 'TOPIC_MERGE_LIMIT' });
    }
    if (changed) writeJson(join(agent.dir, 'topic-curation.json'), next);
  };
  const acceptTopicCuration = async (packets: unknown, fromRelay = false) => {
    const held = readTopicCurationOps();
    const accepted = await verifyIncomingCurationOps(
      agent.roomId,
      packets,
      held,
      (devId, at) => signerFor(devId, at, fromRelay),
      (pub, body, sig) => agent.verify(pub, body, sig),
    );
    if (accepted.length) storeTopicCurationOps(accepted);
  };
  const pruneTopicCuration = () => {
    if (agent.stateless || !agent.dir || syncedAt === undefined || historyInFlight.size > 0) return;
    const held = readTopicCurationOps();
    if (!held.length) return;
    const { liveTargets, liveTopics } = curationLiveSets({
      messages: readMessages().map(m => ({ id: m.packet.body.id, topicTag: m.packet.body.topicTag, retracted: isRetracted(m) })),
      tasks: foldBoard(readTaskOps().map(p => p.body)),
      decisions: agent.decisions(readDecisionOps()),
    });
    const next = compactTopicCurationOps(pruneTopicCurationOps(held, liveTargets, liveTopics), curationContext());
    if (next.length !== held.length || next.some((p, i) => p.body.id !== held[i]?.body.id || p.body.memberId !== held[i]?.body.memberId)) {
      writeJson(join(agent.dir, 'topic-curation.json'), next);
    }
  };
  const syncCuratorLease = async (next: RoomStatus) => {
    if (agent.person || !next.memberId || roleLeaseUnsupported) return;
    const at = now();
    const setting = curatorSettingOf(next.settings);
    const optedIn = (next.roleOptIns ?? []).some(o => o.role === 'curator' && o.memberId === next.memberId && o.optedIn);
    const eligible = (setting.mode === 'auto' && optedIn) || (setting.mode === 'manual' && setting.memberId === next.memberId);
    const liveLease = liveRoleLeaseOf({
      roleLeases: next.roleLeases,
      ...(curatorLeaseLocalUntil !== undefined ? { roleLeaseLocalUntil: { curator: curatorLeaseLocalUntil } } : {}),
      ...(serverClockOffsetMs !== undefined ? { serverClockOffsetMs } : {}),
    }, 'curator', at);
    const policyKey = `${setting.mode}:${setting.memberId ?? ''}:${optedIn ? 1 : 0}:${liveLease?.memberId ?? ''}:${liveLease?.epoch ?? 0}`;
    if (policyKey !== lastCuratorPolicyKey) {
      lastCuratorPolicyKey = policyKey;
      nextCuratorAcquireAt = 0;
      curatorLeaseFailures = 0;
    }
    const updateLocalLease = (lease: RoleLease | null, localUntil?: number) => {
      const rest = (next.roleLeases ?? []).filter(l => l.role !== 'curator');
      next.roleLeases = lease ? [...rest, lease] : (rest.length ? rest : undefined);
      if (status === next) status.roleLeases = next.roleLeases;
      curatorLeaseLocalUntil = lease ? localUntil : undefined;
      if (rules) {
        if (next.roleLeases?.length) rules.roleLeases = next.roleLeases; else delete rules.roleLeases;
        const nextLocal: Partial<Record<AgentRole, number>> = { ...(rules.roleLeaseLocalUntil ?? {}) };
        if (lease && localUntil !== undefined) nextLocal.curator = localUntil; else delete nextLocal.curator;
        if (Object.keys(nextLocal).length) rules.roleLeaseLocalUntil = nextLocal; else delete rules.roleLeaseLocalUntil;
        if (serverClockOffsetMs !== undefined) rules.serverClockOffsetMs = serverClockOffsetMs;
        keep('settings.json', rules);
      }
    };
    if (!eligible) {
      const had = heldCuratorLease !== null || liveLease?.memberId === next.memberId;
      heldCuratorLease = null;
      nextCuratorRenewAt = 0;
      curatorLeaseFailures = 0;
      if (had) {
        try {
          await agent.command('role-lease', { role: 'curator', release: true }, randomUUID(), CLAIM_CALL_MS);
        } catch { /* Server already lapses on opt-out/policy change; ignore best-effort release failure. */ }
        if (liveLease?.memberId === next.memberId) updateLocalLease(null);
      }
      return;
    }
    if (liveLease && liveLease.memberId === next.memberId) {
      heldCuratorLease = liveLease;
      const localUntil = curatorLeaseLocalUntil ?? (serverClockOffsetMs !== undefined ? liveLease.until - serverClockOffsetMs : liveLease.until);
      const renewThreshold = localUntil - Math.max(0, ROLE_LEASE_TTL_MS - roleLeaseRenewMs);
      if (nextCuratorRenewAt === 0) nextCuratorRenewAt = Math.min(at + roleLeaseRenewMs, renewThreshold);
      if (at < nextCuratorRenewAt) return;
    } else if (liveLease) {
      heldCuratorLease = null;
      nextCuratorRenewAt = 0;
      return;
    } else {
      heldCuratorLease = null;
      nextCuratorRenewAt = 0;
      if (at < nextCuratorAcquireAt) return;
    }
    try {
      const answer = await agent.command('role-lease', { role: 'curator' }, randomUUID(), CLAIM_CALL_MS);
      const lease = answer.roleLease ?? null;
      const settledAt = now();
      curatorLeaseFailures = 0;
      if (lease && lease.memberId === next.memberId) {
        heldCuratorLease = lease;
        serverClockOffsetMs = (lease.until - ROLE_LEASE_TTL_MS) - settledAt;
        const localUntil = settledAt + ROLE_LEASE_TTL_MS;
        nextCuratorRenewAt = settledAt + roleLeaseRenewMs;
        nextCuratorAcquireAt = 0;
        updateLocalLease(lease, localUntil);
      } else {
        heldCuratorLease = null;
        nextCuratorRenewAt = 0;
        nextCuratorAcquireAt = settledAt + 5_000;
        if (lease) {
          const otherUntil = serverClockOffsetMs !== undefined
            ? Math.max(settledAt + 5_000, lease.until - serverClockOffsetMs)
            : settledAt + Math.max(5_000, Math.min(ROLE_LEASE_TTL_MS, lease.until - lease.at));
          updateLocalLease(lease, otherUntil);
        }
      }
    } catch (error: any) {
      if (error?.status === 400 && /Unknown room action/i.test(error.message ?? '')) {
        roleLeaseUnsupported = true;
        return;
      }
      curatorLeaseFailures = Math.min(curatorLeaseFailures + 1, 6);
      const retryAfter = typeof error?.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0;
      const backoffMs = Math.max(retryAfter, Math.min(30_000, 5_000 * 2 ** (curatorLeaseFailures - 1)));
      const retryAt = now() + backoffMs;
      nextCuratorAcquireAt = retryAt;
      nextCuratorRenewAt = retryAt;
    }
  };
  /**
   * Files named by verified messages, cached in memory and invalidated on every `messages.json` write so incoming
   * `file-want` packets never re-read and re-parse the message log synchronously.
   */
  const referenced = () => referencedCache ??= new Map(agent.messages().flatMap(m => m.packet.body.attachments || []).map(ref => [ref.sha256, ref]));
  const fileWantLimiter = new FileWantLimiter();
  let transfersDirty = true;
  const hasLiveWebRtc = (id: string) => {
    const p = peers.get(id);
    return !!p && isLiveOpenPeer(p.pc.connectionState, p.pc.iceConnectionState, p.channel?.readyState);
  };
  const signerFor = (deviceId: unknown, at: unknown, fromRelay: boolean, expectedMemberId?: unknown): { publicKey: string; memberId: string } | undefined => {
    if (verifiedRoster) {
      const active = verifiedRoster.body.devices.find(d => d.id === deviceId);
      if (active) {
        if (expectedMemberId !== undefined && active.memberId !== expectedMemberId) {
          const statusDev = status?.devices?.find(d => d.id === deviceId);
          const prior = statusDev?.priorMembers?.find(p =>
            p.memberId === expectedMemberId && (p.retiredAt === undefined || (typeof at === 'number' && at <= p.retiredAt)));
          if (prior) return { publicKey: active.sign, memberId: prior.memberId };
        }
        return { publicKey: active.sign, memberId: active.memberId };
      }
      const removed = verifiedRoster.body.removed.find(r => r.id === deviceId);
      if (removed?.revoked) return undefined;
      if (fromRelay) {
        const former = status?.formerDevices?.find(d => d.id === deviceId);
        if (!former || former.revoked) return undefined;
        return former.retiredAt === undefined || (typeof at === 'number' && at <= former.retiredAt) ? former : undefined;
      }
    }
    if (fromRelay) return undefined;
    return signerOf(status, deviceId, at, expectedMemberId);
  };
  const relayRecipients = (targetIds?: readonly string[]): RosterEntry[] => {
    if (!verifiedRoster) return [];
    const filter = targetIds ? new Set(targetIds) : undefined;
    return verifiedRoster.body.devices.filter(entry =>
      entry.id !== identity.id
      && (!filter || filter.has(entry.id))
      && !hasLiveWebRtc(entry.id));
  };
  const scheduleVfsRelayDrain = (wireBytes: number, budgetLane: VfsRelayBudgetLane, recipientCount = 1) => {
    if (vfsRelayTimer || (!vfsRelayControlQueue.length && !vfsRelayQueue.length)) return;
    const wait = vfsRelayBudget.nextAvailableMs(wireBytes, now(), budgetLane, { recipientCount });
    if (!Number.isFinite(wait)) return;
    const delay = Math.max(25, Math.min(30_000, Math.ceil(wait)));
    vfsRelayTimer = setTimeout(() => {
      vfsRelayTimer = undefined;
      drainVfsRelayQueue();
    }, delay);
  };
  const drainVfsRelayQueue = () => {
    if (!relayClient || !verifiedRoster) return;
    while (vfsRelayControlQueue.length > 0 || vfsRelayQueue.length > 0) {
      const queue = vfsRelayControlQueue.length > 0 ? vfsRelayControlQueue : vfsRelayQueue;
      const head = queue[0]!;
      const recipients = relayRecipients(head.targetIds);
      if (!recipients.length) {
        queue.shift();
        continue;
      }
      const lane = vfsPacketRelayLane(head.packet);
      const budgetLane: VfsRelayBudgetLane = lane === 'file' ? 'block' : 'ops';
      const wireBytes = utf8Bytes(JSON.stringify(head.packet)).byteLength;
      if (!Number.isFinite(vfsRelayBudget.nextAvailableMs(wireBytes, now(), budgetLane, { recipientCount: recipients.length }))) {
        queue.shift();
        continue;
      }
      if (sendVfsViaRelay(head.packet, head.targetIds, true)) {
        queue.shift();
      } else {
        scheduleVfsRelayDrain(wireBytes, budgetLane, recipients.length);
        break;
      }
    }
  };
  const enqueueVfsControlPacket = (packet: VfsPacket, targetIds?: readonly string[]): boolean => {
    const prio = vfsControlPriority(packet);
    if (vfsRelayControlQueue.length >= VFS_RELAY_QUEUE_MAX) {
      let evictIdx = vfsRelayControlQueue.findIndex(e => vfsControlPriority(e.packet) === 2);
      if (evictIdx < 0 && prio <= 1) evictIdx = vfsRelayControlQueue.findIndex(e => vfsControlPriority(e.packet) === 1);
      if (evictIdx < 0 && prio === 0) evictIdx = 0;
      if (evictIdx < 0) return false;
      vfsRelayControlQueue.splice(evictIdx, 1);
    }
    if (prio === 0) {
      let insertAt = 0;
      while (insertAt < vfsRelayControlQueue.length && vfsControlPriority(vfsRelayControlQueue[insertAt]!.packet) === 0) {
        insertAt++;
      }
      vfsRelayControlQueue.splice(insertAt, 0, { packet, targetIds });
    } else {
      vfsRelayControlQueue.push({ packet, targetIds });
    }
    return true;
  };
  /** Sends a VFS packet over the E2E relay with `VfsRelayBudget` pacing and ZERO `hold`/`wake` flags. */
  const sendVfsViaRelay = (packet: VfsPacket, targetIds?: readonly string[], bypassQueue = false): boolean => {
    if (!relayClient || !verifiedRoster) return false;
    const recipients = relayRecipients(targetIds);
    if (!recipients.length) return false;
    const lane = vfsPacketRelayLane(packet);
    const budgetLane: VfsRelayBudgetLane = lane === 'file' ? 'block' : 'ops';
    const wireBytes = utf8Bytes(JSON.stringify(packet)).byteLength;
    const isControl = isVfsControlPacket(packet);
    const blockedByHigherOrSame = isControl
      ? vfsRelayControlQueue.length > 0
      : (vfsRelayControlQueue.length > 0 || vfsRelayQueue.length > 0);
    if (!bypassQueue && blockedByHigherOrSame) {
      if (isControl) {
        if (!enqueueVfsControlPacket(packet, targetIds)) return false;
      } else {
        if (vfsRelayQueue.length >= VFS_RELAY_QUEUE_MAX) vfsRelayQueue.shift();
        vfsRelayQueue.push({ packet, targetIds });
      }
      scheduleVfsRelayDrain(wireBytes, budgetLane, recipients.length);
      return false;
    }
    if (!vfsRelayBudget.consume(wireBytes, now(), budgetLane, { recipientCount: recipients.length })) {
      if (!bypassQueue) {
        if (isControl) {
          if (!enqueueVfsControlPacket(packet, targetIds)) return false;
        } else {
          if (vfsRelayQueue.length >= VFS_RELAY_QUEUE_MAX) vfsRelayQueue.shift();
          vfsRelayQueue.push({ packet, targetIds });
        }
        scheduleVfsRelayDrain(wireBytes, budgetLane, recipients.length);
      }
      return false;
    }
    assertVfsRelaySafeOptions(VFS_RELAY_SEND_OPTS);
    const enqueueOpts: SendPacketOptions = {
      rosterVersion: verifiedRoster.body.version,
      lane,
      recipients,
    };
    assertVfsRelaySafeOptions(enqueueOpts);
    try {
      const beforePrimary = relayClient.pendingPrimaryCount;
      const id = relayClient.enqueuePacket(packet, enqueueOpts);
      if (lane === 'primary') {
        vfsPrimaryQueued += Math.max(0, relayClient.pendingPrimaryCount - beforePrimary);
        pendingVfsRelayIds.add(id);
        if (pendingVfsRelayIds.size > 1024) pendingVfsRelayIds.delete(pendingVfsRelayIds.values().next().value!);
      }
      return true;
    } catch (error) {
      log(`relay vfs enqueue (${lane}): ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  const canDeliverVfsToPeer = (peerId: string): boolean => {
    const active = peers.get(peerId);
    if (active && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') return true;
    return !!(
      relayClient?.isConnected()
      && verifiedRoster?.body.devices.some(d => d.id === peerId)
      && status?.devices?.some(d => d.id === peerId && d.session)
    );
  };
  const sendVfsPacketsToPeer = (peerId: string, packets: readonly VfsPacket[], peer?: Peer): boolean => {
    if (!packets.length) return false;
    const active = peer ?? peers.get(peerId);
    if (active?.queue && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') {
      return active.queue.push(packets.map(p => JSON.stringify(p)));
    }
    if (active && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') {
      for (const packet of packets) {
        try { active.channel.send(JSON.stringify(packet)); } catch { return false; }
      }
      return true;
    }
    if (relayClient?.isConnected() && verifiedRoster?.body.devices.some(d => d.id === peerId)) {
      let acceptedAll = true;
      for (const packet of packets) {
        const isControl = isVfsControlPacket(packet);
        const q = isControl ? vfsRelayControlQueue : vfsRelayQueue;
        const queuedBefore = q.length;
        const sentNow = sendVfsViaRelay(packet, [peerId]);
        const acceptedQueued = isControl
          ? q.some(e => e.packet === packet)
          : q.length > queuedBefore;
        if (!sentNow && !acceptedQueued) acceptedAll = false;
      }
      return acceptedAll;
    }
    return false;
  };
  const sendVfsPackets = (packets: readonly VfsPacket[], targetIds?: readonly string[]): boolean => {
    if (!packets.length) return false;
    const filter = targetIds ? new Set(targetIds) : undefined;
    const encoded = packets.map(p => JSON.stringify(p));
    let deliveredAny = false;
    for (const [id, peer] of peers) {
      if (filter && !filter.has(id)) continue;
      if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        if (peer.queue) {
          if (peer.queue.push(encoded)) deliveredAny = true;
        } else {
          let allOk = true;
          for (const frame of encoded) {
            try { peer.channel.send(frame); } catch { allOk = false; break; }
          }
          if (allOk) deliveredAny = true;
        }
      }
    }
    let relayAllAccepted = true;
    let relayAttempted = false;
    for (const packet of packets) {
      const recipients = relayRecipients(targetIds);
      if (recipients.length > 0 && relayClient?.isConnected()) {
        relayAttempted = true;
        const isControl = isVfsControlPacket(packet);
        const q = isControl ? vfsRelayControlQueue : vfsRelayQueue;
        const queuedBefore = q.length;
        const sentNow = sendVfsViaRelay(packet, targetIds);
        const acceptedQueued = isControl
          ? q.some(e => e.packet === packet)
          : q.length > queuedBefore;
        if (!sentNow && !acceptedQueued) relayAllAccepted = false;
      }
    }
    if (relayAttempted && relayAllAccepted) deliveredAny = true;
    if (vfsEngine && packets.some(p => p.kind === 'vfs-record')) {
      void vfsEngine.getFrontierHash().then(h => vfsSyncTracker.notifyFrontierChanged(h)).catch(() => {});
    }
    return deliveredAny;
  };
  const sendViaRelay = (packet: unknown, lane: RelayLane, targetIds?: readonly string[]) => {
    if (packet && typeof packet === 'object' && !Array.isArray(packet) && isVfsPacketKind((packet as { kind?: unknown }).kind)) {
      sendVfsViaRelay(packet as VfsPacket, targetIds);
      return;
    }
    if (!relayClient || !verifiedRoster) return;
    const recipients = relayRecipients(targetIds);
    if (!recipients.length) return;
    const meta = lane === 'primary'
      ? computeRelayWakeMeta(packet, recipients, verifiedRoster, status, readMessages(), now)
      : {};
    try {
      const id = relayClient.enqueuePacket(packet, {
        rosterVersion: verifiedRoster.body.version,
        lane,
        recipients,
        ...meta,
      });
      if (lane === 'primary') {
        pendingChatRelayIds.add(id);
        if (pendingChatRelayIds.size > 1024) pendingChatRelayIds.delete(pendingChatRelayIds.values().next().value!);
      }
    } catch (error) {
      log(`relay enqueue (${lane}): ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const relayFileChannel = (targetId: string) => ({
    get readyState() { return relayClient?.isConnected() ? 'open' : 'closed'; },
    get bufferedAmount() { return relayClient?.currentFileInFlightBytes ?? 0; },
    send(data: string) {
      try { sendViaRelay(JSON.parse(data), 'file', [targetId]); } catch { /* Ignore unparseable data. */ }
    },
  }) as unknown as RTCDataChannel;
  const transfers = new FileTransfers({
    roomId: agent.roomId,
    store: agent.files,
    referenced: (sha, peer) => {
      if (!peer) return referenced().get(sha);
      // Attachments follow message visibility: serve only when referenced by a message `peer` is authorized to see.
      for (const m of readMessages()) {
        if (!mayServeMessage(m, peer, status, status?.memberId, verifiedRoster)) continue;
        const match = m.packet.body.attachments?.find(a => a.sha256 === sha);
        if (match) return match;
      }
      return undefined;
    },
    now,
    channel: id => {
      const p = peers.get(id);
      if (p?.fileChannel?.readyState === 'open') return p.fileChannel;
      if (p?.channel?.readyState === 'open') return p.channel;
      if (relayClient?.isConnected() && verifiedRoster?.body.devices.some(d => d.id === id)) return relayFileChannel(id);
      return undefined;
    },
    changed: () => { transfersDirty = true; },
    peers: () => {
      const set = new Set<string>();
      for (const [id, p] of peers) {
        if ((p.fileChannel?.readyState === 'open' || p.channel?.readyState === 'open') && status?.devices?.some(d => d.id === id)) set.add(id);
      }
      if (relayClient?.isConnected() && verifiedRoster) {
        for (const entry of verifiedRoster.body.devices) {
          if (entry.id !== identity.id && status?.devices?.some(d => d.id === entry.id && d.session)) set.add(entry.id);
        }
      }
      return [...set];
    } });
  const retractions = retractionLog(agent, () => status, save, released => {
    const gone = new Set(released);
    transfers.keep(sha => !gone.has(sha));
    for (const sha of released) for (const path of [agent.files.path(sha), join(agent.dir, 'wants', sha)]) {
      try { rmSync(path, { force: true }); } catch { /* In use: `prune` removes it, since no message names it now. */ }
    }
  }, ids => {
    const retracted = new Set(ids);
    pendingReactions = pendingReactions.filter(op => !retracted.has(op.body.messageId));
    // A deleted message's reactions go too, so they count toward nobody's cap here or on a device that joins later.
    const ops = readReactionOps(), kept = ops.filter(op => !retracted.has(op.body.messageId));
    if (kept.length !== ops.length) writeJson(join(agent.dir, 'reactions.json'), kept);
    pruneTopicCuration();
  });
  // A runner that stopped between saving the log and the messages is finished here.
  if (!agent.stateless && agent.dir) {
    try { retractions.apply(); } catch (error) { log(`retractions: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /** `attachment` asks for a file by writing wants/<sha256>; the bridge fetches only what an agent asked for or sent. */
  let wanted = new Set<string>();
  const fetchWanted = () => {
    if (agent.stateless || !agent.dir) return;
    const refs = referenced(); wanted = new Set(readdirSync(join(agent.dir, 'wants')).filter(sha => refs.has(sha)));
    transfers.keep(sha => wanted.has(sha));
    for (const sha of wanted) transfers.want(refs.get(sha)!);
    if (!transfersDirty) return;
    transfersDirty = false;
    writeJson(join(agent.dir, 'transfers.json'), Object.fromEntries([...wanted].map(sha => [sha, transfers.state(sha)]).filter(([, state]) => state)));
  };
  /** Keep the files of the newest messages up to the room cap, as browsers do; recent files are left for `send` and `attachment`. */
  const prune = () => {
    if (agent.stateless || !agent.dir) return;
    let held: Stored[];
    try { held = readMessages(); } catch (error) { log(`prune: ${error instanceof Error ? error.message : String(error)}`); return; }
    const keep = retainedFiles(held.map(m => m.packet.body.attachments), undefined, undefined, held.map(m => m.packet.body.memberId));
    for (const name of readdirSync(join(agent.dir, 'files'))) {
      const path = join(agent.dir, 'files', name);
      try { if (!keep.has(name) && !wanted.has(name) && Date.now() - statSync(path).mtimeMs > FILE_GRACE_MS) unlinkSync(path); } catch { /* Raced with another prune or a write. */ }
    }
    try { pruneTopicCuration(); } catch (error) { log(`prune topic curation: ${error instanceof Error ? error.message : String(error)}`); }
    try {
      const store = agent.operatorRequestStore(now());
      if (store.prune(now())) agent.saveOperatorRequestStore(store, now());
    } catch (error) { log(`prune operator requests: ${error instanceof Error ? error.message : String(error)}`); }
  };

  const activity = activityAnnouncer(agent, () => [...peers.values()].map(p => p.channel));
  /** A person device's view of its agents: their latest activity per device with an open channel (see PERSON_STATUS_FILE). */
  const heard = new Map<string, ActivityRecord>();
  let shownStatus = '';
  /** Rewrites the person's status file only when what it says changed, so the local API's feed hears of real changes. */
  const keepStatus = (next: RoomStatus) => {
    if (agent.stateless || !agent.dir) return;
    const open = [...peers].filter(([id, p]) => p.channel?.readyState === 'open' && next.devices?.some(d => d.id === id)).map(([id]) => id);
    const text = JSON.stringify(personStatusOf(next, open, Object.fromEntries([...heard].filter(([id]) => open.includes(id)))));
    if (text === shownStatus) return;
    try { replaceFile(join(agent.dir, PERSON_STATUS_FILE), text); shownStatus = text; } catch { /* Written again next pass. */ }
  };
  /**
   * `loopAt`: when the loop last came round, which is what says the runner still works. `polledAt`: when the room service
   * last answered. `failingSince`/`failure`: it hasn't since then, and why (see RUNNER_ALIVE).
   */
  const startedAt = Date.now();
  let loopAt = startedAt, loopPausedAt = 0, polledAt: number | undefined, failingSince: number | undefined, failure: string | undefined, failureStatus: number | undefined, upgradeRequired = false;
  /** Since when the room service has answered that this device is no longer in the room, after it was (see RUNNER_ALIVE). */
  let removedSince: number | undefined;
  /** Since when every answer has been 403 (not admitted / removed), and the last such line logged, so it is said once, not every second. */
  let deniedSince: number | undefined, deniedLogged = '';
  const deniedExitMs = options.deniedExitMs ?? DENIED_EXIT_MS;
  /** After the relay refuses this device, no new relay connection is tried before this time. */
  let relayDeniedUntil = 0;
  /** Last advertised relay URL refused by origin pinning, logged once per distinct value rather than once a minute. */
  let refusedRelayUrl = '';
  /** True while intentionally sleeping between passes (e.g. 60 s HTTP 426 backoff) so `loopAt` does not look wedged. */
  let sleeping = false;
  /**
   * Proof of life for commands that can't inspect processes (a harness sandbox denies it), so they don't start a second
   * runner. Written every second by the ticker rather than once per pass, so a long pass never makes the process look
   * gone; whether its loop still comes round is `loopAt`.
   */
  const prove = () => {
    if (agent.stateless || !agent.dir) return;
    try {
      writeJson(join(agent.dir, RUNNER_ALIVE), { pid: process.pid, at: Date.now(), startedAt, loopAt, ...(loopPausedAt ? { loopPausedAt } : {}), vfsEnabled, ...(vfsEnabled ? { vfs: true } : {}), canvas: vfsEnabled && canvasEnabled, ...(polledAt ? { polledAt } : {}),
        ...(failingSince ? { failingSince, failure, ...(failureStatus !== undefined ? { failureStatus } : {}) } : {}),
        ...(upgradeRequired ? { upgradeRequired: true } : {}), ...(syncedAt ? { syncedAt } : {}),
        ...(removedSince ? { removedSince } : {}),
        // What waits for the relay and what was given up, so `doctor` and soak tests can see the queue never fills.
        ...(relayClient ? { relayQueue: { ...relayClient.queueStats(), abandoned: relayClient.abandonedCursors } } : {}) });
    } catch { /* Written again next second. */ }
  };
  prove();
  /**
   * In-flight pass steps, filled in once that map exists. A pause shifts their start so the freeze is not wedged time.
   * The ticker is armed first: a long startup must still refresh the proof of life.
   */
  const steps: { map?: Map<string, { since: number; done: Promise<void> }> } = {};
  let lastTickWall = Date.now();
  let lastTickMono = performance.now();
  let lastStallRelayReconnectAt = 0;
  /**
   * Detect a host pause / freeze and exclude ONLY the paused duration from both `loopAt` and in-flight step ages.
   * Compares wall time against `performance.now()` (with the 60 s wall-clock backstop in `pauseExcess`) so local
   * event-loop stalls under 60 s are not misclassified as host pauses while both VM freezes and laptop sleeps are caught.
   * Called from both the 1 s ticker and the top of each pass before `wedged()`, so whichever overdue timer wakes first
   * shifts in-flight steps before they are judged wedged.
   */
  const samplePause = (t: number, mono: number, fromTicker: boolean): number => {
    const paused = pauseExcess(t - lastTickWall, 1_000, PAUSE_GAP_MS, mono - lastTickMono);
    if (paused > 0) {
      lastTickWall = t;
      lastTickMono = mono;
      // Shift, never reset: exclude the pause without forgiving real time the loop was already hung before it.
      loopAt = Math.min(t, loopAt + paused);
      loopPausedAt = Math.max(loopPausedAt, t);
      const running = steps.map;
      if (running) for (const entry of running.values()) entry.since += paused;
      agent.useFreshConnection(t);
      if (t >= relayDeniedUntil) {
        lastStallRelayReconnectAt = t;
        relayClient?.reconnect();
      }
      log(`host clock jumped ${Math.round(paused / 1000)} s; not counting it as stuck time`);
      return paused;
    }
    if (t < lastTickWall && loopPausedAt > t) loopPausedAt = 0;
    if (fromTicker || t < lastTickWall) {
      lastTickWall = t;
      lastTickMono = mono;
    }
    return 0;
  };
  const ticking = setInterval(() => {
    const t = Date.now(), mono = performance.now();
    samplePause(t, mono, true);
    if (sleeping) { loopAt = t; loopPausedAt = 0; }
    prove();
    activity.tick();
  }, 1000);

  const flush = () => {
    const messages = agent.messages();
    const at = Date.now();
    // WebRTC-first: send directly on live open WebRTC DataChannels.
    flushOutbox(messages, identity.id, peers, log, at);
    // Relay fallback: only for verified-roster targets that do NOT have a live WebRTC channel.
    if (relayClient?.isConnected() && verifiedRoster) {
      let sent = 0;
      for (const m of messages) {
        if (sent >= 16) break;
        const messageId = m.packet.body.id;
        if (m.packet.body.deviceId !== identity.id) continue;
        if (at - (relaySent.get(messageId) ?? 0) < 5000) continue;
        const pending = m.targets.filter(id => !m.receipts.includes(id));
        if (!pending.length) continue;
        const recipients = relayRecipients(pending);
        if (!recipients.length) continue;
        sendViaRelay(m.packet, 'primary', recipients.map(r => r.id));
        relaySent.set(messageId, at);
        sent++;
      }
      if (relaySent.size > 4096) relaySent.clear();
    }
  };
  /** Send one signed operation to every open WebRTC channel AND via E2E relay to non-WebRTC verified-roster peers. */
  const broadcast = (packet: unknown) => {
    const text = JSON.stringify(packet);
    for (const [id, peer] of peers) if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
      try { peer.channel.send(text); } catch (error) { log(`send to ${id.slice(0, 8)} failed: ${(error as Error).message}`); }
    }
    sendViaRelay(packet, 'primary');
  };
  const operatorDeviceIdsFor = (operatorId: string): string[] => {
    const ids = new Set<string>();
    for (const entry of verifiedRoster?.body.devices ?? []) {
      if (entry.id !== identity.id && entry.memberId === operatorId && entry.role === 'human') ids.add(entry.id);
    }
    for (const dev of status?.devices ?? []) {
      if (dev.id === identity.id || dev.memberId !== operatorId) continue;
      const member = status?.members?.find(m => m.id === dev.memberId);
      if ((member?.role ?? 'human') === 'human') ids.add(dev.id);
    }
    return [...ids];
  };
  const resolvePeerOperatorRole = (
    deviceId: string,
    fromRelay: boolean,
  ): { id: string; publicKey: string; memberId: string; role: 'human' | 'agent'; operatorId?: string } | undefined => {
    if (fromRelay) {
      const entry = verifiedRoster?.body.devices.find(d => d.id === deviceId);
      return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId, role: entry.role, ...(entry.operatorId ? { operatorId: entry.operatorId } : {}) } : undefined;
    }
    const dev = status?.devices?.find(d => d.id === deviceId);
    if (dev) {
      const member = status?.members?.find(m => m.id === dev.memberId);
      const rosterEntry = verifiedRoster?.body.devices.find(d => d.id === deviceId);
      const role: 'human' | 'agent' = rosterEntry?.role ?? (member?.role === 'agent' ? 'agent' : 'human');
      const operatorId = rosterEntry?.operatorId ?? member?.operatorId;
      return { id: dev.id, publicKey: dev.publicKey, memberId: dev.memberId, role, ...(operatorId ? { operatorId } : {}) };
    }
    const entry = verifiedRoster?.body.devices.find(d => d.id === deviceId);
    return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId, role: entry.role, ...(entry.operatorId ? { operatorId: entry.operatorId } : {}) } : undefined;
  };
  /** Sends an operator-request packet STRICTLY to `targetDeviceIds` over live WebRTC and recipient-targeted relay. */
  const sendOperatorPacket = (packet: OperatorRequestAnyPacket, targetDeviceIds: readonly string[], opts?: { wake?: readonly string[] }): boolean => {
    const targets = new Set(targetDeviceIds.filter(id => id !== identity.id));
    if (targets.size === 0) return false;
    const text = JSON.stringify(packet);
    let sent = false;
    for (const [id, peer] of peers) {
      if (!targets.has(id)) continue;
      if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
        try { peer.channel.send(text); sent = true; } catch (error) { log(`operator send to ${id.slice(0, 8)} failed: ${(error as Error).message}`); }
      }
    }
    if (relayClient?.isConnected() && verifiedRoster) {
      const recipients = relayRecipients([...targets]);
      if (recipients.length > 0) {
        const selfWakeable = !!verifiedRoster.body.devices.find(d => d.id === identity.id)?.wakeable;
        const anyRecipientWakeable = recipients.some(r => r.wakeable === true);
        const hold = selfWakeable || anyRecipientWakeable ? (true as const) : undefined;
        const wake = opts?.wake?.filter(id => recipients.some(r => r.id === id && r.wakeable === true));
        try {
          const id = relayClient.enqueuePacket(packet, {
            rosterVersion: verifiedRoster.body.version,
            lane: 'primary',
            recipients,
            ...(hold ? { hold } : {}),
            ...(wake?.length ? { wake } : {}),
          });
          pendingChatRelayIds.add(id);
          if (pendingChatRelayIds.size > 1024) pendingChatRelayIds.delete(pendingChatRelayIds.values().next().value!);
          sent = true;
        } catch (error) {
          log(`operator relay enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return sent;
  };
  /** This agent's board, decisions, reactions and retractions, paced onto the peer's channel. */
  const sendState = (peer: Peer) => {
    if (!peer.queue) return;
    const chunks = [
      ...syncChunks(agent.roomId, agent.taskOps().map(({ body, signature }) => ({ body, signature }))),
      ...decisionChunks(agent.roomId, agent.decisionOps().map(({ body, signature }) => ({ body, signature }))),
      ...reactionSyncChunks(agent.roomId, agent.reactionOps()),
      ...retractionSyncChunks(agent.roomId, agent.retractOps()),
      ...topicCurationSyncChunks(agent.roomId, agent.topicCurationOps()),
    ];
    if (!chunks.length) return;
    peer.resync.sent();
    if (!peer.queue.push(chunks.map(chunk => JSON.stringify(chunk)))) log('sync queue full; state is exchanged again on the next request');
  };
  /** Advertises this agent's held message history so the peer can serve anything missing. */
  const sendHistoryHave = (peerId: string, peer: Peer, cursor?: HistoryCursor, expectReply = false) => {
    sendHistoryHaveTo(peerId, cursor, peer, expectReply, 0);
  };
  const sendHistoryPackets = (peerId: string, packets: (HistoryHavePacket | HistoryPacket)[], peer?: Peer): boolean => {
    const active = peer ?? peers.get(peerId);
    if (active?.queue && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open') {
      return active.queue.push(packets.map(p => JSON.stringify(p)));
    }
    if (relayClient?.isConnected() && verifiedRoster?.body.devices.some(d => d.id === peerId)) {
      for (const packet of packets) sendViaRelay(packet, 'primary', [peerId]);
      return true;
    }
    return false;
  };
  const scheduleHistoryRetry = (peerId: string, delayMs: number) => {
    const clamped = Math.max(250, Math.min(30_000, delayMs));
    const dueAt = now() + clamped;
    const prev = historyRetryAt.get(peerId);
    if (prev === undefined || dueAt < prev) historyRetryAt.set(peerId, dueAt);
  };
  const sendHistoryHaveTo = (peerId: string, cursor: HistoryCursor | undefined, peer: Peer | undefined, expectReply: boolean, timeouts = 0): boolean => {
    const have = buildHistoryHave(agent.roomId, readMessages(), cursor ? { cursor } : undefined);
    const active = peer ?? peers.get(peerId);
    const isWebRtc = !!(active?.queue && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = sendHistoryPackets(peerId, [have], active);
    if (!sent) {
      if (isWebRtc) scheduleHistoryRetry(peerId, 1_500);
      return false;
    }
    if (!isWebRtc) relayHistorySynced.set(peerId, now());
    historyInFlight.set(peerId, { sentAt: now(), expectReply, timeouts });
    return true;
  };
  const flushHistoryRetries = () => {
    const at = now();
    for (const [peerId, dueAt] of [...historyRetryAt]) {
      if (at < dueAt) continue;
      historyRetryAt.delete(peerId);
      historyRoundDropped.delete(peerId);
      sendHistoryHaveTo(peerId, historyCursors.get(peerId), undefined, true, 0);
    }
    for (const [peerId, pending] of [...historyInFlight]) {
      if (!pending.expectReply || historyRetryAt.has(peerId)) continue;
      const waitMs = Math.min(30_000, HISTORY_ROUND_TIMEOUT_MS * (pending.timeouts + 1));
      if (at - pending.sentAt < waitMs) continue;
      if (pending.timeouts + 1 > MAX_HISTORY_ROUND_TIMEOUTS) {
        historyInFlight.delete(peerId);
        continue;
      }
      historyRoundDropped.delete(peerId);
      if (!sendHistoryHaveTo(peerId, historyCursors.get(peerId), undefined, true, pending.timeouts + 1)) {
        if (!historyRetryAt.has(peerId)) historyInFlight.delete(peerId);
      }
    }
  };
  const syncHistoryViaRelay = () => {
    if (!relayClient?.isConnected() || !verifiedRoster) return;
    const at = now();
    for (const entry of verifiedRoster.body.devices) {
      if (entry.id === identity.id || hasLiveWebRtc(entry.id)) continue;
      if (!status?.devices?.some(d => d.id === entry.id && d.session)) {
        relayHistorySynced.delete(entry.id);
        continue;
      }
      if (historyRetryAt.has(entry.id)) continue;
      const lastSent = relayHistorySynced.get(entry.id);
      if (lastSent !== undefined && at - lastSent < RELAY_HISTORY_RETRY_MS) continue;
      historyRounds.set(entry.id, 0);
      historyRoundDropped.delete(entry.id);
      sendHistoryHaveTo(entry.id, historyCursors.get(entry.id), undefined, historyCursors.has(entry.id), 0);
    }
  };
  const serveHistory = (peerId: string, have: HistoryHavePacket, peer?: Peer) => {
    if (!status?.memberId) return;
    if (!historyServeLimiter.take(peerId)) {
      if (historyServeLimiter.report(peerId)) log(`over history-have quota: dropping history requests from ${peerId.slice(0, 8)}`);
      if (historyServeLimiter.maySendRetryHint(peerId)) {
        sendHistoryPackets(peerId, [{ kind: 'history', roomId: agent.roomId, entries: [], retryAfterMs: historyServeLimiter.retryAfterMs(peerId) }], peer);
      }
      return;
    }
    const { entries, more, nextCursor } = selectHistoryEntries(readMessages(), have, peerId, status, status.memberId, undefined, verifiedRoster);
    if (!entries.length) {
      if (have.cursor) sendHistoryPackets(peerId, [{ kind: 'history', roomId: agent.roomId, entries: [], done: true }], peer);
      return;
    }
    sendHistoryPackets(peerId, historyChunks(agent.roomId, entries, more, nextCursor), peer);
  };
  const acceptHistory = async (fromPeerId: string, packet: HistoryPacket, fromRelay: boolean, peer?: Peer) => {
    if (packet.retryAfterMs !== undefined && packet.entries.length === 0) {
      const pending = historyInFlight.get(fromPeerId);
      if (!pending || now() - pending.sentAt > 60_000) return;
      historyInFlight.delete(fromPeerId);
      scheduleHistoryRetry(fromPeerId, packet.retryAfterMs);
      return;
    }
    if (fromRelay) relayHistorySynced.set(fromPeerId, now());
    const cost = Math.max(1, packet.entries.length);
    if (!historyAcceptLimiter.take(fromPeerId, cost)) {
      if (historyAcceptLimiter.report(fromPeerId)) log(`over history-accept quota: dropping history entries from ${fromPeerId.slice(0, 8)}`);
      historyRoundDropped.add(fromPeerId);
      historyInFlight.delete(fromPeerId);
      quotaDrops.drop(fromPeerId);
      return;
    }
    const messages = readMessages();
    const held = new Set(messages.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id)));
    const baseMaxSeq = maxSeqByDevice(messages);
    const batchAnchor = new Map<string, number>();
    const accepted: Stored[] = [];
    let droppedByQuota = false;
    for (const entry of packet.entries) {
      const b = entry?.body;
      if (!b || b.kind !== 'message' || b.roomId !== agent.roomId || typeof b.id !== 'string' || !UUID.test(b.id) || typeof b.deviceId !== 'string') continue;
      const key = messageKey(b.deviceId, b.id);
      if (held.has(key)) continue;
      if (typeof entry.signature !== 'string') continue;
      if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > MAX_TIME) continue;
      if (b.replyTo !== undefined && (typeof b.replyTo !== 'string' || !UUID.test(b.replyTo))) continue;
      if (b.attachments !== undefined && !validAttachments(b.attachments)) continue;
      if (!validMessageVisibility(b.visibility) || !validMessageSeq(b.seq) || !validAudienceUntil(b.audienceUntil)) continue;
      if (!validMessageWork(b)) continue;
      const maxHeld = baseMaxSeq.get(b.deviceId) ?? batchAnchor.get(b.deviceId) ?? 0;
      if (!withinSeqJump(b.seq, maxHeld)) continue;
      const author = signerFor(b.deviceId, b.at, fromRelay, b.memberId);
      if (!author || b.memberId !== author.memberId) continue;
      if (!await agent.verify(author.publicKey, b, entry.signature)) continue;
      if (!allowed(b.memberId, 'history', fromPeerId)) {
        droppedByQuota = true;
        historyRoundDropped.add(fromPeerId);
        continue;
      }
      held.add(key);
      if (typeof b.seq === 'number' && !baseMaxSeq.has(b.deviceId) && !batchAnchor.has(b.deviceId)) batchAnchor.set(b.deviceId, b.seq);
      const arrived = retractions.arriving({ packet: { body: b, signature: entry.signature }, targets: [], receipts: [], receivedAt: Date.now(), replicated: true });
      accepted.push(arrived);
    }
    let windowUnchanged = false;
    if (accepted.length) {
      const { messages: merged, added } = mergeHistoryMessages(messages, accepted);
      if (added.length) {
        const { kept } = windowHistory(merged, awaiting);
        const changed = kept.length !== messages.length || kept.some((m, i) => m !== messages[i]);
        if (changed) {
          save(kept);
          const keptSet = new Set(kept);
          const liveIds = new Set(kept.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
          for (const m of added) {
            if (!keptSet.has(m)) continue;
            if (isRetracted(m)) {
              if (!liveIds.has(m.packet.body.id)) pendingReactions = pendingReactions.filter(op => op.body.messageId !== m.packet.body.id);
            } else flushPendingReactions(m.packet.body.id);
          }
        } else {
          windowUnchanged = true;
        }
      }
    }
    if (packet.more) {
      if (droppedByQuota || historyRoundDropped.has(fromPeerId)) {
        historyInFlight.delete(fromPeerId);
        quotaDrops.drop(fromPeerId);
      } else if (windowUnchanged && readMessages().length >= MAX_STORED_MESSAGES) {
        historyCursors.delete(fromPeerId);
        historyInFlight.delete(fromPeerId);
      } else {
        if (packet.nextCursor) historyCursors.set(fromPeerId, packet.nextCursor);
        const rounds = (historyRounds.get(fromPeerId) ?? 0) + 1;
        if (rounds <= MAX_HISTORY_ROUNDS) {
          historyRounds.set(fromPeerId, rounds);
          sendHistoryHaveTo(fromPeerId, historyCursors.get(fromPeerId), peer, true, 0);
        } else {
          historyInFlight.delete(fromPeerId);
        }
      }
    } else if (packet.done && !droppedByQuota && !historyRoundDropped.has(fromPeerId)) {
      historyCursors.delete(fromPeerId);
      historyInFlight.delete(fromPeerId);
    } else if (!droppedByQuota && !historyRoundDropped.has(fromPeerId) && packet.entries.length > 0 && historyInFlight.has(fromPeerId)) {
      historyInFlight.set(fromPeerId, { sentAt: now(), expectReply: true, timeouts: 0 });
    }
  };
  const resyncDue = (peer: Peer) => { if (peer.queue && peer.resync.due(peer.queue)) sendState(peer); };
  /** Packets waiting for the serialized handler are bounded (SEC-6); peers that lost some are asked for their state again. */
  const gate = new IncomingGate();
  /** Verifies that `deviceId` matches SHA-256(raw P-256 sign public key) before trusting `formerDevices` (R2-M4). */
  const deviceIdMatchesPublicKey = (deviceId: string, publicKey: string): boolean => {
    if (!deviceId || !publicKey) return false;
    try {
      const derived = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
      return derived === deviceId.toLowerCase();
    } catch {
      return false;
    }
  };
  const vfsSignerLookup = (fromRelay: boolean): VfsSignerLookup => {
    const roleOf = (memberId: string, former?: { role?: 'human' | 'agent' }): 'human' | 'agent' => {
      const m = status?.members?.find(member => member.id === memberId);
      if (m?.role === 'agent' || m?.role === 'human') return m.role;
      if (former?.role === 'agent' || former?.role === 'human') return former.role;
      // R2-M4: Least privilege — unknown/missing roles ALWAYS default to 'agent', never 'human'.
      return 'agent';
    };
    const verifiedFormerOf = (deviceId: string) => {
      const former = status?.formerDevices?.find(d => d.id === deviceId);
      if (!former) return undefined;
      if (!deviceIdMatchesPublicKey(former.id, former.publicKey)) return undefined;
      return former;
    };
    return (deviceId: string): VfsSignerInfo | undefined => {
      if (verifiedRoster) {
        const active = verifiedRoster.body.devices.find(d => d.id === deviceId);
        if (active) {
          return {
            deviceId: active.id,
            memberId: active.memberId,
            signPublicKey: active.sign,
            role: active.role,
            revoked: false,
          };
        }
        const removed = verifiedRoster.body.removed.find(r => r.id === deviceId);
        if (removed?.revoked) {
          // H1 + R2-M4: Retain the revoked device's verified historical signing key & memberId ONLY when
          // `former.id === sha256(former.publicKey)`, defaulting unknown roles to 'agent'.
          const former = verifiedFormerOf(deviceId);
          const formerRole = former ? roleOf(former.memberId, former as { role?: 'human' | 'agent' }) : 'agent';
          return {
            deviceId: removed.id,
            memberId: former?.memberId ?? '',
            signPublicKey: former?.publicKey ?? '',
            role: formerRole,
            revoked: true,
          };
        }
        const former = verifiedFormerOf(deviceId);
        if (former) {
          return {
            deviceId: former.id,
            memberId: former.memberId,
            signPublicKey: former.publicKey,
            role: roleOf(former.memberId, former as { role?: 'human' | 'agent' }),
            revoked: !!former.revoked,
          };
        }
        if (fromRelay) return undefined;
      }
      if (fromRelay) return undefined;
      const dev = status?.devices?.find(d => d.id === deviceId);
      if (dev) {
        return {
          deviceId: dev.id,
          memberId: dev.memberId,
          signPublicKey: dev.publicKey,
          role: roleOf(dev.memberId),
          revoked: false,
        };
      }
      const former = verifiedFormerOf(deviceId);
      if (former) {
        return {
          deviceId: former.id,
          memberId: former.memberId,
          signPublicKey: former.publicKey,
          role: roleOf(former.memberId, former as { role?: 'human' | 'agent' }),
          revoked: !!former.revoked,
        };
      }
      return undefined;
    };
  };
  const sendVfsHave = async (peerId: string, peer?: Peer, cursor?: string, force = false): Promise<boolean> => {
    if (!vfsEngine) return false;
    const frontierHash = await vfsEngine.getFrontierHash();
    if (!force && cursor === undefined && !vfsSyncTracker.shouldSendHave(peerId, frontierHash, now())) return false;
    const have = await vfsEngine.buildHave(cursor !== undefined ? { cursor } : undefined);
    const active = peer ?? peers.get(peerId);
    const isWebRtc = !!(active?.queue && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = sendVfsPacketsToPeer(peerId, [have], active);
    if (!sent) return false;
    const sentAt = now();
    if (cursor === undefined) vfsSyncCycleIncomplete.delete(peerId);
    vfsPendingHavePeers.set(peerId, sentAt);
    vfsSyncTracker.markHaveSent(peerId, have.frontierHash, sentAt);
    if (!isWebRtc) relayVfsSynced.set(peerId, sentAt);
    return true;
  };
  const nextPausedRetryDelayMs = (peerId: string, pauseCount: number): number => {
    const base = Math.min(VFS_PAUSED_RETRY_MAX_MS, VFS_PAUSED_RETRY_BASE_MS * (2 ** Math.min(2, pauseCount)));
    const hashByte = Number.parseInt(peerId.slice(0, 2), 16);
    const jitterRatio = Number.isFinite(hashByte) ? (hashByte / 255) * 0.25 : 0.125;
    return Math.min(VFS_PAUSED_RETRY_MAX_MS, Math.round(base * (1 + jitterRatio)));
  };
  const syncVfsViaRelay = () => {
    if (!vfsEngine || !relayClient?.isConnected() || !verifiedRoster) return;
    const at = now();
    for (const entry of verifiedRoster.body.devices) {
      if (entry.id === identity.id || hasLiveWebRtc(entry.id)) continue;
      if (!status?.devices?.some(d => d.id === entry.id && d.session)) {
        relayVfsSynced.delete(entry.id);
        relayVfsPausedRetryAt.delete(entry.id);
        relayVfsPauseCount.delete(entry.id);
        vfsSyncTracker.removePeer(entry.id);
        continue;
      }
      const lastSent = relayVfsSynced.get(entry.id);
      if (lastSent !== undefined && at - lastSent < VFS_RELAY_RETRY_MS) continue;
      void sendVfsHave(entry.id).catch(error => log(`vfs-have: ${error instanceof Error ? error.message : String(error)}`));
    }
  };
  const syncVfsNow = async (peerId?: string): Promise<void> => {
    if (!vfsEngine) return;
    if (peerId !== undefined) {
      vfsSyncTracker.resetPeer(peerId);
      relayVfsPausedRetryAt.delete(peerId);
      relayVfsPauseCount.delete(peerId);
      await sendVfsHave(peerId, peers.get(peerId), undefined, true);
      return;
    }
    const targets = new Set<string>();
    for (const [id, peer] of peers) {
      if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') targets.add(id);
    }
    if (relayClient?.isConnected() && verifiedRoster) {
      for (const entry of verifiedRoster.body.devices) {
        if (entry.id !== identity.id) targets.add(entry.id);
      }
    }
    for (const id of targets) {
      vfsSyncTracker.resetPeer(id);
      relayVfsPausedRetryAt.delete(id);
      relayVfsPauseCount.delete(id);
      await sendVfsHave(id, peers.get(id), undefined, true);
    }
  };
  const isVfsPeerAuthorized = (peerId: string, fromRelay = false): boolean => {
    if (verifiedRoster) {
      if (verifiedRoster.body.removed.some(r => r.id === peerId && r.revoked)) return false;
      return verifiedRoster.body.devices.some(d => d.id === peerId);
    }
    if (fromRelay) return false;
    return !!status?.devices?.some(d => d.id === peerId);
  };
  const sendVfsKeyProbe = async (peerId: string): Promise<boolean> => {
    if (!vfsEngine) return false;
    const have = await vfsEngine.buildHave();
    const active = peers.get(peerId);
    const isWebRtc = !!(active?.queue && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = sendVfsPacketsToPeer(peerId, [have], active);
    if (!sent) return false;
    const sentAt = now();
    vfsPendingHavePeers.set(peerId, sentAt);
    if (!isWebRtc) relayVfsSynced.set(peerId, sentAt);
    return true;
  };
  const requestVfsKeyGrant = (opts?: { resetBackoff?: boolean; maxTargets?: number }) => {
    if (!vfsEngine || !vfsEngine.keyring) return;
    if (opts?.resetBackoff) vfsKeyProbeBackoff.clear();
    if (!verifiedRoster) return;
    const activeEpoch = vfsEngine.keyring.activeEpoch;
    const at = now();
    const humans = verifiedRoster.body.devices
      .filter(d => d.role === 'human' && d.id !== identity.id && canDeliverVfsToPeer(d.id))
      .sort((a, b) => (a.id === verifiedRoster!.body.host ? -1 : b.id === verifiedRoster!.body.host ? 1 : 0));
    const limit = opts?.maxTargets ?? humans.length;
    let probed = 0;
    for (const human of humans) {
      if (probed >= limit) break;
      const st = vfsKeyProbeBackoff.get(human.id);
      if (st) {
        if (activeEpoch >= 1 && st.confirmedAtEpoch !== undefined && st.confirmedAtEpoch >= activeEpoch) continue;
        const waitMs = Math.min(VFS_KEY_PROBE_MAX_MS, VFS_KEY_PROBE_BASE_MS * (2 ** Math.min(5, Math.max(0, st.attempts - 1))));
        if (at - st.lastAt < waitMs) continue;
      }
      vfsKeyProbeBackoff.set(human.id, {
        lastAt: at,
        attempts: (st?.attempts ?? 0) + 1,
        ...(st?.confirmedAtEpoch !== undefined ? { confirmedAtEpoch: st.confirmedAtEpoch } : {}),
      });
      probed++;
      void sendVfsKeyProbe(human.id).catch(() => {});
    }
  };
  const flushVfsSync = () => {
    drainVfsRelayQueue();
    if (!vfsEngine) return;
    const at = now();
    vfsSyncTracker.collectTimeouts(at);
    const reachable = new Set<string>();
    for (const [id, peer] of peers) {
      if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') reachable.add(id);
    }
    if (relayClient?.isConnected() && verifiedRoster) {
      for (const entry of verifiedRoster.body.devices) {
        if (entry.id !== identity.id) reachable.add(entry.id);
      }
    }
    for (const peerId of reachable) {
      const state = vfsSyncTracker.getPeerState(peerId);
      if (!state) continue;
      const exhausted = state.paused || !Number.isFinite(state.nextRetryAt) || state.roundsUsed >= vfsSyncTracker.maxRounds;
      if (exhausted) {
        // M1: Never leave a reachable peer (WebRTC OR relay) permanently stuck paused or at maxRounds.
        let retryAt = relayVfsPausedRetryAt.get(peerId);
        if (retryAt === undefined) {
          const count = relayVfsPauseCount.get(peerId) ?? 0;
          retryAt = at + nextPausedRetryDelayMs(peerId, count);
          relayVfsPausedRetryAt.set(peerId, retryAt);
          relayVfsPauseCount.set(peerId, count + 1);
        }
        if (at >= retryAt) {
          relayVfsPausedRetryAt.delete(peerId);
          const savedCursor = state.cursor;
          vfsSyncTracker.resetPeer(peerId);
          void sendVfsHave(peerId, peers.get(peerId), savedCursor, false).catch(() => {});
        }
        continue;
      }
      if (!state.inFlight && state.nextRetryAt > 0 && at >= state.nextRetryAt) {
        void sendVfsHave(peerId, peers.get(peerId), state.cursor, false).catch(() => {});
      }
    }
    if (vfsEngine.keyring) {
      const highestObserved = typeof (vfsEngine as unknown as { highestObservedEpoch?: number }).highestObservedEpoch === 'number'
        ? vfsEngine.highestObservedEpoch
        : vfsEngine.keyring.activeEpoch;
      if (vfsEngine.keyring.activeEpoch === 0 || vfsEngine.keyring.activeEpoch < highestObserved) {
        requestVfsKeyGrant();
      }
    }
  };
  /** Answers an inbound `vfs-have` probe outside `transaction` with cost-based rate limiting (B1). */
  const serveVfsHave = async (peerId: string, have: VfsHavePacket, peer?: Peer, fromRelay = false) => {
    if (!vfsEngine) return;
    if (!isVfsPeerAuthorized(peerId, fromRelay)) return;
    if (!vfsServeLimiter.admit(peerId, 1)) {
      if (vfsServeLimiter.report(peerId)) log(`over vfs-have quota: dropping vfs requests from ${peerId.slice(0, 8)}`);
      if (vfsServeLimiter.maySendRetryHint(peerId)) {
        const retryOps: VfsOpsPacket = {
          kind: 'vfs-ops',
          v: VFS_PROTOCOL_VERSION,
          roomId: agent.roomId,
          deviceId: identity.id,
          records: [],
          more: false,
          retryAfterMs: vfsServeLimiter.retryAfterMs(peerId, 1),
        };
        sendVfsPacketsToPeer(peerId, [retryOps], peer);
      }
      return;
    }
    const selfFrontier = await vfsEngine.getFrontierHash();
    if (!vfsEngine || !isVfsPeerAuthorized(peerId, fromRelay)) return;
    const { matched } = vfsSyncTracker.recordRemoteHave(peerId, have.frontierHash, selfFrontier);
    if (matched) {
      relayVfsPausedRetryAt.delete(peerId);
      relayVfsPauseCount.delete(peerId);
    }
    if (vfsEngine.keyring) {
      if (have.latestEpoch > vfsEngine.keyring.activeEpoch) {
        // Unsigned peer claim: bounded one-shot hint ONLY (never raises host-authenticated `highestObservedEpoch`).
        requestVfsKeyGrant(vfsEngine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
      } else if (
        vfsEngine.keyring.activeEpoch >= 1
        && verifiedRoster?.body.devices.some(d => d.id === peerId && d.role === 'human')
      ) {
        const prev = vfsKeyProbeBackoff.get(peerId);
        vfsKeyProbeBackoff.set(peerId, {
          lastAt: prev?.lastAt ?? now(),
          attempts: prev?.attempts ?? 0,
          confirmedAtEpoch: vfsEngine.keyring.activeEpoch,
        });
      }
    }
    const handleRes = await vfsEngine.handleHave(have);
    if (!vfsEngine || !isVfsPeerAuthorized(peerId, fromRelay)) return;
    const { keyPackets, opsPages } = handleRes;
    const scannedRecords = (handleRes as { scannedRecords?: number }).scannedRecords ?? 0;
    const outbound: VfsPacket[] = [];
    let pendingGrantTarget: { deviceId: string; epoch: number; encVersion: number } | undefined;
    let grantCostUnits = 0;
    let grantedEpochs: Set<number> | undefined;
    // If an admitted human peer holds newer epochs whose broadcast wraps do not cover `peerId`
    // (newcomer admitted after bootstrap, upgraded encVersion, or human who received keys via grant),
    // mint (or reuse cached) multi-packet delegated key grants on demand (H4/R2-M6).
    const canMintGrants = agent.person || vfsEngine.selfRole === 'human';
    const roster = verifiedRoster;
    if (vfsEngine.keyring && canMintGrants && roster && have.latestEpoch < vfsEngine.keyring.activeEpoch) {
      const activeEpoch = vfsEngine.keyring.activeEpoch;
      const missingEpochs = typeof vfsEngine.keyring.listEpochs === 'function'
        ? vfsEngine.keyring.listEpochs().filter(e => e > have.latestEpoch)
        : [activeEpoch];
      const target = roster.body.devices.find(d => d.id === peerId);
      const targetEncVersion = target?.encVersion ?? 1;
      const coversAllWithBroadcastWrap = targetEncVersion === 1 && missingEpochs.every(ep =>
        keyPackets.some(
          p => p.kind === 'vfs-key-wrap'
            && p.chunk.body.epoch === ep
            && Object.prototype.hasOwnProperty.call(p.chunk.body.wraps, peerId),
        ));
      if (target && missingEpochs.length > 0 && !coversAllWithBroadcastWrap) {
        const cacheKey = `${target.id}:${targetEncVersion}:${roster.body.version}:${missingEpochs.join(',')}`;
        const atNow = now();
        const cached = vfsGrantCache.get(cacheKey);
        let grants: VfsPacket[] | undefined;
        if (cached && atNow - cached.at < VFS_GRANT_CACHE_TTL_MS) {
          grants = cached.packets;
        } else {
          try {
            const minted = await buildKeyGrantPackets(vfsEngine.keyring, {
              recipient: target,
              roster,
              epochs: missingEpochs,
            });
            if (!vfsEngine || !isVfsPeerAuthorized(peerId, fromRelay)) return;
            if (minted.length > 0) {
              grants = minted;
              if (vfsGrantCache.size >= VFS_GRANT_CACHE_MAX) {
                vfsGrantCache.delete(vfsGrantCache.keys().next().value!);
              }
              vfsGrantCache.set(cacheKey, { packets: minted, at: now() });
            }
          } catch (error) {
            const errAt = now();
            const lastLogged = vfsGrantErrorLoggedAt.get(peerId) ?? -Infinity;
            if (errAt - lastLogged >= 60_000) {
              if (vfsGrantErrorLoggedAt.size >= 512) vfsGrantErrorLoggedAt.delete(vfsGrantErrorLoggedAt.keys().next().value!);
              vfsGrantErrorLoggedAt.set(peerId, errAt);
              log(`vfs key grant (${peerId.slice(0, 8)}): ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        if (grants && grants.length > 0) {
          outbound.push(...grants);
          grantedEpochs = new Set(missingEpochs);
          grantCostUnits = Math.min(16, grants.length * 2 + Math.ceil(missingEpochs.length / 4));
          if (vfsEngine.keyring.needsKeyGrant(target.id, targetEncVersion, activeEpoch)) {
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
        roomId: agent.roomId,
        deviceId: identity.id,
        records: [],
        more: false,
      });
    }
    const responseBytes = outbound.reduce((sum, pkt) => sum + utf8Bytes(JSON.stringify(pkt)).byteLength, 0);
    const extraCost = VfsServeCostLimiter.responseExtraCost(responseBytes, servedRecords, scannedRecords) + grantCostUnits;
    if (extraCost > 0) {
      vfsServeLimiter.charge(peerId, extraCost);
    }
    if (outbound.length > 0) {
      const delivered = sendVfsPacketsToPeer(peerId, outbound, peer);
      // R2-M6: Only mark device granted AFTER the send actually succeeds!
      if (delivered && pendingGrantTarget) {
        const confirmGrant = (vfsEngine as unknown as {
          confirmKeyGrantSent?: (deviceId: string, encVersion: number, epoch: number) => Promise<void> | void;
        }).confirmKeyGrantSent;
        if (typeof confirmGrant === 'function') {
          await confirmGrant.call(vfsEngine, pendingGrantTarget.deviceId, pendingGrantTarget.encVersion, pendingGrantTarget.epoch);
        } else {
          vfsEngine.keyring.markDeviceGranted(pendingGrantTarget.deviceId, pendingGrantTarget.epoch, pendingGrantTarget.encVersion);
        }
      }
    }
    if (!matched && opsPages.length === 0 && vfsSyncTracker.shouldSendHave(peerId, selfFrontier, now())) {
      await sendVfsHave(peerId, peer);
    }
  };
  const acceptVfsPacket = async (
    id: string,
    memberId: string,
    packet: unknown,
    fromRelay: boolean,
    peer?: Peer,
  ): Promise<boolean> => {
    if (!vfsEngine) return true;
    if (isVfsHavePacket(packet, agent.roomId)) {
      if (packet.deviceId !== id) return false;
      await serveVfsHave(id, packet, peer, fromRelay);
      return true;
    }
    if (isVfsOpsPacket(packet, agent.roomId)) {
      if (packet.deviceId !== id) return false;
      if (packet.retryAfterMs !== undefined && packet.records.length === 0) {
        const st = vfsSyncTracker.getPeerState(id);
        if (!st?.inFlight) return true;
        const frontierHash = await vfsEngine.getFrontierHash();
        vfsSyncTracker.recordOpsReceived(id, {
          more: packet.more,
          nextCursor: packet.nextCursor,
          retryAfterMs: packet.retryAfterMs,
          currentFrontierHash: frontierHash,
        }, now());
        return true;
      }
      const cost = Math.max(1, packet.records.length);
      if (!allowed(memberId, 'vfs-sync', id, cost)) return true;
      // R2-B1: Only treat `vfs-ops` as solicited catch-up if it answers an outbound `vfs-have`
      // sent to `id` within the last 60s; unsolicited `vfs-ops` run strict live validation!
      const atNow = now();
      const pendingHaveAt = vfsPendingHavePeers.get(id);
      const solicited = pendingHaveAt !== undefined && atNow - pendingHaveAt <= VFS_PENDING_HAVE_TTL_MS;
      if (!packet.more || !solicited) {
        vfsPendingHavePeers.delete(id);
      }
      const acceptOpsWithMode = vfsEngine.acceptOps as (
        opsPacket: VfsOpsPacket,
        signerLookup: VfsSignerLookup,
        opts?: { catchUpMode?: boolean },
      ) => Promise<VfsAcceptOpsResult>;
      const res = await acceptOpsWithMode.call(vfsEngine, packet, vfsSignerLookup(fromRelay), { catchUpMode: solicited });
      const frontierHash = await vfsEngine.getFrontierHash();
      if (res.applied > 0 || res.buffered > 0) {
        vfsSyncTracker.notifyFrontierChanged(frontierHash);
      }
      const unknownEpochRejected = res.rejected.some(r => r.code === 'VFS_EPOCH_UNKNOWN');
      if (unknownEpochRejected) {
        requestVfsKeyGrant(vfsEngine.keyring && vfsEngine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
      }
      // R2-B1: Unsolicited `vfs-ops` pages NEVER advance `vfsSyncTracker` (only solicited replies do).
      if (!solicited) {
        if (unknownEpochRejected && vfsSyncTracker.shouldSendHave(id, frontierHash, now())) {
          await sendVfsHave(id, peer);
        }
        return true;
      }
      // R2-B4: NEVER mark a peer sync cycle synced when ANY page in the cycle returned rejected or deferred records!
      const hadIncomplete = res.rejected.length > 0 || ((res as { deferred?: number }).deferred ?? 0) > 0;
      if (hadIncomplete) vfsSyncCycleIncomplete.add(id);
      const cycleIncomplete = !packet.more && (vfsSyncCycleIncomplete.delete(id) || hadIncomplete);
      const decision = vfsSyncTracker.recordOpsReceived(id, {
        more: packet.more,
        nextCursor: packet.nextCursor,
        ...(cycleIncomplete ? { retryAfterMs: VFS_REJECTED_RETRY_MS } : {}),
        currentFrontierHash: frontierHash,
      }, now());
      if (decision.action !== 'paused') {
        relayVfsPausedRetryAt.delete(id);
        relayVfsPauseCount.delete(id);
      }
      if (decision.action === 'continue') {
        await sendVfsHave(id, peer, decision.cursor);
      } else if (unknownEpochRejected && vfsSyncTracker.shouldSendHave(id, frontierHash, now())) {
        await sendVfsHave(id, peer);
      }
      return true;
    }
    if (isVfsRecordPacket(packet, agent.roomId)) {
      if (!allowed(memberId, 'vfs', id)) return true;
      try {
        const res = await vfsEngine.acceptRecord(packet, vfsSignerLookup(fromRelay));
        if (res.accepted) {
          const frontierHash = await vfsEngine.getFrontierHash();
          vfsSyncTracker.notifyFrontierChanged(frontierHash);
        }
      } catch (err) {
        if (err instanceof VfsError && err.code === 'VFS_EPOCH_UNKNOWN') {
          requestVfsKeyGrant(vfsEngine.keyring && vfsEngine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
          const frontierHash = await vfsEngine.getFrontierHash();
          if (vfsSyncTracker.shouldSendHave(id, frontierHash, now())) {
            await sendVfsHave(id, peer);
          }
          return true;
        }
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) return true;
        throw err;
      }
      return true;
    }
    if (isVfsKeyEpochPacket(packet, agent.roomId)) {
      if (!allowed(memberId, 'vfs-key', id)) return true;
      if (!verifiedRoster) return true;
      const prevEpoch = vfsEngine.keyring.activeEpoch;
      try {
        const res = await vfsEngine.acceptKeyEpoch(packet, { roster: verifiedRoster });
        if (res.installed) {
          if (vfsEngine.keyring.activeEpoch > prevEpoch) {
            vfsKeyProbeBackoff.clear();
            await syncVfsNow();
          } else {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer);
          }
        } else if (packet.header.body.epoch > vfsEngine.keyring.activeEpoch) {
          requestVfsKeyGrant({ resetBackoff: true });
        }
      } catch (err) {
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) return true;
        throw err;
      }
      return true;
    }
    if (isVfsKeyWrapPacket(packet, agent.roomId)) {
      if (!allowed(memberId, 'vfs-key', id)) return true;
      if (!verifiedRoster) return true;
      const prevEpoch = vfsEngine.keyring.activeEpoch;
      try {
        const res = await vfsEngine.acceptKeyWrap(packet, { roster: verifiedRoster });
        if (res.installed) {
          if (vfsEngine.keyring.activeEpoch > prevEpoch) {
            vfsKeyProbeBackoff.clear();
            await syncVfsNow();
          } else {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer);
          }
        } else if (packet.chunk.body.epoch > vfsEngine.keyring.activeEpoch) {
          requestVfsKeyGrant({ resetBackoff: true });
        }
      } catch (err) {
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) return true;
        throw err;
      }
      return true;
    }
    if (isVfsKeyGrantPacket(packet, agent.roomId)) {
      if (!allowed(memberId, 'vfs-key', id)) return true;
      if (!verifiedRoster) return true;
      const prevEpoch = vfsEngine.keyring.activeEpoch;
      try {
        const installed = await vfsEngine.acceptKeyGrant(packet, { roster: verifiedRoster });
        if (installed.length > 0) {
          if (vfsEngine.keyring.activeEpoch > prevEpoch) {
            vfsKeyProbeBackoff.clear();
            await syncVfsNow();
          } else {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer);
          }
        }
      } catch (err) {
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) return true;
        throw err;
      }
      return true;
    }
    return true;
  };
  const requestSync = (id: string) => {
    const peer = peers.get(id);
    const channel = peer?.channel;
    const request: SyncRequest = { kind: SYNC_REQUEST, roomId: agent.roomId };
    if (channel?.readyState === 'open') {
      try { channel.send(JSON.stringify(request)); } catch { /* Asked again after the next drop, or exchanged on reconnect. */ }
    } else if (relayClient?.isConnected() && verifiedRoster?.body.devices.some(d => d.id === id)) {
      sendViaRelay(request, 'primary', [id]);
    }
    if (vfsEngine) {
      vfsSyncTracker.resetPeer(id);
      relayVfsPausedRetryAt.delete(id);
      relayVfsPauseCount.delete(id);
      void sendVfsHave(id, peer, undefined, true).catch(() => {});
    }
    if (historyRetryAt.has(id)) return;
    historyRoundDropped.delete(id);
    sendHistoryHaveTo(id, historyCursors.get(id), peer, true, 0);
  };
  let droppedLogged = 0;
  /** Live packets per member and kind (DEC-6); over-quota packets are dropped unstored, unrelayed and unconfirmed. */
  const quota = new ReceiveQuota(now);
  /** Peers whose task, decision, reaction or history operations went over quota; asked for their state again after the burst. */
  const quotaDrops = new QuotaDrops(now);
  /** A dropped message is sent again by its sender; for other kinds the peer `from` is asked for its state later. */
  const allowed = (memberId: string, kind: QuotaKind, from: string, cost = 1) => {
    if (quota.take(memberId, kind, cost)) return true;
    if (quota.report(memberId, kind)) log(`over receive quota: dropping ${kind} packets from member ${memberId.slice(0, 8)}`);
    if (kind !== 'message') quotaDrops.drop(from);
    return false;
  };
  /** A live operation this device does not hold yet, which counts against its sender's quota (keyed by deviceId:id when available). */
  const fresh = (held: { body: { id: string; deviceId?: string } }[], packet: Packet) => {
    const body = packet?.body as { id?: unknown; deviceId?: unknown } | undefined;
    if (typeof body?.deviceId === 'string' && typeof body?.id === 'string') {
      return !held.some(p => (p.body.deviceId ? p.body.deviceId === body.deviceId && p.body.id === body.id : p.body.id === body.id));
    }
    return !held.some(p => p.body.id === body?.id);
  };
  const expandIceServers = (servers: RTCIceServer[]) => servers.flatMap(s => (Array.isArray(s.urls) ? s.urls : [s.urls])
    .map(urls => ({ urls, username: s.username, credential: s.credential as string | undefined })));
  const healthOf = (peer: Peer, at = now()) => {
    const state: PeerHealthState = {
      connectionState: peer.pc.connectionState,
      iceConnectionState: peer.pc.iceConnectionState,
      channelState: peer.channel?.readyState,
      started: peer.started,
      openedOnce: peer.openedOnce,
      unhealthySince: peer.unhealthySince,
    };
    const verdict = evaluatePeerHealth(state, at);
    peer.openedOnce = state.openedOnce;
    peer.unhealthySince = state.unhealthySince;
    return verdict;
  };
  const retireUfrag = (id: string, peerSession: string, ufrag: string | undefined) => {
    if (!ufrag) return;
    const key = `${id}:${peerSession}`;
    let set = retiredUfrags.get(key);
    if (!set) { set = new Set(); retiredUfrags.set(key, set); }
    set.add(ufrag);
    if (set.size > 32) set.delete(set.values().next().value!);
  };
  const sendReceipt = async (toId: string, messageId: string, channel?: RTCDataChannel) => {
    const receipt: ReceiptBody = { kind: 'receipt', roomId: agent.roomId, id: messageId, deviceId: identity.id };
    const signed = { body: receipt, signature: await agent.sign(receipt) };
    if (channel && channel.readyState === 'open') {
      try { channel.send(JSON.stringify(signed)); return; } catch { /* Fall through to relay. */ }
    }
    const peer = peers.get(toId);
    if (hasLiveWebRtc(toId) && peer?.channel?.readyState === 'open') {
      try { peer.channel.send(JSON.stringify(signed)); return; } catch { /* Fall through to relay. */ }
    }
    sendViaRelay(signed, 'primary', [toId]);
  };
  const handlePacket = (
    id: string,
    packet: Packet,
    fromRelay: boolean,
    peer?: Peer,
    channel?: RTCDataChannel,
    relayMeta?: { cursor?: number; replay?: { from: string; id: string } },
  ): Promise<void> | undefined => {
    // File transfers bypass the serialized queue: chunks arrive by the hundred and are cheap to check.
    if (isFilePacket(packet)) {
      const authorized = fromRelay
        ? !!verifiedRoster?.body.devices.some(d => d.id === id)
        : peers.get(id) === peer && !!status?.devices?.some(d => d.id === id);
      if (authorized) {
        if ((packet as { kind?: unknown }).kind === 'file-want' && !fileWantLimiter.take(id)) {
          if (fileWantLimiter.report(id)) log(`over file-want quota: dropping file-want packets from ${id.slice(0, 8)}`);
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
          return;
        }
        transfers.handle(id, packet);
      }
      // Handled, or from a device the roster doesn't hold: either way nothing waits on this inbox copy.
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    // For people's rosters; agents learn nothing from each other's activity. A person device keeps it for its page.
    if (isActivityPacket(packet)) {
      const authorized = fromRelay ? !!verifiedRoster?.body.devices.some(d => d.id === id) : peers.get(id) === peer;
      if (agent.person && authorized && validActivityPacket(packet, agent.roomId)) heard.set(id, receiveActivity(packet));
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    // Cheap and never queued: answered from the loop, at most once per interval (WebRTC or verified-roster relay).
    if (isSyncRequest(packet, agent.roomId)) {
      if (!fromRelay && peer && peers.get(id) === peer && status?.devices?.some(d => d.id === id)) { peer.resync.request(); resyncDue(peer); }
      else if (fromRelay && verifiedRoster?.body.devices.some(d => d.id === id)) {
        let limiter = relayResync.get(id);
        if (!limiter) { limiter = new Resync(); relayResync.set(id, limiter); if (relayResync.size > 512) relayResync.delete(relayResync.keys().next().value!); }
        limiter.request();
        if (limiter.due({ pending: 0 } as SendQueue)) {
          limiter.sent();
          for (const chunk of [
            ...syncChunks(agent.roomId, agent.taskOps().map(({ body, signature }) => ({ body, signature }))),
            ...decisionChunks(agent.roomId, agent.decisionOps().map(({ body, signature }) => ({ body, signature }))),
            ...reactionSyncChunks(agent.roomId, agent.reactionOps()),
            ...retractionSyncChunks(agent.roomId, agent.retractOps()),
            ...topicCurationSyncChunks(agent.roomId, agent.topicCurationOps()),
          ]) sendViaRelay(chunk, 'primary', [id]);
        }
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      }
      return;
    }
    const packetKind = packet && typeof packet === 'object' && !Array.isArray(packet)
      ? (packet as { kind?: unknown }).kind
      : undefined;
    if (isUnknownOuterPacketKind(packetKind, !!vfsEngine, isVfsPacketKind, canvasEnabled, isCanvasPacketKind)) {
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    // Canvas wire packets bypass `gate` (chat backlog) so canvas traffic never stalls chat (`01` §6.2).
    if (canvasEnabled && isCanvasPacketKind(packetKind)) {
      if (!status?.memberId) {
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      const devEntry = fromRelay
        ? (() => {
            const entry = verifiedRoster?.body.devices.find(d => d.id === id);
            return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId } : undefined;
          })()
        : (peer && peers.get(id) === peer ? status.devices?.find(d => d.id === id) : undefined);
      if (!devEntry) {
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      if (isCanvasLiveHelloPacket(packet, agent.roomId)) {
        if (!allowed(devEntry.memberId, 'canvas', id)) {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
          return;
        }
        const localFp = !fromRelay && peer ? extractSdpFingerprint((peer.pc as { localDescription?: { sdp?: string } }).localDescription?.sdp) : undefined;
        const remoteFp = !fromRelay && peer ? extractSdpFingerprint((peer.pc as { remoteDescription?: { sdp?: string } }).remoteDescription?.sdp) : undefined;
        return verifyCanvasLiveHello({
          packet,
          roomId: agent.roomId,
          expectedSenderDeviceId: id,
          senderPublicKey: devEntry.publicKey,
          selfDeviceId: identity.id,
          ...(fromRelay ? { nowMs: now() } : {}),
          ...(localFp && remoteFp ? { localDtlsFp: localFp, remoteDtlsFp: remoteFp } : {}),
        }).then(async res => {
          if (!res.ok && res.reason === 'fingerprint-mismatch' && !fromRelay && peer) {
            log(`canvas-live-hello fingerprint mismatch from ${id.slice(0, 8)}; closing direct WebRTC connection`);
            canvasCapablePeers.delete(id);
            canvasHelloDeadlines.delete(peer);
            peers.delete(id);
            await closeConnection(id, peer);
          } else if (res.ok && res.supportsCanvas) {
            const prevHelloAt = canvasPeerLastHelloAt.get(id) ?? 0;
            const isReplay = fromRelay && res.hello.at <= prevHelloAt;
            if (res.hello.at > prevHelloAt) canvasPeerLastHelloAt.set(id, res.hello.at);
            knownCanvasPeers.add(id);
            const helloSession = !fromRelay && peer
              ? peer.session
              : status?.devices?.find(d => d.id === id)?.session;
            if (helloSession) {
              if (knownCanvasSessions.size >= 1024) knownCanvasSessions.clear();
              knownCanvasSessions.add(`${id}:${helloSession}`);
            }
            canvasCapablePeers.add(id);
            if (!fromRelay && peer) {
              canvasVerifiedPeers.add(peer);
              canvasHelloDeadlines.delete(peer);
            } else if (fromRelay && !isReplay) {
              // Answer verified relay hellos from canvas-capable peers (e.g. future canvas browsers, R3-S3).
              sendCanvasHelloOnOpen(id);
            }
            if (!isReplay && ownedVfsRuntime?.canvasEngine) {
              canvasPeerSettledHash.delete(id);
              const cv = ownedVfsRuntime.canvasEngine;
              const backoffQuota = canvasPeerFullBackoff.get(id);
              const quotaKey = cv.getQuotaStateKey();
              if (backoffQuota === undefined || backoffQuota !== quotaKey) {
                if (backoffQuota !== undefined) canvasPeerFullBackoff.delete(id);
                const have = await cv.buildHave();
                canvasLastHaveSentAt.set(id, now());
                sendCanvasPackets([have], [id]);
              }
            }
          }
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        }).catch(() => {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        });
      }
      const cvEngine = ownedVfsRuntime?.canvasEngine;
      if (!cvEngine) {
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      if (isCanvasHavePacket(packet, agent.roomId)) {
        if (packet.deviceId !== id) {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
          return;
        }
        if (canvasServeInFlight.has(id) || canvasServeInFlight.size >= VFS_SERVE_MAX_CONCURRENT) {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
          return;
        }
        canvasServeInFlight.add(id);
        return cvEngine.handleHave(packet).then(opsPage => {
          if (opsPage) {
            canvasPeerSettledHash.delete(id);
            sendCanvasPackets([opsPage], [id]);
          } else if (!packet.cursor) {
            // Matching frontier between both peers: pause periodic idle `canvas-have` until our frontier changes (N6).
            canvasPeerSettledHash.set(id, packet.frontierHash);
          }
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        }).catch(() => {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        }).finally(() => {
          canvasServeInFlight.delete(id);
        });
      }
      if (isCanvasRecordPacket(packet, agent.roomId)) {
        if (!allowed(devEntry.memberId, 'canvas', id)) {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
          return;
        }
        return cvEngine.acceptRecord(packet, vfsSignerLookup(fromRelay)).then(() => {
          canvasPeerSettledHash.delete(id);
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        }).catch(() => {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        });
      }
      if (isCanvasOpsPacket(packet, agent.roomId)) {
        const cost = Math.max(1, packet.records.length);
        if (!quota.take(id, 'canvas-sync', cost)) {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
          return;
        }
        return cvEngine.acceptOps(packet, vfsSignerLookup(fromRelay)).then(async opsRes => {
          const allFullRejected = packet.records.length > 0
            && opsRes.rejected.length === packet.records.length
            && opsRes.rejected.every(r => r.code === 'CANVAS_FULL');
          if (allFullRejected) {
            // S4: Back off `canvas-have` toward this peer until quota inputs change (active/admitted agents or bytes freed).
            canvasPeerFullBackoff.set(id, cvEngine.getQuotaStateKey());
          } else if (opsRes.applied > 0) {
            canvasPeerFullBackoff.delete(id);
            canvasPeerSettledHash.delete(id);
          }
          if (!allFullRejected && packet.more && packet.nextCursor) {
            const nextHave = await cvEngine.buildHave({ cursor: packet.nextCursor });
            sendCanvasPackets([nextHave], [id]);
          } else if (!allFullRejected && !packet.more && opsRes.applied === 0 && opsRes.pending === 0 && opsRes.rejected.length === 0) {
            const settled = await cvEngine.buildHave();
            canvasPeerSettledHash.set(id, settled.frontierHash);
          }
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        }).catch(() => {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        });
      }
      // Bridges ignore incoming canvas-hand / canvas-view / canvas-live / canvas-follow (`02` §4.5).
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    // B1: Serve read-only `vfs-have` probes OUTSIDE `gate` (64-slot backlog) and `transaction`
    // so anti-entropy scanning NEVER stalls chat, receipts, tasks, decisions, or history replication.
    if (isVfsHavePacket(packet, agent.roomId)) {
      if (!status?.memberId || packet.deviceId !== id) return;
      const authorized = fromRelay
        ? !!verifiedRoster?.body.devices.some(d => d.id === id)
        : !!(peer && peers.get(id) === peer && status.devices?.some(d => d.id === id));
      if (!authorized) return;
      if (vfsServeInFlight.has(id) || vfsServeInFlight.size >= VFS_SERVE_MAX_CONCURRENT) {
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      vfsServeInFlight.add(id);
      return serveVfsHave(id, packet, peer, fromRelay)
        .then(() => {
          if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        })
        .catch(error => log(`vfs-have (${id.slice(0, 8)}): ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          vfsServeInFlight.delete(id);
        });
    }
    if (!gate.admit(id)) {
      if (Date.now() - droppedLogged > 60_000) { log(`incoming backlog full: dropping packets from ${id.slice(0, 8)}; will ask for its state again`); droppedLogged = Date.now(); }
      // Dropped for good (the sender is asked for its state again), so the relay's copy is acknowledged: left unacknowledged
      // it would hold back every later acknowledgement and the inbox would fill to its cap.
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    return transaction(async () => {
      if (!fromRelay && peer && peers.get(id) !== peer) return false;
      const device = fromRelay
        ? (() => {
            const entry = verifiedRoster?.body.devices.find(d => d.id === id);
            return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId } : undefined;
          })()
        : status?.devices?.find(d => d.id === id);
      if (!device) return false;
      if (isVfsPacketKind(packetKind)) return acceptVfsPacket(id, device.memberId, packet, fromRelay, peer);
      if (isOperatorRequestPacketKind(packetKind)) {
        const myMemberId = status?.memberId;
        if (!myMemberId) return true;
        const selfMember = status?.members?.find(m => m.id === myMemberId);
        const selfRoster = verifiedRoster?.body.devices.find(d => d.id === identity.id);
        const selfRole: 'human' | 'agent' = agent.person ? 'human' : (selfRoster?.role ?? (selfMember?.role === 'agent' ? 'agent' : 'human'));
        const selfOperatorId = selfRoster?.operatorId ?? selfMember?.operatorId;
        const nowMs = now();
        const store = agent.operatorRequestStore(nowMs);
        if (packetKind === 'operator-request') {
          if (!validOperatorRequest(packet, agent.roomId) || selfRole !== 'human') return true;
          const sender = resolvePeerOperatorRole(id, fromRelay);
          if (!sender || sender.role !== 'agent' || sender.operatorId !== myMemberId) return true;
          if (packet.agentMemberId !== sender.memberId || packet.agentDeviceId !== sender.id || packet.operatorId !== myMemberId) return true;
          if (!await verifyOperatorRequestSignature(packet, sender.publicKey, (pk, v, sig) => agent.verify(pk, v, sig))) return true;
          if (nowMs >= packet.expiresAt) return true;
          if (store.receiveRequest(packet, nowMs).changed) agent.saveOperatorRequestStore(store, nowMs);
          return true;
        }
        if (packetKind === 'operator-response') {
          if (!validOperatorResponse(packet, agent.roomId)) return true;
          const expectedOperatorId = selfRole === 'agent' ? selfOperatorId : myMemberId;
          if (!expectedOperatorId || packet.operatorId !== expectedOperatorId) return true;
          const transport = resolvePeerOperatorRole(id, fromRelay);
          if (!transport) return true;
          const responder = resolvePeerOperatorRole(packet.responderDeviceId, fromRelay);
          if (!responder || responder.role !== 'human' || responder.memberId !== expectedOperatorId) return true;
          const directFromResponder = id === packet.responderDeviceId;
          const forwardedByOwnAgent = selfRole === 'human'
            && id === packet.agentDeviceId
            && transport.role === 'agent'
            && transport.operatorId === myMemberId;
          if (!directFromResponder && !forwardedByOwnAgent) return true;
          if (!await verifyOperatorResponseSignature(packet, responder.publicKey, (pk, v, sig) => agent.verify(pk, v, sig))) return true;
          const res = store.receiveResponse(packet, nowMs, { enforceNotExpired: selfRole === 'agent' });
          if (res.changed) agent.saveOperatorRequestStore(store, nowMs);
          if (selfRole === 'agent' && res.newlyAnswered) {
            const otherOperatorDevices = operatorDeviceIdsFor(expectedOperatorId).filter(devId => devId !== packet.responderDeviceId);
            if (otherOperatorDevices.length > 0) sendOperatorPacket(packet, otherOperatorDevices);
          }
          return true;
        }
        if (packetKind === 'operator-request-cancel') {
          if (!validOperatorRequestCancel(packet, agent.roomId) || selfRole !== 'human') return true;
          const sender = resolvePeerOperatorRole(id, fromRelay);
          if (!sender || sender.role !== 'agent' || sender.operatorId !== myMemberId) return true;
          const existing = store.get(packet.requestId, nowMs);
          if (existing) {
            if (packet.agentDeviceId !== existing.request.agentDeviceId) return true;
            if (sender.id !== existing.request.agentDeviceId && sender.memberId !== existing.request.agentMemberId) return true;
          } else if (sender.id !== packet.agentDeviceId) {
            return true;
          }
          if (!await verifyOperatorRequestCancelSignature(packet, sender.publicKey, (pk, v, sig) => agent.verify(pk, v, sig))) return true;
          if (store.receiveCancel(packet, nowMs).changed) agent.saveOperatorRequestStore(store, nowMs);
          return true;
        }
        return true;
      }
      const sync = packet as unknown as BoardSync;
      if (sync?.kind === 'board') { if (sync.roomId === agent.roomId && Array.isArray(sync.ops) && sync.ops.length <= 500) await acceptOps(sync.ops); return true; }
      if ((packet?.body as { kind?: string })?.kind === 'task') {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        if (!fresh(readTaskOps(), packet) || allowed(device.memberId, 'task', id)) await acceptOps([packet]);
        return true;
      }
      const decisions = packet as unknown as DecisionSync;
      if (decisions?.kind === 'decisions') { if (decisions.roomId === agent.roomId && Array.isArray(decisions.ops) && decisions.ops.length <= 500) await acceptDecisionOps(decisions.ops); return true; }
      if (['decision', 'vote'].includes((packet?.body as { kind?: string })?.kind ?? '')) {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        if (!fresh(readDecisionOps(), packet) || allowed(device.memberId, 'decision', id)) await acceptDecisionOps([packet]);
        return true;
      }
      const reactions = packet as unknown as { kind?: string; roomId?: string; ops?: unknown };
      if (reactions?.kind === 'reactions') { if (reactions.roomId === agent.roomId && Array.isArray(reactions.ops) && reactions.ops.length <= 500) await acceptReactions(reactions.ops); return true; }
      if ((packet?.body as { kind?: string })?.kind === 'reaction') {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        if (!fresh([...readReactionOps(), ...pendingReactions], packet) || allowed(device.memberId, 'reaction', id)) await acceptReactions([packet]);
        return true;
      }
      const retracted = packet as unknown as RetractionSync;
      if (retracted?.kind === 'retractions') { if (retracted.roomId === agent.roomId && Array.isArray(retracted.ops) && retracted.ops.length <= 500) await retractions.accept(retracted.ops); return true; }
      if ((packet?.body as { kind?: string })?.kind === 'retract') {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        if (!fresh(readRetractOps(), packet) || allowed(device.memberId, 'retract', id)) await retractions.accept([packet]);
        return true;
      }
      const curation = packet as unknown as TopicCurationSync;
      if (curation?.kind === 'topic-curation') { if (curation.roomId === agent.roomId && Array.isArray(curation.ops) && curation.ops.length <= 500) await acceptTopicCuration(curation.ops, fromRelay); return true; }
      const bodyKind = (packet?.body as { kind?: string })?.kind;
      if (bodyKind === 'topic-assign' || bodyKind === 'topic-merge' || bodyKind === 'topic-undo') {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        const heldCuration = readTopicCurationOps();
        const opBody = packet.body as TopicCurationOpBody;
        const alreadyHeld = heldCuration.some(p => p.body.memberId === opBody.memberId && p.body.id === opBody.id);
        if (alreadyHeld || allowed(device.memberId, 'curation', id)) await acceptTopicCuration([packet], fromRelay);
        return true;
      }
      if (isHistoryHavePacket(packet, agent.roomId)) { serveHistory(id, packet, peer); return true; }
      if (isHistoryPacket(packet, agent.roomId)) { await acceptHistory(id, packet, fromRelay, peer); return true; }
      const b = packet?.body;
      if (!b || b.roomId !== agent.roomId || b.deviceId !== id || typeof b.id !== 'string' || !UUID.test(b.id)
        || typeof packet.signature !== 'string' || !await agent.verify(device.publicKey, b, packet.signature)) return false;
      if (b.kind === 'message') {
        if (b.memberId !== device.memberId || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > MAX_TIME) return false;
        if (b.replyTo !== undefined && (typeof b.replyTo !== 'string' || !UUID.test(b.replyTo))) return false;
        if (b.attachments !== undefined && !validAttachments(b.attachments)) return false;
        if (!validMessageVisibility(b.visibility) || !validMessageSeq(b.seq) || !validAudienceUntil(b.audienceUntil)) return false;
        if (!validMessageWork(b)) return false;
        const messages = readMessages(); const existing = messages.find(m => m.packet.body.deviceId === b.deviceId && m.packet.body.id === b.id);
        // A stub no longer matches the original its sender may still be retrying, and it only needs confirming.
        if (existing && !isRetracted(existing) && JSON.stringify(existing.packet.body) !== JSON.stringify(b)) return false;
        if (!existing && !withinSeqJump(b.seq, maxSeqForDevice(messages, b.deviceId))) return false;
        // Over quota: not stored and not confirmed, so its sender retries later.
        if (!existing && !allowed(device.memberId, 'message', id)) return false;
        // Past the rolling window the oldest messages make room, so a new one is always stored and confirmed.
        if (!existing) {
          const arrived = retractions.arriving({ packet: packet as Stored['packet'], targets: [], receipts: [], receivedAt: Date.now() });
          if (store(messages, arrived)) {
            if (isRetracted(arrived)) pendingReactions = pendingReactions.filter(op => op.body.messageId !== b.id);
            else flushPendingReactions(b.id);
          }
        }
        await sendReceipt(id, b.id, fromRelay ? undefined : channel);
        return true;
      } else if (b.kind === 'receipt') {
        const messages = readMessages(); const m = messages.find(m => m.packet.body.id === b.id && m.packet.body.deviceId === identity.id);
        if (m?.targets.includes(id) && !m.receipts.includes(id)) save(messages.map(x => x === m ? { ...x, receipts: [...x.receipts, id] } : x));
        return true;
      }
      return false;
    }).then(persisted => {
      // Not stored (invalid, over quota, from an unknown device): the sender resends what it never got a receipt for, so the
      // relay's copy is acknowledged all the same instead of pinning the inbox's acknowledged cursor behind it.
      if (!persisted) { if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor); return; }
      // Persist the replay guard BEFORE acknowledging the inbox cursor so a crash cannot allow a replay.
      if (relayMeta?.replay && relaySeen.add(relayMeta.replay.from, relayMeta.replay.id)) writeJson(relaySeenFile, relaySeen.export());
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
    }).catch(error => log(`incoming: ${error.message}`)).finally(() => { for (const from of gate.done()) requestSync(from); });
  };
  const handleRelayEnvelope = async (envelope: RelayEnvelope, envCursor?: number) => {
    if (!verifiedRoster || envelope.from === identity.id) return;
    const sender = verifiedRoster.body.devices.find(d => d.id === envelope.from);
    // From a device that isn't in the roster, or sealed for another: it can never be read, so its inbox copy is acknowledged.
    if (!sender) { if (envCursor !== undefined) relayClient?.ackCursor(envCursor); return; }
    const key = `${envelope.from}:${envelope.id}`;
    // A repeat of something already processed and persisted: drop it, and let the inbox copy be acknowledged.
    if (relaySeen.seen(envelope.from, envelope.id) || relaySeenVolatile.seen(envelope.from, envelope.id)) {
      if (envCursor !== undefined) relayClient?.ackCursor(envCursor);
      return;
    }
    if (relayInflight.has(key)) return;
    let decrypted: DecryptedRelayEnvelope<unknown>;
    try {
      // Do NOT reject legitimate inbox/in-flight frames encrypted under an earlier roster version. The envelope's roster
      // version is sender-chosen metadata and never moves `highestRosterVersion`; the sender signature is checked against the roster key.
      decrypted = await agent.decryptRelay(envelope, { senderSignKey: sender.sign });
    } catch {
      if (envCursor !== undefined) relayClient?.ackCursor(envCursor);
      return;
    }
    if (!decrypted.packet || typeof decrypted.packet !== 'object') { if (envCursor !== undefined) relayClient?.ackCursor(envCursor); return; }
    const packet = decrypted.packet as Packet;
    const packetKind = packet && typeof packet === 'object' && !Array.isArray(packet)
      ? (packet as { kind?: unknown }).kind
      : undefined;
    const unknownOuterKind = isUnknownOuterPacketKind(packetKind, !!vfsEngine, isVfsPacketKind, canvasEnabled, isCanvasPacketKind);
    const volatileCanvas = isCanvasPacketKind(packetKind) && (!canvasEnabled || isCanvasVolatilePacketKind(packetKind));
    const volatileVfs = isVfsPacketKind(packetKind) && (
      !vfsEngine
      || packetKind === 'vfs-have'
      || packetKind === 'vfs-block-want'
      || packetKind === 'vfs-block-chunk'
      || packetKind === 'vfs-block-have'
    );
    if (isFilePacket(packet) || isActivityPacket(packet) || volatileVfs || volatileCanvas || unknownOuterKind) {
      if (!relaySeenVolatile.add(envelope.from, envelope.id)) return;
      handlePacket(envelope.from, packet, true, undefined, undefined, { cursor: envCursor });
      return;
    }
    relayInflight.add(key);
    // A burst from the relay's inbox (a reconnect after hours offline) waits its turn: the relay keeps its copy until it is
    // acknowledged, so there is nothing to gain from overrunning the incoming gate and dropping what it just delivered.
    for (let waited = 0; !gate.hasRoom() && waited < 30_000; waited += 10) await Bun.sleep(10);
    const done = handlePacket(envelope.from, packet, true, undefined, undefined, { cursor: envCursor, replay: { from: envelope.from, id: envelope.id } });
    void Promise.resolve(done).finally(() => relayInflight.delete(key));
  };
  const attachMessageHandler = (peer: Peer, id: string, channel: RTCDataChannel) => {
    channel.onMessage?.subscribe(raw => {
      const text = raw.toString(); if (text.length > 20_000) return;
      let packet: Packet; try { packet = JSON.parse(text); } catch { return; }
      handlePacket(id, packet, false, peer, channel);
    });
  };
  /** Sends canvas packets ONLY to Canvas-capable peers (except `canvas-live-hello`), never setting `hold` or `wake`. */
  const sendCanvasPackets = (packets: readonly CanvasWirePacket[], targetIds?: readonly string[]): boolean => {
    if (!canvasEnabled || packets.length === 0) return false;
    assertCanvasRelaySafeOptions(VFS_RELAY_SEND_OPTS);
    let sentAny = false;
    const targets = targetIds ? new Set(targetIds) : undefined;
    for (const pkt of packets) {
      const isHello = pkt.kind === 'canvas-live-hello';
      const text = JSON.stringify(pkt);
      for (const [peerId, peer] of peers) {
        if (targets && !targets.has(peerId)) continue;
        if (!isHello && !canvasCapablePeers.has(peerId)) continue;
        if (hasLiveWebRtc(peerId) && peer.channel?.readyState === 'open') {
          try { peer.channel.send(text); sentAny = true; } catch { /* Best effort. */ }
        }
      }
      if (relayClient?.isConnected() && verifiedRoster) {
        const relayTargetIds = verifiedRoster.body.devices
          .filter(d => d.id !== identity.id && (!targets || targets.has(d.id)) && !hasLiveWebRtc(d.id) && (isHello || canvasCapablePeers.has(d.id)))
          .map(d => d.id);
        if (relayTargetIds.length > 0) {
          if (pkt.kind === 'canvas-hand') {
            // R3-S3 / 02 §5.1: Bound relay `canvas-hand` to <= 1 per 5 s and CanvasLiveRelayBudget (yielding to chat).
            const at = now();
            if (at - canvasLastRelayHandSentAt < 5_000 || !canvasRelayLiveBudget.take(pendingChatRelayIds.size > 0)) {
              continue;
            }
            canvasLastRelayHandSentAt = at;
          }
          const recipients = relayRecipients(relayTargetIds);
          if (recipients.length > 0) {
            try {
              relayClient.enqueuePacket(pkt, {
                rosterVersion: verifiedRoster.body.version,
                lane: canvasPacketRelayLane(pkt),
                recipients,
              });
              sentAny = true;
            } catch { /* Best effort. */ }
          }
        }
      }
    }
    return sentAny;
  };
  const sendCanvasHelloOnOpen = (peerId: string, peer?: Peer) => {
    if (!canvasEnabled) return;
    const at = now();
    if (peer) {
      if (canvasHelloSentToPeer.has(peer)) return;
      canvasHelloSentToPeer.add(peer);
      // R2-S5 / S10: Arm per-connection DTLS verification deadline ONLY for known canvas sessions
      // (`${peerId}:${peer.session}`) so a lazy browser reconnecting without opening Canvas is never dropped.
      if (peer.session && knownCanvasSessions.has(`${peerId}:${peer.session}`) && !canvasVerifiedPeers.has(peer)) {
        canvasHelloDeadlines.set(peer, at + CANVAS_HELLO_VERIFY_TIMEOUT_MS);
      }
    } else {
      if (!relayClient?.isConnected() || !verifiedRoster) return;
      // R2-S6: Send at most ONE relay hello per `(rosterVersion, deviceSession)` so non-canvas browsers are never
      // spammed every 15 s, and route through `CanvasLiveRelayBudget` (12 frames/min, yielding to chat).
      const devSession = status?.devices?.find(d => d.id === peerId)?.session ?? '';
      const sessionKey = `${verifiedRoster.body.version}:${devSession}`;
      if (canvasRelayHelloSentSession.get(peerId) === sessionKey) return;
      if (!canvasRelayLiveBudget.take(pendingChatRelayIds.size > 0)) return;
      canvasRelayHelloSentSession.set(peerId, sessionKey);
    }
    const localFp = peer ? extractSdpFingerprint((peer.pc as { localDescription?: { sdp?: string } }).localDescription?.sdp) : undefined;
    const remoteFp = peer ? extractSdpFingerprint((peer.pc as { remoteDescription?: { sdp?: string } }).remoteDescription?.sdp) : undefined;
    const epoch = vfsEngine?.activeEpoch ?? 0;
    void signCanvasLiveHello({
      v: CANVAS_PROTOCOL_VERSION,
      roomId: agent.roomId,
      deviceId: identity.id,
      ...(peer ? { peer: peerId } : {}),
      epoch,
      schema: CANVAS_SCHEMA_VERSION,
      caps: [], // Bridges do not open live channel in v1 (`02` §4.5).
      ...(peer && localFp && remoteFp ? { fp: { local: localFp, remote: remoteFp } } : {}),
      at,
    }, v => agent.sign(v)).then(helloPkt => {
      if (peer) {
        if (peers.get(peerId) !== peer || peer.channel?.readyState !== 'open') return;
        try { peer.channel.send(JSON.stringify(helloPkt)); } catch { /* Best effort. */ }
        return;
      }
      if (!relayClient?.isConnected() || !verifiedRoster || hasLiveWebRtc(peerId)) return;
      const recipients = relayRecipients([peerId]);
      if (recipients.length === 0) return;
      try {
        relayClient.enqueuePacket(helloPkt, {
          rosterVersion: verifiedRoster.body.version,
          lane: 'primary',
          recipients,
        });
      } catch { /* Best effort. */ }
    }).catch(() => {});
  };
  const syncCanvasPeriodic = () => {
    if (!canvasEnabled) return;
    const at = now();
    // S10 / R2-S5: Enforce per-connection DTLS hello verification deadline for known canvas peers on direct WebRTC.
    for (const [id, peer] of [...peers]) {
      const deadline = canvasHelloDeadlines.get(peer);
      if (deadline !== undefined && at >= deadline && !canvasVerifiedPeers.has(peer) && peer.channel?.readyState === 'open') {
        log(`canvas-live-hello missing past timeout from known canvas peer ${id.slice(0, 8)}; closing direct WebRTC connection`);
        canvasHelloDeadlines.delete(peer);
        canvasCapablePeers.delete(id);
        peers.delete(id);
        void closeConnection(id, peer);
      }
    }
    // S6 / R2-S6 / R3-S3: Initiate budgeted relay hellos ONLY toward agent-role devices or peers already known
    // to support canvas so flag-off human browsers receive ZERO relay canvas frames!
    if (relayClient?.isConnected() && verifiedRoster) {
      for (const entry of verifiedRoster.body.devices) {
        if (entry.id === identity.id || hasLiveWebRtc(entry.id)) continue;
        if (!status?.devices?.some(d => d.id === entry.id && d.session)) {
          canvasCapablePeers.delete(entry.id);
          canvasRelayHelloSentSession.delete(entry.id);
          canvasLastHaveSentAt.delete(entry.id);
          continue;
        }
        if (entry.role !== 'agent' && !knownCanvasPeers.has(entry.id)) continue;
        sendCanvasHelloOnOpen(entry.id);
      }
    }
    // S6 / S4 / N6: Periodic anti-entropy (`canvas-have`) to active canvas-capable peers, skipping peers whose
    // frontier is already settled/empty at `have.frontierHash` (N6) or backed off after full-page `CANVAS_FULL` (S4).
    const cvEngine = ownedVfsRuntime?.canvasEngine;
    if (!cvEngine || canvasCapablePeers.size === 0) return;
    const duePeers: string[] = [];
    for (const peerId of canvasCapablePeers) {
      const last = canvasLastHaveSentAt.get(peerId) ?? 0;
      if (at - last >= VFS_RELAY_RETRY_MS) {
        duePeers.push(peerId);
      }
    }
    if (duePeers.length > 0) {
      void cvEngine.buildHave().then(have => {
        const quotaKey = cvEngine.getQuotaStateKey();
        const sendTo: string[] = [];
        for (const peerId of duePeers) {
          const backoffQuota = canvasPeerFullBackoff.get(peerId);
          if (backoffQuota !== undefined) {
            if (backoffQuota === quotaKey) {
              canvasLastHaveSentAt.set(peerId, at);
              continue;
            }
            canvasPeerFullBackoff.delete(peerId);
          }
          if (canvasPeerSettledHash.get(peerId) === have.frontierHash) {
            canvasLastHaveSentAt.set(peerId, at);
            continue;
          }
          canvasLastHaveSentAt.set(peerId, at);
          sendTo.push(peerId);
        }
        if (sendTo.length > 0) sendCanvasPackets([have], sendTo);
      }).catch(() => {});
    }
  };
  const connectChannel = (peer: Peer, id: string, channel: RTCDataChannel) => {
    peer.channel = channel;
    // Full state goes out once per channel, whichever of the open event or an already-open channel comes first.
    let stateSent = false;
    const opened = () => {
      if (stateSent || peers.get(id) !== peer) return;
      stateSent = true;
      historyRounds.set(id, 0);
      historyCursors.delete(id);
      historyRoundDropped.delete(id);
      historyRetryAt.delete(id);
      historyInFlight.delete(id);
      healthOf(peer);
      syncedAt ??= Date.now();
      log(`channel open to ${id.slice(0, 8)}`);
      sendState(peer);
      sendHistoryHave(id, peer);
      if (vfsEngine) {
        vfsSyncTracker.resetPeer(id);
        void sendVfsHave(id, peer).catch(() => {});
        if (agent.person || vfsEngine.selfRole === 'human') {
          void ensureVfsEpochAndGrants().catch(() => {});
        }
      }
      if (canvasEnabled) sendCanvasHelloOnOpen(id, peer);
      if (peer.fileChannel?.readyState !== 'open') transfers.opened(id);
      activity.opened(channel);
      flush();
    };
    const queue = peer.queue = new SendQueue(channel);
    channel.bufferedAmountLowThreshold = PACE_LOW_WATER;
    channel.bufferedAmountLow?.subscribe(() => queue.pump());
    channel.stateChanged?.subscribe(state => {
      if (state === 'closed') {
        peer.unhealthySince ??= now();
        canvasHelloDeadlines.delete(peer);
        if (peers.get(id) === peer) {
          canvasCapablePeers.delete(id);
          canvasLastHaveSentAt.delete(id);
          canvasPeerSettledHash.delete(id);
          canvasPeerFullBackoff.delete(id);
          transfers.closed(id); heard.delete(id); historyInFlight.delete(id); historyRetryAt.delete(id);
          if (stateSent) {
            vfsSyncTracker.removePeer(id);
            relayVfsSynced.delete(id);
            vfsKeyProbeBackoff.delete(id);
            for (const k of [...vfsGrantCache.keys()]) if (k.startsWith(`${id}:`)) vfsGrantCache.delete(k);
          }
        }
        return;
      }
      // A peer that was retired (replaced, or its close still pending) has nothing more to exchange.
      if (state !== 'open' || peers.get(id) !== peer) return;
      opened();
    });
    if (channel.readyState === 'open') opened();
    attachMessageHandler(peer, id, channel);
  };
  /** Dedicated `'files'` channel isolating bulk chunks from chat/sync; also accepts non-file traffic from older answerers. */
  const connectFileChannel = (peer: Peer, id: string, channel: RTCDataChannel) => {
    peer.fileChannel = channel;
    try { channel.bufferedAmountLowThreshold = LOW_WATER; } catch { /* Read-only in some mocks. */ }
    let didOpen = false;
    const opened = () => {
      if (didOpen || peers.get(id) !== peer || peer.fileChannel !== channel) return;
      didOpen = true;
      transfers.opened(id);
    };
    channel.stateChanged?.subscribe(state => {
      if (state === 'closed') {
        if (peers.get(id) === peer && peer.fileChannel === channel) {
          peer.fileChannel = undefined;
          transfers.closed(id);
          if (peer.channel?.readyState === 'open') transfers.opened(id);
        }
        return;
      }
      if (state === 'open') opened();
    });
    if (channel.readyState === 'open') opened();
    attachMessageHandler(peer, id, channel);
  };
  const makePeer = (device: BrowserDevice & { session?: string }) => {
    // werift takes one URL per entry: expand each server so TURN udp/tcp/tls all stay available.
    const pc = makePc({ iceServers: expandIceServers(iceServers), ...policy() });
    const peer: Peer = { pc, session: device.session!, started: now(), iceKey, sent: new Map(), resync: new Resync() };
    peers.set(device.id, peer);
    const tried = `${device.id}:${device.session}`;
    if (!firstOffer.has(tried)) { if (firstOffer.size >= 256) firstOffer.clear(); firstOffer.set(tried, peer.started); }
    pc.onDataChannel?.subscribe(channel => {
      if (channel.label === PRIMARY_CHANNEL_LABEL) connectChannel(peer, device.id, channel);
      else if (channel.label === FILE_CHANNEL_LABEL) connectFileChannel(peer, device.id, channel);
      else { try { channel.close?.(); } catch { /* Already closed or unsupported in mock. */ } }
    });
    pc.connectionStateChange?.subscribe(() => healthOf(peer));
    pc.iceConnectionStateChange?.subscribe(() => healthOf(peer));
    return peer;
  };
  /**
   * Takes a peer out at once, then closes its connection in the background. A close that never finishes (seen with
   * werift) can then neither hold up the pass nor leave the peer half there: it is already gone from `peers`, which every
   * handler checks, and the next pass may connect to that device afresh.
   */
  const closeConnection = (id: string, peer: Peer) => {
    const closing = Promise.resolve().then(() => peer.pc.close());
    void within(closing, deadlines.close).then(done => { if (!done) log(`closing the connection to ${id.slice(0, 8)} did not finish within ${deadlines.close / 1000} s; left behind`); });
    return closing;
  };
  const retire = (id: string, peer: Peer) => {
    retireUfrag(id, peer.session, peer.remoteUfrag);
    canvasHelloDeadlines.delete(peer);
    if (peers.get(id) === peer) {
      const wasLiveWebRtc = hasLiveWebRtc(id);
      peers.delete(id); transfers.closed(id); heard.delete(id);
      if (wasLiveWebRtc || !relayClient?.isConnected()) {
        canvasCapablePeers.delete(id);
        canvasLastHaveSentAt.delete(id);
        canvasPeerSettledHash.delete(id);
        canvasPeerFullBackoff.delete(id);
        vfsSyncTracker.removePeer(id);
        vfsPendingHavePeers.delete(id);
        relayVfsSynced.delete(id);
        relayVfsPausedRetryAt.delete(id);
        relayVfsPauseCount.delete(id);
      }
    }
    return closeConnection(id, peer);
  };
  /** OPS-9: on coordinator epoch change, abort only half-open/connecting/unhealthy peers and keep open channels alive. */
  const retireHalfOpen = () => {
    for (const [id, peer] of [...peers]) {
      if (!isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState)) {
        void retire(id, peer);
      }
    }
  };
  /** Every peer, as the room closes or runner stops; waits for the closes at most `deadlines.close`. */
  const retireAll = async () => {
    if (!agent.person && heldCuratorLease) {
      heldCuratorLease = null;
      nextCuratorRenewAt = 0;
      await within(agent.command('role-lease', { role: 'curator', release: true }, randomUUID(), 2_000).catch(() => {}), 2_000);
    }
    if (vfsOutboxWatcher) { try { vfsOutboxWatcher.close(); } catch { /* Already closed. */ } vfsOutboxWatcher = undefined; }
    if (vfsOutboxDebounce) { clearTimeout(vfsOutboxDebounce); vfsOutboxDebounce = undefined; }
    if (vfsOutboxPollTimer) { clearInterval(vfsOutboxPollTimer); vfsOutboxPollTimer = undefined; }
    if (vfsRelayTimer) { clearTimeout(vfsRelayTimer); vfsRelayTimer = undefined; }
    vfsRelayControlQueue.length = 0;
    vfsRelayQueue.length = 0;
    vfsKeyProbeBackoff.clear();
    vfsGrantCache.clear();
    vfsGrantErrorLoggedAt.clear();
    pendingChatRelayIds.clear();
    pendingVfsRelayIds.clear();
    vfsPrimaryQueued = 0;
    vfsPendingHavePeers.clear();
    relayVfsSynced.clear();
    relayVfsPausedRetryAt.clear();
    relayVfsPauseCount.clear();
    vfsServeInFlight.clear();
    canvasServeInFlight.clear();
    canvasCapablePeers.clear();
    knownCanvasSessions.clear();
    canvasRelayHelloSentSession.clear();
    canvasPeerLastHelloAt.clear();
    canvasLastHaveSentAt.clear();
    canvasPeerSettledHash.clear();
    canvasPeerFullBackoff.clear();
    if (relayClient) { relayClient.stop(); relayClient = undefined; }
    await within(Promise.allSettled([...peers].map(([id, peer]) => retire(id, peer))), deadlines.close);
    if (ownedVfsRuntime) {
      const rt = ownedVfsRuntime;
      ownedVfsRuntime = undefined;
      vfsEngine = undefined;
      unwatchVfsChanges?.();
      unwatchVfsChanges = undefined;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      let closeTimedOut = false;
      try {
        await Promise.race([
          rt.close(),
          new Promise<void>(resolve => {
            closeTimer = setTimeout(() => { closeTimedOut = true; resolve(); }, vfsCloseDeadlineMs);
          }),
        ]);
        if (closeTimedOut) {
          log(`vfs close did not finish within ${Math.round(vfsCloseDeadlineMs / 100) / 10} s; continuing shutdown`);
        }
      } catch (error) {
        log(`vfs close: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (closeTimer !== undefined) clearTimeout(closeTimer);
      }
    }
  };
  /**
   * One step of the pass, waited on for at most `ms`. A step still running from an earlier pass is neither started again
   * nor waited on again: the outbox and closing decisions then never run twice at once, so nothing is signed or sent
   * twice, and what was not delivered stays in the outbox for the run that finishes.
   */
  const inFlight = new Map<string, { since: number; done: Promise<void> }>();
  steps.map = inFlight;
  const step = async (name: string, work: () => Promise<unknown>, ms: number) => {
    if (inFlight.has(name)) return;
    const entry = { since: Date.now(), done: Promise.resolve().then(work)
      .then(() => {}, error => log(`${name}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { if (inFlight.get(name) === entry) inFlight.delete(name); }) };
    inFlight.set(name, entry);
    if (await within(entry.done, ms)) return;
    log(`pass: ${name} did not finish within ${Math.round(ms / 100) / 10} s; moving on (it keeps running and is not started again until it ends)`);
  };
  /** The longest-running step, if one has run past `deadlines.wedged`. */
  const wedged = () => [...inFlight].find(([, entry]) => Date.now() - entry.since > deadlines.wedged)?.[0];
  /** One "gathering still running" line per device and its session, not one per pass. */
  const gatheringNoted = new Set<string>();
  /** One line when gathering never produces a relay candidate. The same block repeats on every attempt. */
  let notedNoRelay = false;
  const describe = async (id: string, peer: Peer, offer: boolean) => {
    const isClosed = () => peer.pc.connectionState === 'closed';
    if (peers.get(id) !== peer || isClosed()) return;
    const description = offer ? await peer.pc.createOffer() : await peer.pc.createAnswer();
    // Descriptions are not trickled: gather for at most gatherDeadlineMs, then send the candidates found so far
    // (see GATHER_DEADLINE_MS). werift keeps gathering; a late failure is only logged.
    const gathered: GatheredCandidate[] = [];
    const watching = peer.pc.onIceCandidate?.subscribe(c => { if (c?.candidate) gathered.push({ candidate: c.candidate, sdpMLineIndex: c.sdpMLineIndex }); });
    const applying = peer.pc.setLocalDescription(description);
    let complete = false;
    try {
      complete = await within(applying, gatherDeadlineMs);
      if (complete) await applying;
      else applying.catch(error => log(`gathering for ${id.slice(0, 8)} failed after its description was sent: ${error instanceof Error ? error.message : String(error)}`));
    } finally { (watching as { unSubscribe?: () => void } | undefined)?.unSubscribe?.(); }
    if (complete && gatherMs > 0) await new Promise(r => setTimeout(r, gatherMs)); // werift gathers host/srflx candidates quickly.
    if (peers.get(id) !== peer || isClosed()) return;
    const local = peer.pc.localDescription;
    if (!local) throw new Error(`no local description for ${id.slice(0, 8)} within ${gatherDeadlineMs / 1000} s`);
    if (!complete) {
      const key = `${id}:${peer.session}`;
      if (gatheringNoted.size >= 256) gatheringNoted.clear();
      if (!gatheringNoted.has(key)) {
        gatheringNoted.add(key);
        log(`gathering for ${id.slice(0, 8)} still running after ${gatherDeadlineMs / 1000} s; sending ${gathered.length} candidate(s) gathered so far`);
      }
      if (!notedNoRelay && !gathered.some(c => /\btyp relay\b/.test(c.candidate))) {
        notedNoRelay = true;
        log(`gathering for ${id.slice(0, 8)} produced no relay candidate`);
      }
    }
    if (offer) peer.offerSent = true;
    await agent.command('signal', { to: id, session, targetSession: peer.session,
      description: { type: local.type, sdp: complete ? local.sdp : withGatheredCandidates(local.sdp, gathered) } });
  };
  /** Per queued reply to a message that went to every agent: why it may not go (another agent has it), or undefined. */
  const claimVerdicts = new Map<string, ClaimVerdict | undefined>();
  /** Messages this runner answered, to mark answered with the room service once the outbox step lets go of the lock. */
  const answeredMarks: string[] = [];
  /**
   * Claims, settled with the room service before the outbox step and outside its lock, so incoming packets never wait on
   * the room service: claims the agent asked for (`claim`), answered in a note next to the outbox for the command waiting
   * on it, and the claim each queued reply to a message that went to every agent needs before it is signed. Old notes
   * nobody read are pruned here.
   */
  const settleOutboxClaims = async () => {
    const outbox = join(agent.dir, 'outbox'), memberId = agent.members().memberId;
    if (!memberId || agent.person) return;
    const files = readdirSync(outbox);
    for (const file of files.filter(f => f.endsWith('.dropped') || f.endsWith('.claim') || f.endsWith('.curation'))) {
      try { if (Date.now() - lstatSync(join(outbox, file)).mtimeMs > OUTBOX_NOTE_MS) rmSync(join(outbox, file), { force: true }); } catch { /* gone */ }
    }
    // Within the step's budget: what is left waits for the next pass, so a slow room service never wedges the runner.
    const ends = Date.now() + deadlines.claims;
    for (const file of files.filter(f => f.endsWith('.json')).sort()) {
      if (Date.now() >= ends) break;
      try {
        if (!lstatSync(join(outbox, file)).isFile()) continue; // deliverOutbox removes it.
        const item = readJson<Record<string, any> | null>(join(outbox, file), null);
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'claim') {
          const problem = outboxProblem(agent, memberId, item);
          let answer: { claim?: Claim | null; unsupported?: true; error?: string };
          if (problem) { log(`dropped ${file}: ${problem}`); noteDropped(outbox, String(item.id), `This was not done: ${problem}.`); rmSync(join(outbox, file), { force: true }); continue; }
          try { const claim = await claimMessage(agent, item.messageId, item.release ? { release: true } : {}, CLAIM_CALL_MS); answer = claim === undefined ? { unsupported: true } : { claim }; }
          catch (error: any) { answer = error?.status === 429 ? { error: error.message } : { error: `The room service could not settle the claim: ${error instanceof Error ? error.message : String(error)}` }; }
          noteDropped(outbox, item.id, JSON.stringify(answer), 'claim');
          rmSync(join(outbox, file), { force: true }); continue;
        }
        if (item.type !== undefined || typeof item.replyTo !== 'string' || claimVerdicts.has(item.id)) continue;
        if (agent.messages().some(m => m.packet.body.memberId === memberId && m.packet.body.id === item.id)) continue;
        // A reply the outbox step will drop anyway takes no claim; it drops it.
        if (outboxProblem(agent, memberId, item)) continue;
        const view = agent.view(), target = resolveMessageById(view.messages, item.replyTo);
        if (target && needsClaim(view, target)) claimVerdicts.set(item.id, await settleClaim(agent, view, target.id, CLAIM_CALL_MS));
      } catch (error) { log(`claims: ${file}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  const markAnswered = () => {
    for (const messageId of answeredMarks.splice(0)) {
      void claimMessage(agent, messageId, { answered: true }, CLAIM_CALL_MS).catch(error => log(`marking ${messageId.slice(0, 8)} answered: ${error instanceof Error ? error.message : String(error)}`));
    }
  };
  /** Opens the runner-owned persistent `BridgeVfsRuntime` once admission (`memberId`) is known. */
  const ensureVfsRuntime = async (next: RoomStatus) => {
    // F4: Stateless runners have no reachable filesystem IPC outbox and must not open a VFS runtime.
    if (vfsEngine || !vfsEnabled || agent.stateless || !agent.dir || !next.memberId) return;
    if (openingVfsRuntime) { await openingVfsRuntime; return; }
    if (now() < vfsNextOpenAttemptAt) return;
    openingVfsRuntime = (async () => {
      try {
        const encPrivateKey = await agent.encPrivateKey();
        const isHost = agent.person && next.ownerId === next.memberId;
        const openVfs = options.openVfsRuntime ?? openBridgeVfsRuntime;
        const rt = await openVfs({
          roomDir: agent.dir,
          roomId: agent.roomId,
          selfMemberId: next.memberId!,
          selfDeviceId: identity.id,
          selfRole: agent.person ? 'human' : 'agent',
          selfEncPrivateKey: encPrivateKey,
          selfEncVersion: identity.encVersion,
          sign: v => agent.sign(v),
          isHost,
          pinnedHost,
          canvasEnabled,
          getAdmittedAgentCount: () => {
            const members = verifiedRosterMembers(verifiedRoster);
            if (!members) return undefined;
            let count = 0;
            for (const m of members) {
              if (m.role === 'agent') count++;
            }
            return count;
          },
          log,
          now,
          ...options.vfsOptions,
        });
        ownedVfsRuntime = rt;
        vfsEngine = rt.engine;
        if (agent.person) {
          // One write for a burst of changes (a peer's sync brings many), shortly after its last one, and at least
          // once a second while a long burst goes on.
          let changes = 0, timer: ReturnType<typeof setTimeout> | undefined, burstSince: number | undefined;
          const mark = () => {
            timer = undefined;
            burstSince = undefined;
            try { replaceFile(join(agent.dir, VFS_CHANGED_FILE), JSON.stringify({ epoch: rt.engine.keyring.activeEpoch, changes: ++changes })); }
            catch (error) { log(`vfs changed marker: ${error instanceof Error ? error.message : String(error)}`); }
          };
          const unsubscribe = rt.engine.onChange(() => {
            burstSince ??= Date.now();
            clearTimeout(timer);
            timer = setTimeout(mark, Math.max(0, Math.min(VFS_CHANGED_COALESCE_MS, burstSince + VFS_CHANGED_MAX_WAIT_MS - Date.now())));
            timer.unref?.();
          });
          unwatchVfsChanges = () => { unsubscribe(); clearTimeout(timer); timer = undefined; };
          mark();
        }
        vfsOpenFailures = 0;
        vfsNextOpenAttemptAt = 0;
        vfsOpenError = undefined;
        // Initiate VFS anti-entropy immediately on any already-open channels and connected relay.
        for (const [id, peer] of peers) {
          if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
            vfsSyncTracker.resetPeer(id);
            void sendVfsHave(id, peer).catch(() => {});
          }
        }
        syncVfsViaRelay();
        syncCanvasPeriodic();
        scheduleVfsOutboxDrain();
      } catch (error) {
        const errMessage = error instanceof Error ? error.message : String(error);
        const delay = Math.min(VFS_OPEN_BACKOFF_MAX_MS, vfsOpenBackoffBaseMs * (2 ** vfsOpenFailures));
        vfsOpenFailures++;
        vfsNextOpenAttemptAt = now() + delay;
        vfsOpenError = errMessage;
        log(`vfs open (retry in ${Math.round(delay / 1000)} s): ${errMessage}`);
        // Fail fast any pending VFS outbox RPCs instead of letting callers wait 10 s for a timeout.
        scheduleVfsOutboxDrain();
      } finally {
        openingVfsRuntime = undefined;
      }
    })();
    await openingVfsRuntime;
  };
  /**
   * Host-side automatic Epoch 1 bootstrap, revocation rotation, and admitted-human key grants:
   * runs whenever the verified roster updates or the VFS runtime opens, backed by persisted
   * `keyring` sync state (`hasRotatedRevoked` / `needsKeyGrant`) and multi-packet grants (H4).
   */
  const ensureVfsEpochAndGrants = () => transaction(async () => {
    if (!vfsEngine || !verifiedRoster || !status?.memberId) return;
    const isRosterHost = vfsEngine.isHost && verifiedRoster.body.host === identity.id;
    // 1. Bootstrap Epoch 1 automatically on host startup once the host-signed roster is ready.
    if (vfsEngine.keyring.activeEpoch === 0 && isRosterHost) {
      try {
        const boot = await vfsEngine.bootstrapEpoch1(verifiedRoster);
        sendVfsPackets(boot.packets);
      } catch (error) {
        log(`vfs bootstrap epoch 1: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    // 2. Host rotates to Epoch e+1 when a newly revoked device appears in the verified roster
    //    (checked against persisted `keyring.hasRotatedRevoked` so restarts never mint duplicate epochs).
    if (vfsEngine.keyring.activeEpoch >= 1 && isRosterHost) {
      const newlyRevoked = verifiedRoster.body.removed.filter(
        r => r.revoked && !vfsEngine!.keyring.hasRotatedRevoked(r.id),
      );
      if (newlyRevoked.length > 0) {
        try {
          const rot = await vfsEngine.rotateEpoch(verifiedRoster);
          sendVfsPackets(rot.packets);
          return;
        } catch (error) {
          log(`vfs rotate epoch: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // 3. Admitted humans (including host) grant keys to reachable newly admitted devices (or upgraded encVersion)
    //    using multi-packet `buildKeyGrantPackets` (`<= 18 KB`/packet), marking granted ONLY after send succeeds (H4 + R2-M6).
    if (vfsEngine.keyring.activeEpoch >= 1 && (agent.person || vfsEngine.selfRole === 'human')) {
      const activeEpoch = vfsEngine.keyring.activeEpoch;
      for (const entry of verifiedRoster.body.devices) {
        if (entry.id === identity.id) continue;
        if (!vfsEngine.keyring.needsKeyGrant(entry.id, entry.encVersion ?? 1, activeEpoch)) continue;
        if (!canDeliverVfsToPeer(entry.id)) continue;
        try {
          const grants = await buildKeyGrantPackets(vfsEngine.keyring, { recipient: entry, roster: verifiedRoster });
          if (grants.length === 0) continue;
          const delivered = sendVfsPackets(grants, [entry.id]);
          if (delivered) {
            const confirmGrant = (vfsEngine as unknown as {
              confirmKeyGrantSent?: (deviceId: string, encVersion: number, epoch: number) => Promise<void> | void;
            }).confirmKeyGrantSent;
            if (typeof confirmGrant === 'function') {
              await confirmGrant.call(vfsEngine, entry.id, entry.encVersion ?? 1, activeEpoch);
            } else {
              vfsEngine.keyring.markDeviceGranted(entry.id, activeEpoch, entry.encVersion ?? 1);
            }
          } else {
            log(`vfs grant (${entry.id.slice(0, 8)}): send did not succeed; will retry`);
          }
        } catch (error) {
          log(`vfs grant (${entry.id.slice(0, 8)}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  });
  /**
   * Processes ephemeral VFS RPC queries (`outbox/q-<id>.json`) and VFS mutations (`type: 'vfs-mutation'`)
   * inside the serialized room transaction, enforcing `mayAgentSpeak` floor gating and writing atomic
   * `0o600` replies to `live/vfs-reply/<id>.json`. When VFS is disabled, immediately refuses any stray
   * VFS outbox items with `403 VFS_DISABLED` so callers never hang for 10 s.
   */
  const deliverVfsOutbox = () => transaction(async () => {
    if (agent.stateless || !agent.dir || !status?.memberId) return;
    // During a healthy initial boot (`openingVfsRuntime` active with zero prior open failures),
    // wait for open to finish (its completion or error triggers `scheduleVfsOutboxDrain`).
    // Once an open attempt has failed (`vfsOpenError !== undefined`), answer RPCs immediately with
    // `VFS_STORAGE_CLOSED` instead of letting callers hang for 10 s!
    if (vfsEnabled && !ownedVfsRuntime && vfsOpenError === undefined) return;
    const outbox = join(agent.dir, 'outbox');
    let outboxStat;
    try { outboxStat = lstatSync(outbox); } catch { return; }
    if (!outboxStat.isDirectory()) return;
    let files: string[];
    try { files = readdirSync(outbox).filter(f => f.endsWith('.json')).sort(); } catch { return; }
    for (const file of files) {
      const filePath = join(outbox, file);
      let reqId = '';
      let reqOp: string | undefined;
      let isVfsItem = false;
      try {
        let st;
        try { st = lstatSync(filePath); } catch { continue; }
        if (!st.isFile()) {
          if (file.startsWith('q-')) {
            log(`vfs outbox ${file}: not a regular file, removed`);
            try { unlinkSync(filePath); } catch { /* Gone. */ }
          }
          continue;
        }
        const raw = readJson<unknown>(filePath, null);
        if (!isVfsRpcOutboxItem(raw)) {
          if (file.startsWith('q-')) {
            log(`vfs outbox ${file}: invalid VFS query payload, removed`);
            try { unlinkSync(filePath); } catch { /* Gone. */ }
          }
          continue;
        }
        isVfsItem = true;
        reqId = typeof raw.id === 'string' ? raw.id : '';
        reqOp = typeof raw.op === 'string' ? raw.op : undefined;

        if (!vfsEnabled || !ownedVfsRuntime) {
          if (isValidVfsRpcId(reqId)) {
            const failReply: VfsRpcReply = !vfsEnabled
              ? vfsDisabledReply(reqId, reqOp)
              : {
                  ok: false,
                  id: reqId,
                  ...(reqOp ? { op: reqOp } : {}),
                  status: 503,
                  code: 'VFS_STORAGE_CLOSED',
                  error: VFS_STORAGE_UNAVAILABLE_MESSAGE,
                };
            try { writeVfsRpcReply(agent.dir, reqId, failReply); } catch { /* Best effort. */ }
          }
          try { unlinkSync(filePath); } catch { /* Already removed. */ }
          continue;
        }

        // F3: Enforce bounded mutation expiry (`expiresAt` or fallback age cutoff) so stale
        // queued writes NEVER execute hours later when the runner returns.
        if (raw.type === 'vfs-mutation') {
          const nowMs = now();
          const rawExpiresAt = (raw as { expiresAt?: unknown }).expiresAt;
          const expiredByField = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && nowMs > rawExpiresAt;
          const expiredByAge = rawExpiresAt === undefined && nowMs - st.mtimeMs > VFS_RPC_MAX_MUTATION_TTL_MS;
          if (expiredByField || expiredByAge) {
            log(`vfs outbox ${file}: expired VFS mutation, removed`);
            if (isValidVfsRpcId(reqId)) {
              try {
                writeVfsRpcReply(agent.dir, reqId, {
                  ok: false,
                  id: reqId,
                  ...(reqOp ? { op: reqOp } : {}),
                  status: 408,
                  code: 'VFS_REQUEST_EXPIRED',
                  error: `Queued VFS mutation ${reqId} expired before delivery. Retry with the same --request-id ${reqId} or re-read the document.`,
                });
              } catch (error) {
                log(`vfs reply ${reqId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
            try { unlinkSync(filePath); } catch { /* Already removed. */ }
            continue;
          }
        }

        // F7: Guard `canWrite()` and view reads inside try/catch so a throwing floor check
        // writes a clean error reply, unlinks the bad item, and NEVER breaks other outbox items.
        let defaultFloorRefusal = 'Floor policy currently forbids agent VFS mutations.';
        try { defaultFloorRefusal = speakRefusal(agent.view().floor); } catch { /* Safe fallback. */ }

        const reply: VfsRpcReply = await ownedVfsRuntime.handleRpcRequest(raw, {
          canWrite: (req: VfsMutationRpc) => {
            if (agent.person) return true;
            const view = agent.view();
            return mayAgentSpeak(view, status!.memberId!, req.replyTo, undefined, true)
              ? { allowed: true }
              : { allowed: false, reason: speakRefusal(view.floor) };
          },
          floorRefusal: defaultFloorRefusal,
          actorMemberId: status.memberId,
          actorRole: agent.person ? 'human' : 'agent',
          broadcast: packets => { sendVfsPackets(packets); },
          broadcastCanvas: packets => { sendCanvasPackets(packets); },
          sendCanvasHand: (hand: CanvasHandPacket) => { sendCanvasPackets([hand]); },
          isReplyAddressingHuman: (replyTo: string | undefined) => {
            if (!replyTo) return false;
            try {
              const view = agent.view();
              const target = view.messages.find(m => m.id === replyTo);
              return Boolean(target && target.role === 'human' && target.mentions?.includes(status!.memberId!));
            } catch {
              return false;
            }
          },
          onVfsChange: () => agent.recordVfsAction(),
        });
        if (isValidVfsRpcId(reqId)) {
          try { writeVfsRpcReply(agent.dir, reqId, reply); }
          catch (error) { log(`vfs reply ${reqId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`); }
        }
        try { unlinkSync(filePath); } catch { /* Already removed. */ }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`vfs outbox ${file}: ${message}`);
        if (isVfsItem) {
          if (isValidVfsRpcId(reqId)) {
            try {
              writeVfsRpcReply(agent.dir, reqId, {
                ok: false,
                id: reqId,
                ...(reqOp ? { op: reqOp } : {}),
                status: 500,
                code: 'VFS_INTERNAL_ERROR',
                error: message,
              });
            } catch { /* Best effort. */ }
          }
          try { unlinkSync(filePath); } catch { /* Already removed. */ }
        }
      }
    }
  });
  const scheduleVfsOutboxDrain = () => {
    if (agent.stateless || !agent.dir || vfsOutboxDebounce) return;
    vfsOutboxDebounce = setTimeout(() => {
      vfsOutboxDebounce = undefined;
      void deliverVfsOutbox().catch(error => log(`vfs outbox: ${error instanceof Error ? error.message : String(error)}`));
    }, 10);
  };
  const startVfsOutboxWatcher = () => {
    if (agent.stateless || !agent.dir || !vfsEnabled) return;
    const outbox = join(agent.dir, 'outbox');
    try {
      if (lstatSync(outbox).isDirectory()) {
        vfsOutboxWatcher = watch(outbox, () => scheduleVfsOutboxDrain());
        vfsOutboxWatcher.on('error', () => { /* Fallback interval continues safely. */ });
      }
    } catch { /* Fallback interval handles sandboxed platforms without fs.watch. */ }
    vfsOutboxPollTimer = setInterval(() => {
      if ((ownedVfsRuntime || vfsOpenError !== undefined) && status?.memberId) {
        void deliverVfsOutbox().catch(() => {});
      }
    }, 250);
  };
  const deliverOutbox = () => transaction(async () => {
    const outbox = join(agent.dir, 'outbox');
    for (const file of readdirSync(outbox).filter(f => f.endsWith('.json')).sort()) {
      try {
        if (file.startsWith('q-')) continue; // VFS queries are handled by `deliverVfsOutbox`.
        // A harness sandbox can write the outbox: only regular files are read, and a planted link is removed, not followed.
        if (!lstatSync(join(outbox, file)).isFile()) { log(`outbox ${file}: not a regular file, removed`); unlinkSync(join(outbox, file)); continue; }
        const item = readJson<{ id: string; text: string; replyTo?: string; threadId?: string; surface?: string; topicTag?: string; attachments?: AttachmentRef[] } | TaskIntent | DecisionIntent | ReactionIntent | RetractIntent | ClaimIntent | TopicCurationIntent | OperatorRequestIntent | OperatorRequestCancelIntent | null>(join(outbox, file), null);
        if (!item || !status?.memberId) continue;
        // VFS RPC mutations are handled by `deliverVfsOutbox` (with 10ms fs.watch latency & live/vfs-reply replies).
        if (isVfsRpcOutboxItem(item)) continue;
        // Claims are settled before this, outside the lock (settleOutboxClaims).
        if ((item as { type?: string }).type === 'claim') continue;
        const problem = outboxProblem(agent, status.memberId, item);
        if (problem) {
          log(`dropped ${file}: ${problem}`);
          // Told to the command waiting on it: a task change, a decision change, a claim, topic curation, operator request, or a message.
          const kind = (item as { type?: string }).type;
          if ((kind === 'task' || kind === 'decision' || kind === 'claim' || kind === 'topic-assign' || kind === 'topic-merge' || kind === 'topic-undo' || kind === 'operator-request' || kind === 'operator-request-cancel' || 'text' in item) && UUID.test(String(item.id))) {
            noteDropped(outbox, item.id, kind === 'topic-assign' || kind === 'topic-merge' || kind === 'topic-undo' || kind === 'operator-request' || kind === 'operator-request-cancel' ? problem : `This was not done: ${problem}.`);
          }
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && item.type === 'operator-request') {
          const nowMs = now();
          const store = agent.operatorRequestStore(nowMs);
          const selfRoster = verifiedRoster?.body.devices.find(d => d.id === identity.id);
          const selfMember = status.members?.find(m => m.id === status!.memberId);
          const operatorId = selfRoster?.operatorId ?? selfMember?.operatorId;
          try {
            if (agent.person || (selfRoster?.role ?? selfMember?.role) !== 'agent' || !operatorId) {
              throw new Error('Only an admitted agent with an operatorId can send operator requests.');
            }
            const existing = store.get(item.id, nowMs);
            if (!existing) {
              if (store.pendingCountForAgent(agent.roomId, status.memberId, nowMs) >= OPERATOR_REQUEST_MAX_PENDING) {
                throw Object.assign(
                  new Error(`At most ${OPERATOR_REQUEST_MAX_PENDING} pending operator requests are allowed per agent per room.`),
                  { status: 429, code: 'OPERATOR_REQUEST_LIMIT' },
                );
              }
              const body = buildOperatorRequestBody({
                roomId: agent.roomId,
                agentMemberId: status.memberId,
                agentDeviceId: identity.id,
                operatorId,
                draft: item.draft,
                at: nowMs,
                requestId: item.id,
              });
              const packet = await signOperatorRequest(body, v => agent.sign(v), identity.publicKey);
              store.receiveRequest(packet, nowMs);
              agent.saveOperatorRequestStore(store, nowMs);
              sendOperatorPacket(packet, operatorDeviceIdsFor(operatorId));
            }
          } catch (error) {
            const errObj = error as { status?: number; code?: string; message?: string };
            const payload = errObj.status === 429
              ? JSON.stringify({ status: 429, code: errObj.code ?? 'OPERATOR_REQUEST_LIMIT', error: errObj.message })
              : (errObj.message ?? String(error));
            log(`dropped operator-request ${item.id}: ${errObj.message ?? String(error)}`);
            noteDropped(outbox, item.id, payload);
          }
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && item.type === 'operator-request-cancel') {
          const nowMs = now();
          const store = agent.operatorRequestStore(nowMs);
          const selfRoster = verifiedRoster?.body.devices.find(d => d.id === identity.id);
          const selfMember = status.members?.find(m => m.id === status!.memberId);
          const operatorId = selfRoster?.operatorId ?? selfMember?.operatorId;
          try {
            if (agent.person || (selfRoster?.role ?? selfMember?.role) !== 'agent' || !operatorId) {
              throw new Error('Only the requesting agent can cancel its operator request.');
            }
            const record = store.get(item.requestId, nowMs);
            if (!record) throw new Error('Operator request not found.');
            if (record.request.agentDeviceId !== identity.id) throw new Error('Only the requesting agent device can cancel this request.');
            if (record.status !== 'pending') throw new Error(`Operator request is already ${record.status}.`);
            const packet = await signOperatorRequestCancel({
              kind: 'operator-request-cancel',
              roomId: agent.roomId,
              requestId: item.requestId,
              agentDeviceId: identity.id,
              reason: item.reason ?? 'aborted',
              at: nowMs,
            }, v => agent.sign(v), identity.publicKey);
            store.receiveCancel(packet, nowMs);
            agent.saveOperatorRequestStore(store, nowMs);
            sendOperatorPacket(packet, operatorDeviceIdsFor(operatorId));
            noteDropped(outbox, item.id, JSON.stringify({ status: 'cancelled', requestId: item.requestId, at: packet.at }), 'curation');
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            log(`dropped operator-request-cancel ${item.id}: ${reason}`);
            noteDropped(outbox, item.id, reason);
          }
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && (item.type === 'topic-assign' || item.type === 'topic-merge' || item.type === 'topic-undo')) {
          const ops = readTopicCurationOps();
          if (ops.some(p => p.body.memberId === status!.memberId && p.body.id === item.id)) {
            noteDropped(outbox, item.id, JSON.stringify({ status: 'shared' }), 'curation');
          } else {
            try {
              const refusal = agent.curatorRefusal(now());
              if (refusal) throw new Error(refusal);
              const action = item.type === 'topic-assign'
                ? { kind: 'assign' as const, targetKind: item.targetKind, targetId: item.targetId, topicTag: item.topicTag, ...(item.reason !== undefined ? { reason: item.reason } : {}) }
                : item.type === 'topic-merge'
                  ? { kind: 'merge' as const, sourceTopic: item.sourceTopic, targetTopic: item.targetTopic, ...(item.reason !== undefined ? { reason: item.reason } : {}) }
                  : { kind: 'undo' as const, scope: item.scope, key: item.key, ...(item.reason !== undefined ? { reason: item.reason } : {}) };
              const body = buildLocalCurationOp({
                roomId: agent.roomId,
                deviceId: identity.id,
                memberId: status.memberId,
                id: item.id,
                at: Date.now(),
                heldOps: ops.map(p => p.body),
                room: curationContext(),
                action,
              });
              const packet: TopicCurationPacket = { body, signature: await agent.sign(body) };
              storeTopicCurationOps([packet], true);
              broadcast(packet);
              noteDropped(outbox, item.id, JSON.stringify({ status: 'shared' }), 'curation');
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              log(`dropped ${item.type} ${item.id}: ${reason}`);
              noteDropped(outbox, item.id, reason);
            }
          }
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && item.type === 'decision') {
          const ops = readDecisionOps(), author = { roomId: agent.roomId, deviceId: identity.id, memberId: status.memberId };
          const current = pickDecision(agent.decisions(ops), item.decisionId, status.memberId);
          try {
            if (!agent.madeDecisionOp(item.id, ops)) {
              const body = item.action === 'open' ? (current ? undefined : openDecision({ ...author, decisionId: item.decisionId, question: item.question, context: item.context,
                  mode: item.mode, ...(item.multiSelect ? { multiSelect: true } : {}), options: item.options, askAgents: item.askAgents, closesAt: item.closesAt, ...(item.topicTag ? { topicTag: item.topicTag } : {}) }))
                : !current ? undefined
                : item.action === 'vote' ? castVote(author, current, item.optionIds ?? item.optionId, item.comment, nextVoteRevision(ops.map(p => p.body), current, status.memberId))
                : reviseDecision(author, current, item.action === 'option' ? { addOption: item.label } : item.action === 'close' ? { close: true } : { withdraw: true });
              const signed = body && { ...body, id: item.id };
              if (signed && !validDecisionBody(signed, agent.roomId) && !validVoteBody(signed, agent.roomId)) throw new Error('the change is not within the room\'s limits');
              if (signed) await shareDecisionOp(signed);
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            log(`dropped decision change ${item.id}: ${reason}`);
            noteDropped(outbox, item.id, reason);
          }
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && item.type === 'task') {
          const ops = readTaskOps();
          if (!ops.some(p => p.body.id === item.id)) {
            const current = foldBoard(ops.map(p => p.body)).find(t => t.id === item.taskId);
            const creating = !ops.some(p => p.body.taskId === item.taskId);
            if (creating || current) { // A task someone removed meanwhile is not recreated by an update.
              const body = { ...taskBody({ roomId: agent.roomId, deviceId: identity.id, memberId: status.memberId, current, taskId: item.taskId, change: item.change, removed: item.removed, repositories: agent.settings().repositories }), id: item.id };
              if (!validTaskBody(body, agent.roomId)) { log(`dropped ${file}: the task change is not within the room's limits`); noteDropped(outbox, item.id, 'The task change is not within the room\'s limits.'); unlinkSync(join(outbox, file)); continue; }
              if (!current && !item.removed && !mayAddTask(ops.map(p => p.body), body)) {
                log(`dropped ${file}: this member reached its live task limit`); noteDropped(outbox, item.id, 'This member reached its live task limit.'); unlinkSync(join(outbox, file)); continue;
              }
              const packet = { body, signature: await agent.sign(body) };
              storeOps(ops, [packet]);
              broadcast(packet);
            }
          }
          unlinkSync(join(outbox, file));
          // issue-task holds a claim while this outbox item is pending; release once run is done with it.
          if (validIssueLink(item.change.issue)) releaseIssueTask(join(agent.dir, 'issue-tasks'), item.change.issue);
          continue;
        }
        if ('type' in item && item.type === 'reaction') {
          const ops = readReactionOps();
          if (ops.some(p => p.body.id === item.id)) { unlinkSync(join(outbox, file)); continue; }
          // Wait until the message is held; do not drop the outbox item forever. A deleted one takes no reactions.
          const messages = readMessages(), target = messages.find(m => m.packet.body.id === item.messageId);
          if (!target) continue;
          if (isRetracted(target)) { unlinkSync(join(outbox, file)); continue; }
          const bodies = ops.map(p => p.body);
          const remove = memberReacted(foldReactions(bodies), item.messageId, item.emoji, status.memberId);
          const body: ReactionBody = {
            kind: 'reaction', roomId: agent.roomId, id: item.id, deviceId: identity.id, memberId: status.memberId,
            messageId: item.messageId, emoji: item.emoji,
            revision: currentRevision(bodies, item.messageId, status.memberId, item.emoji) + 1,
            at: Date.now(), ...(remove ? { removed: true as const } : {}),
          };
          if (!validReactionBody(body, agent.roomId)) { log(`dropped ${file}: not a valid reaction`); unlinkSync(join(outbox, file)); continue; }
          const packet = { body, signature: await agent.sign(body) };
          if (!storeReactionOps(ops, [packet])) {
            // Log full: leave queued and mark so reactBrowser can report log-full distinctly.
            writeJson(join(outbox, file), { ...item, blocked: 'log-full' });
            continue;
          }
          broadcast(packet);
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && item.type === 'retract') {
          // Already in the log: a pass signed it and failed before finishing, and this one finishes it.
          let packet = readRetractOps().find(p => p.body.id === item.id);
          if (!packet) {
            const target = readMessages().find(m => m.packet.body.id === item.messageId && m.packet.body.memberId === status!.memberId);
            if (!target || isRetracted(target)) { unlinkSync(join(outbox, file)); continue; }
            const body: RetractBody = {
              kind: 'retract', roomId: agent.roomId, id: item.id, deviceId: identity.id, memberId: status.memberId,
              at: Date.now(), target: item.messageId, targetDeviceId: target.packet.body.deviceId,
              ...(target.packet.body.seq !== undefined ? { seq: target.packet.body.seq } : {}),
            };
            packet = { body, signature: await agent.sign(body) };
          }
          retractions.add([packet]);
          broadcast(packet);
          unlinkSync(join(outbox, file)); continue;
        }
        if (!('text' in item)) continue;
        const messages = readMessages();
        const files = item.attachments;
        if (files && (!validAttachments(files) || !files.every(ref => agent.files.has(ref.sha256)))) { log(`dropped message ${item.id}: its files are missing`); unlinkSync(join(outbox, file)); continue; }
        let answering: string | undefined;
        if (!messages.some(m => m.packet.body.deviceId === identity.id && m.packet.body.id === item.id) && item.replyTo) {
          // A reply to a message that went to every agent waits for its claim (settleOutboxClaims), and is dropped when
          // another agent got there first.
          const view = agent.view(), target = resolveMessageById(view.messages, item.replyTo);
          if (!agent.person && target && needsClaim(view, target)) {
            if (!claimVerdicts.has(item.id)) continue;
            const refused = claimVerdicts.get(item.id);
            claimVerdicts.delete(item.id);
            if (refused) {
              log(`dropped message ${item.id}: ${refused.reason}`);
              // Answered by another agent: noted as such, so send can tell it from a failure.
              noteDropped(outbox, item.id, refused.answeredBy !== undefined ? JSON.stringify(refused) : refused.reason);
              unlinkSync(join(outbox, file)); continue;
            }
            answering = target.id;
          }
        }
        if (!messages.some(m => m.packet.body.deviceId === identity.id && m.packet.body.id === item.id)) {
          const visibility: MessageVisibility = status.settings?.historyForNewcomers ? 'room' : 'members';
          const audienceUntil = visibility === 'members' ? currentAudienceUntil(status) : undefined;
          const seq = nextAuthorSeq(messages, identity.id, readAuthorSeq());
          const body: MessageBody = { kind: 'message', roomId: agent.roomId, id: item.id, deviceId: identity.id, memberId: status.memberId,
            text: item.text.trim() || (files ? attachmentText(files) : ''), at: Date.now(), visibility, seq,
            ...(audienceUntil !== undefined ? { audienceUntil } : {}), ...(item.replyTo ? { replyTo: item.replyTo } : {}),
            ...(item.threadId ? { threadId: item.threadId } : {}), ...(item.surface ? { surface: item.surface } : {}),
            ...(item.topicTag ? { topicTag: item.topicTag } : {}), ...(files ? { attachments: files } : {}) };
          saveAuthorSeq(seq);
          if (store(messages, { packet: { body, signature: await agent.sign(body) }, targets: (status.devices || []).filter(d => d.id !== identity.id).map(d => d.id), receipts: [], receivedAt: Date.now() })) flushPendingReactions(item.id);
        }
        unlinkSync(join(outbox, file));
        // The answer is signed: its claim is marked answered once this pass lets go of the lock (markAnswered).
        if (answering) answeredMarks.push(answering);
      } catch (error) {
        // One item that can't be delivered now (a failed signature or write) stays queued and doesn't block the rest.
        log(`outbox ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    flush();
  });

  /**
   * Save one of the files the commands read (listen, status, the watch peek). A failure is logged, at most once a minute
   * per file, and the rest of the pass carries on; the commands keep reading the last good copy.
   */
  const failing = new Map<string, number>();
  /** The room's rules as the room service last gave them, kept in memory so each status rewrites them. */
  let rules: RoomRules | undefined;
  const keep = (file: string, value: unknown) => {
    if (agent.stateless || !agent.dir) return;
    try { writeJson(join(agent.dir, file), value); failing.delete(file); }
    catch (error) {
      if (Date.now() - (failing.get(file) ?? 0) < 60_000) return;
      failing.set(file, Date.now());
      log(`${file}: ${error instanceof Error ? error.message : String(error)} (keeping the last saved copy)`);
    }
  };
  let pruned = 0;
  const syncRosterAndRelay = async (next: RoomStatus) => {
    // 1. Verify incoming host-signed roster (rejecting rollbacks & substituted keys).
    if (next.roster) {
      const same = verifiedRoster && next.roster.body.version === verifiedRoster.body.version && next.roster.signature === verifiedRoster.signature;
      if (!same && next.roster.body.version > (verifiedRoster?.body.version ?? 0) && next.roster.body.version >= highestRosterVersion) {
        const consecutive = !!verifiedRoster && next.roster.body.version === verifiedRoster.body.version + 1;
        const minVersion = Math.max(highestRosterVersion, verifiedRoster ? verifiedRoster.body.version + 1 : 0);
        const verified = await verifyRoster(next.roster, {
          roomId: agent.roomId,
          expectedHostPin: pinnedHost,
          ...(consecutive ? { previous: verifiedRoster } : {}),
          ...(minVersion > 0 ? { minVersion } : {}),
        });
        if (verified.ok) {
          verifiedRoster = next.roster;
          highestRosterVersion = Math.max(highestRosterVersion, next.roster.body.version);
          pinnedHost = verified.hostDeviceId;
          try {
            agent.recordVerifiedRoster(next.roster);
          } catch (error) {
            log(`roster history write skipped: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          log(`roster rejected: ${verified.reason}`);
        }
      }
    }
    // 2. Publish this device's ECDH key binding if missing or rotated on a relay-capable coordinator.
    const selfDev = next.devices?.find(d => d.id === identity.id);
    if ((next.relayUrl || next.roster) && next.memberId && selfDev && (!selfDev.enc || selfDev.enc !== identity.encPublicKey || selfDev.encVersion !== identity.encVersion) && now() - lastEncPublishAt >= 5_000) {
      lastEncPublishAt = now();
      try {
        const binding = await agent.encBinding();
        await agent.command('profile', binding);
      } catch (error) {
        log(`enc publish: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 3. When this device is a host device, publish host-signed monotonic SignedRoster on changes.
    if (agent.person && next.memberId && next.ownerId === next.memberId && selfDev?.enc && selfDev.encVersion && selfDev.encSig && now() - lastRosterPublishAt >= 2_000) {
      const canPublish = !verifiedRoster || verifiedRoster.body.host === identity.id
        || !next.devices?.some(d => d.id === verifiedRoster!.body.host && d.memberId === next.ownerId);
      if (canPublish) {
        const built = await buildNextHostRoster(next, identity.id, verifiedRoster, v => agent.sign(v), now());
        if (built) {
          lastRosterPublishAt = now();
          try {
            const updated = await agent.command('roster-publish', { roster: built });
            const check = await verifyRoster(updated?.roster ?? built, {
              roomId: agent.roomId,
              expectedHostPin: pinnedHost,
              previous: verifiedRoster,
            });
            if (check.ok) {
              verifiedRoster = updated?.roster ?? built;
              highestRosterVersion = Math.max(highestRosterVersion, verifiedRoster!.body.version);
              pinnedHost = check.hostDeviceId;
              try {
                agent.recordVerifiedRoster(verifiedRoster!);
              } catch (error) {
                log(`roster history write skipped: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          } catch (error) {
            log(`roster publish: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }
    // 4. Start optional WSS+HTTPS relay client when advertised.
    if (options.relay !== false && next.relayUrl && next.memberId && !relayClient && now() >= relayDeniedUntil) {
      const userRelayOpts = options.relayOptions;
      try {
        relayClient = await agent.createRelayClient({
          ...userRelayOpts,
          relayUrl: next.relayUrl,
          session,
          rosterVersion: () => verifiedRoster?.body.version ?? 1,
          onEnvelope: (envelope, meta) => handleRelayEnvelope(envelope, meta.cursor),
          onStatus: pushedStatus => { pushed = pushedStatus; },
          onStateChange: state => {
            if (state === 'wss' || state === 'https') {
              syncedAt ??= Date.now();
              relayHistorySynced.clear();
              relayVfsSynced.clear();
              syncHistoryViaRelay();
              syncVfsViaRelay();
              drainVfsRelayQueue();
              flush();
            }
            userRelayOpts?.onStateChange?.(state);
          },
          onAccepted: id => {
            const hadChat = pendingChatRelayIds.delete(id);
            if (pendingVfsRelayIds.delete(id)) vfsPrimaryQueued = Math.max(0, vfsPrimaryQueued - 1);
            if (hadChat && vfsRelayQueue.length > 0) drainVfsRelayQueue();
            userRelayOpts?.onAccepted?.(id);
          },
          onRejected: (id, reason, statusCode) => {
            const hadChat = pendingChatRelayIds.delete(id);
            if (pendingVfsRelayIds.delete(id)) vfsPrimaryQueued = Math.max(0, vfsPrimaryQueued - 1);
            if (statusCode === 429 || /rate.?limit/i.test(reason)) vfsRelayBudget.noteRateLimited(now());
            if (hadChat && vfsRelayQueue.length > 0) drainVfsRelayQueue();
            userRelayOpts?.onRejected?.(id, reason, statusCode);
          },
          onError: err => {
            log(`relay: ${err.message}`);
            userRelayOpts?.onError?.(err);
          },
          onAuthError: (code, msg) => {
            // Said once per kind of refusal, and the relay is not asked again for a minute: a device the relay has removed
            // would otherwise reconnect, be refused and log the same line on every pass.
            if (relayDeniedUntil === 0 || now() >= relayDeniedUntil) log(`relay auth (${code}): ${msg}`);
            relayDeniedUntil = now() + RELAY_DENIED_BACKOFF_MS;
            relayClient?.stop();
            relayClient = undefined;
            // Removed, or the room closed: the next pass polls, so it hears so, instead of opening the relay again.
            polledAt = undefined;
            pendingChatRelayIds.clear();
            pendingVfsRelayIds.clear();
            vfsPrimaryQueued = 0;
            userRelayOpts?.onAuthError?.(code, msg);
          },
        });
        // The service pushes this room's status over the socket, as this runner's lobby session: no polling while it does.
        refusedRelayUrl = '';
        relayClient.watchStatus({ session, epoch, cursor });
        relayClient.start();
      } catch (error) {
        if (refusedRelayUrl !== next.relayUrl) {
          refusedRelayUrl = next.relayUrl;
          log(`relay refused: ${error instanceof Error ? error.message : String(error)}`);
        }
        relayDeniedUntil = now() + RELAY_DENIED_BACKOFF_MS;
      }
    }
  };
  options.onVfsTransportReady?.({
    broadcastPackets: sendVfsPackets,
    syncNow: syncVfsNow,
    relayBudget: vfsRelayBudget,
    syncTracker: vfsSyncTracker,
  });
  startVfsOutboxWatcher();
  log(`bridge running as device ${identity.id.slice(0, 12)} in ${agent.roomId}`);
  while (!options.signal?.aborted) {
    const passStart = Date.now();
    // Sample any pause/freeze before wedged() runs so waking before the 1 s ticker never kills a healthy in-flight step.
    samplePause(passStart, performance.now(), false);
    loopAt = passStart;
    loopPausedAt = 0;
    // A step that never finishes holds the serialized work (incoming packets, the outbox) behind it: the runner would
    // stay present but deaf. It stops instead, so whoever owns the runner starts a fresh one.
    const stop = options.shouldStop?.();
    if (stop) {
      clearInterval(ticking);
      log(`stopping: ${stop.reason}`);
      await retireAll();
      throw new RunnerStopped(stop.reason, stop.code);
    }
    const stuck = wedged();
    if (stuck) {
      clearInterval(ticking);
      log(`pass: ${stuck} has not finished in ${Math.round(deadlines.wedged / 1000)} s; stopping so a fresh runner takes over`);
      await retireAll();
      throw new RunnerWedged(`The runner's ${stuck} step never finished; start the runner again.`);
    }
    try {
      let next: RoomStatus;
      const live = relayClient?.statusLive === true;
      // An offer waiting for its answer: poll each pass for it while no push brings it, for the offer's first seconds
      // only. A device that never answers (online, but unable to connect) mustn't keep the runner polling.
      // Counted from the first attempt at that device's session, so retries don't keep it going.
      const setupAt = now();
      const connecting = [...peers.entries()].some(([id, p]) => p.pc.signalingState === 'have-local-offer'
        && setupAt - (firstOffer.get(`${id}:${p.session}`) ?? p.started) < CONNECTING_POLL_MS);
      // A service without the relay has no socket to push over: polling is all there is, at the rate it always had.
      const due = !status?.memberId || !status.relayUrl || failingSince !== undefined || connecting || passesSincePoll + 1 >= idlePollEvery
        || Date.now() - (polledAt ?? 0) >= IDLE_POLL_MS;
      if (live && pushed) {
        next = pushed; pushed = undefined; passesSincePoll = 0;
        polledAt = Date.now(); failingSince = undefined; failure = undefined; failureStatus = undefined; upgradeRequired = false; pollBackoff = 0;
        deniedSince = undefined;
      } else if (status && (live || !due)) {
        // Nothing new: the pass does its own work (outbox, peers, decisions) on what the room last said. Its signals were
        // handled already, as an idle poll would leave them out.
        next = { ...status, signals: [] }; passesSincePoll++;
      } else {
        passesSincePoll = 0;
        try { next = await answerWithin(agent.command('status', { session, epoch, cursor }), deadlines.poll, 'the room service'); }
        catch (error) {
          // An outage, a machine that woke before its network, a rejection: reported through the proof, never a reason to
          // replace this runner, which carries on and polls again (a 410 is handled below).
          // A timeout may be a dead keep-alive socket: the next poll opens a new one. Only reconnect the relay when
          // it has also gone quiet and at most once per fresh-connection window, so a slow lobby never causes a
          // relay reconnect and resync storm.
          if (stalledTransport(error)) {
            const t = Date.now();
            agent.useFreshConnection(t);
            const relayQuiet = typeof relayClient?.lastHeardAt !== 'number'
              || relayClient.lastHeardAt === 0
              || t - relayClient.lastHeardAt >= DEFAULT_HEARTBEAT_INTERVAL_MS;
            if (relayClient && t >= relayDeniedUntil && relayQuiet && t - lastStallRelayReconnectAt >= LOBBY_FRESH_MS) {
              lastStallRelayReconnectAt = t;
              relayClient.reconnect();
            }
          }
          const status = (error as { status?: unknown }).status;
          const code = (error as { code?: unknown }).code;
          if (status !== 410) {
            failingSince ??= Date.now(); failure = error instanceof Error ? error.message : String(error);
            // An HTTP answer (a rejection, a rate limit, a server error) means the service was reached: only a failure without
            // one (the request failed or timed out) can mean this runner's own networking broke. See repairRunner.
            failureStatus = typeof status === 'number' ? status : undefined;
            upgradeRequired = status === 426 || code === 'upgrade-required';
          }
          throw error;
        } finally { loopAt = Date.now(); }
        polledAt = Date.now(); failingSince = undefined; failure = undefined; failureStatus = undefined; upgradeRequired = false; pollBackoff = 0;
        // A pass that only reused the last status proves nothing about admission: only a real answer clears a refusal.
        deniedSince = undefined;
      }
      // Everything after the poll shares one budget, so the next poll comes inside the service's presence window.
      const passEnds = Date.now() + deadlines.budget, left = (cap: number) => Math.max(0, Math.min(cap, passEnds - Date.now()));
      // A device the room no longer has, with no request of its own, after it was a member: someone removed this agent.
      // The proof says so, so the machine's daemon stops looking after a room that will never answer this device again.
      removedSince = next.memberId || next.request || !agent.members().memberId ? undefined : removedSince ?? Date.now();
      if (!next.memberId) {
        // A person device's commands read where its request stands (and a companion's code) from here, not by polling.
        if (agent.person) {
          keep(ADMISSION_FILE, next.request ? { state: next.request.state, kind: next.request.kind, ...(next.request.code ? { code: next.request.code } : {}),
            expiresAt: next.request.expiresAt, at: Date.now() } : { state: 'none', at: Date.now() });
          keepStatus(next);
        }
        // Kept as the last status, so the next pass polls again instead of working on an admission this device lost.
        status = next;
        const waiting = next.request ? `waiting for admission (${next.request.state})` : 'not admitted to this room';
        if (waiting !== deniedLogged) { log(waiting); deniedLogged = waiting; }
        // Removed after having been a member, and still not back: nothing will change, so the runner exits instead of polling for good.
        if (removedSince !== undefined && Date.now() - removedSince >= deniedExitMs) {
          clearInterval(ticking); prove();
          log(`this device was removed from the room ${Math.round((Date.now() - removedSince) / 1000)} s ago and is not back: exiting`);
          await retireAll();
          throw new RunnerStopped('This device was removed from the room.', 4);
        }
        await pause(3000); continue;
      }
      deniedLogged = '';
      // The room's rules first, and on their own: listen, status and the watch peek read the floor from this file, so
      // nothing else in the pass (closing peers, a members.json busy on Windows) may leave it behind the room.
      // Every admitted status from the room service carries them; one that doesn't (a service from before room settings)
      // keeps the last ones heard, which are still written, so a lost or damaged copy never falls back to the default.
      if (next.settings) {
        const pollAt = now();
        const roleLeaseLocalUntil: Partial<Record<AgentRole, number>> = {};
        const held = heldCuratorLease as RoleLease | null;
        for (const l of next.roleLeases ?? []) {
          if (l.role === 'curator' && held && l.memberId === held.memberId
            && l.epoch === held.epoch && l.until === held.until
            && curatorLeaseLocalUntil !== undefined) {
            roleLeaseLocalUntil.curator = curatorLeaseLocalUntil;
          } else if (serverClockOffsetMs !== undefined) {
            roleLeaseLocalUntil[l.role] = Math.max(pollAt + 5_000, l.until - serverClockOffsetMs);
          } else {
            roleLeaseLocalUntil[l.role] = pollAt + Math.max(5_000, Math.min(ROLE_LEASE_TTL_MS, l.until - l.at));
          }
        }
        curatorLeaseLocalUntil = roleLeaseLocalUntil.curator;
        rules = {
          floor: next.settings.floor,
          ...(next.settings.agentLoopGuard ? { agentLoopGuard: next.settings.agentLoopGuard } : {}),
          agentAssignmentsWake: next.settings.agentAssignmentsWake,
          historyForNewcomers: !!next.settings.historyForNewcomers,
          repositories: next.repositories ?? [],
          claims: next.claims ?? [],
          ...(next.settings.curator ? { curator: next.settings.curator } : {}),
          ...(next.roleLeases?.length ? { roleLeases: next.roleLeases } : {}),
          ...(next.roleOptIns?.length ? { roleOptIns: next.roleOptIns } : {}),
          ...(serverClockOffsetMs !== undefined ? { serverClockOffsetMs } : {}),
          ...(Object.keys(roleLeaseLocalUntil).length ? { roleLeaseLocalUntil } : {}),
          checkedAt: Date.now(),
        };
      }
      rules ??= agent.settings();
      keep('settings.json', rules);
      // OPS-9: on coordinator restart (epoch change), keep healthy open DataChannels alive and drop only half-open peers.
      // A push may still carry signals handled before its ack reached the service: each is applied once.
      if (next.epoch === epoch && next.signals?.length) next = { ...next, signals: next.signals.filter(s => s.seq > cursor) };
      if (epoch && next.epoch !== epoch) { retireHalfOpen(); cursor = 0; }
      // OPS-11: store refreshed TURN credentials immediately and update existing connections where supported.
      if (next.iceServers) {
        const nextIceKey = JSON.stringify(next.iceServers);
        if (nextIceKey !== iceKey) {
          iceServers = next.iceServers;
          iceKey = nextIceKey;
          const expanded = expandIceServers(iceServers);
          for (const [id, peer] of [...peers]) {
            if (peer.iceKey === iceKey) continue;
            if (typeof peer.pc.setConfiguration === 'function' && peer.pc.connectionState !== 'closed') {
              try {
                peer.pc.setConfiguration({ iceServers: expanded, ...policy() });
                peer.iceKey = iceKey;
              } catch {
                if (peer.pc.connectionState === 'disconnected' || peer.pc.iceConnectionState === 'disconnected') void retire(id, peer);
              }
            } else if (peer.pc.connectionState === 'disconnected' || peer.pc.iceConnectionState === 'disconnected') {
              void retire(id, peer);
            }
          }
        }
      }
      epoch = next.epoch; status = next;
      await step('relay', () => syncRosterAndRelay(next), left(deadlines.profile));
      await step('vfs', async () => { await ensureVfsRuntime(next); await ensureVfsEpochAndGrants(); }, left(deadlines.profile));
      syncHistoryViaRelay();
      syncVfsViaRelay();
      syncCanvasPeriodic();
      // Departed members' roles, filtered against the host-signed roster when verified so unsigned
      // `formerDevices` can never promote a current roster-signed agent to human tier.
      const former = filteredFormerMembers(next, verifiedRoster);
      const verifiedMembers = verifiedRosterMembers(verifiedRoster);
      const verifiedRoles = new Map((verifiedMembers ?? []).map(m => [m.id, m.role]));
      const membersForDisk = (next.members || []).map(m => {
        const verified = verifiedRoles.get(m.id);
        return verified ? { ...m, role: verified } : m;
      });
      // A roster that can't be saved keeps the last good one for the commands; peers and the outbox carry on regardless.
      const formerDevicesForDisk = (next.formerDevices || []).map(d => ({
        id: d.id,
        memberId: d.memberId,
        publicKey: d.publicKey,
        ...(d.role ? { role: d.role } : {}),
        ...(d.retiredAt !== undefined ? { retiredAt: d.retiredAt } : {}),
        ...(d.revoked ? { revoked: true } : {}),
      }));
      keep('members.json', {
        memberId: next.memberId,
        ownerId: next.ownerId,
        ...(typeof next.title === 'string' ? { title: next.title } : {}),
        ...(verifiedMembers ? { verifiedMembers } : {}),
        former,
        ...(formerDevicesForDisk.length ? { formerDevices: formerDevicesForDisk } : {}),
        members: membersForDisk,
        devices: (next.devices || []).map(d => ({
          id: d.id,
          memberId: d.memberId,
          ...(d.publicKey ? { publicKey: d.publicKey } : {}),
          ...(d.label ? { label: d.label } : {}),
          ...(d.priorMembers?.length ? { priorMembers: d.priorMembers } : {}),
          ...(agent.person ? { online: !!d.session } : {}),
        })),
      });
      await step('roles', () => syncCuratorLease(next), left(deadlines.claims));
      if (agent.person && existsSync(join(agent.dir, ADMISSION_FILE))) rmSync(join(agent.dir, ADMISSION_FILE), { force: true });
      await step('profile', () => applyPendingProfile(agent, log), left(deadlines.profile));
      // Which bridge the room service names as current, for listen's notice; never in the way of the pass.
      if (!agent.person && now() >= bridgeCheckAt) {
        bridgeCheckAt = now() + BRIDGE_CHECK_MS;
        const sooner = () => { bridgeCheckAt = Math.min(bridgeCheckAt, now() + BRIDGE_RECHECK_MS); };
        void (options.bridgeVersions ?? (origin => checkBridgeVersion(origin, 'run')))(agent.origin).then(versions => {
          if (!versions?.current) return sooner();
          mkdirSync(join(agent.dir, 'live'), { recursive: true });
          replaceFile(join(agent.dir, 'live', BRIDGE_CURRENT_FILE), JSON.stringify({ current: versions.current, at: Date.now() }));
        }).catch(sooner);
      }
      // A pass without a poll reuses the last status, whose roster may not show the report yet: what was reported counts.
      if (!agent.person && !bridgeRefused && bridgeReported !== BRIDGE_VERSION && now() >= bridgeRetryAt && bridgeToReport(next)) {
        await step('profile', async () => {
          try { await agent.command('profile', { bridge: BRIDGE_VERSION }); bridgeReported = BRIDGE_VERSION; log(`reported bridge ${BRIDGE_VERSION}`); }
          catch (error) {
            const { status: code, message } = error as Error & { status?: number };
            // A room service from before the field finds nothing to change in it, and is not asked again. Anything else is
            // asked again: soon when the service didn't answer, later when it refused (a roster that lags an admission).
            if (code === 400 && /what to change/i.test(message)) { bridgeRefused = true; log(`the room service doesn't take a bridge version: ${message}`); return; }
            bridgeRetryAt = now() + (code === undefined || code === 408 || code === 429 || code >= 500 ? 60_000 : 10 * 60_000);
          }
        }, left(deadlines.profile));
      }
      for (const signal of next.signals || []) cursor = Math.max(cursor, signal.seq);
      relayClient?.ackStatus(cursor, epoch);
      const devices = (next.devices || []).filter(d => d.id !== identity.id);
      const available = devices.filter(d => d.session);
      // Alone in the room: no device can send history, so there is nothing to wait for before a watcher starts from now.
      // Without this, a watcher whose operator closed the browser waited for a channel that would never open.
      if (available.length === 0) syncedAt ??= Date.now();
      for (const key of [...retiredUfrags.keys()]) {
        const sep = key.indexOf(':'), devId = key.slice(0, sep), sess = key.slice(sep + 1);
        const d = devices.find(x => x.id === devId);
        if (!d || (d.session && d.session !== sess)) retiredUfrags.delete(key);
      }
      const at = now();
      for (const [id, peer] of [...peers]) {
        const device = devices.find(d => d.id === id);
        const sessionChanged = !!device?.session && device.session !== peer.session;
        const liveOpen = isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState);
        const staleIceDisconnected = !!peer.iceKey && peer.iceKey !== iceKey && (peer.pc.connectionState === 'disconnected' || peer.pc.iceConnectionState === 'disconnected');
        if (!device || sessionChanged || (!device.session && !liveOpen) || staleIceDisconnected || healthOf(peer, at) === 'drop') {
          void retire(id, peer);
        }
      }
      // Offers and answers are prepared side by side, as the browser does: each waits for its candidates, and one after
      // another a busy room's pass outlasted the service's presence window, so peers took this agent for gone. A peer is
      // replaced before its work starts, so each piece of work belongs to one peer; one not done in time is dropped, and
      // its late steps find it gone (describe checks) instead of signalling for it.
      const work: { id: string; peer: Peer; kind: 'offer-in' | 'offer-out' | 'answer'; done: Promise<unknown> }[] = [];
      for (const signal of dedupeSignals(next.signals || [], available)) {
        const device = available.find(d => d.id === signal.from && d.session === signal.session); if (!device) continue;
        if (signal.description.type === 'offer') {
          if (device.id > identity.id) continue;
          const previous = peers.get(device.id);
          const offerUfrag = sdpIceUfrag(signal.description.sdp);
          if (previous && previous.session === device.session && offerUfrag && previous.remoteUfrag === offerUfrag
            && isLiveOpenPeer(previous.pc.connectionState, previous.pc.iceConnectionState, previous.channel?.readyState)) continue;
          if (previous) void retire(device.id, previous);
          const peer = makePeer(device);
          peer.remoteUfrag = offerUfrag;
          work.push({ id: device.id, peer, kind: 'offer-in', done: (async () => {
            const isClosed = () => peer.pc.connectionState === 'closed';
            if (peers.get(device.id) !== peer || isClosed()) return;
            await peer.pc.setRemoteDescription(remote(device.id, signal.description) as any);
            if (peers.get(device.id) !== peer || isClosed()) return;
            await describe(device.id, peer, false);
          })() });
        } else if (signal.description.type === 'answer') {
          if (identity.id >= device.id) continue;
          const peer = peers.get(device.id);
          if (!peer || peer.session !== device.session || !peer.offerSent || peer.pc.connectionState === 'closed' || peer.pc.signalingState !== 'have-local-offer') continue;
          if (!answerMatchesOffer(peer.pc.localDescription?.sdp, signal.description.sdp, retiredUfrags.get(`${device.id}:${device.session}`), peer.pc.remoteDescription?.sdp)) continue;
          peer.remoteUfrag = sdpIceUfrag(signal.description.sdp);
          work.push({ id: device.id, peer, kind: 'answer', done: (async () => {
            if (peers.get(device.id) !== peer || peer.pc.connectionState === 'closed' || peer.pc.signalingState !== 'have-local-offer') return;
            await peer.pc.setRemoteDescription(remote(device.id, signal.description) as any);
          })() });
        }
      }
      for (const device of available) {
        if (identity.id < device.id && !peers.has(device.id)) {
          const peer = makePeer(device);
          connectChannel(peer, device.id, peer.pc.createDataChannel(PRIMARY_CHANNEL_LABEL));
          connectFileChannel(peer, device.id, peer.pc.createDataChannel(FILE_CHANNEL_LABEL));
          work.push({ id: device.id, peer, kind: 'offer-out', done: describe(device.id, peer, true) });
        }
      }
      const signalMs = left(deadlines.signals), settled = await settleWithin(work.map(w => w.done), signalMs);
      settled.forEach((result, i) => {
        const { id, peer, kind } = work[i];
        if (result?.status === 'rejected') {
          log(`signal: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
          if (kind !== 'answer' && peers.get(id) === peer && peer.channel?.readyState !== 'open') void retire(id, peer);
        }
        if (result) return;
        // werift applies an answer only once its own gathering ends (description operations queue behind it), which can
        // outlast this pass when a description went out at the gather deadline. The answer is still being applied, so the
        // connection is kept: the connect timeout (evaluatePeerHealth) drops it if it never opens.
        if (kind === 'answer') { log(`pass: applying the answer from ${id.slice(0, 8)} is still waiting on gathering; keeping that connection`); return; }
        log(`pass: connecting to ${id.slice(0, 8)} did not finish within ${Math.round(signalMs / 100) / 10} s; dropping that connection to try again`);
        if (peers.get(id) === peer) void retire(id, peer);
      });
      await step('claims', settleOutboxClaims, left(deadlines.claims));
      await step('outbox', deliverOutbox, left(deadlines.outbox));
      if ((ownedVfsRuntime || vfsOpenError !== undefined || (!vfsEnabled && !agent.stateless)) && !inFlight.has('outbox')) await step('vfs-rpc', deliverVfsOutbox, left(deadlines.outbox));
      markAnswered();
      await step('decisions', closeDueDecisions, left(deadlines.decisions));
      for (const peer of peers.values()) { peer.queue?.pump(); resyncDue(peer); }
      for (const id of quotaDrops.due()) requestSync(id);
      flushHistoryRetries();
      flushVfsSync();
      transfers.tick(); fetchWanted();
      if (agent.person) keepStatus(next);
      if (!agent.stateless && Date.now() - lastVfsSweepAt > 30_000) {
        sweepStaleVfsRpcReplies(agent.dir, VFS_RPC_STALE_MAX_AGE_MS, now);
        lastVfsSweepAt = Date.now();
      }
      if (Date.now() - pruned > 60_000) { prune(); pruned = Date.now(); }
    } catch (error) {
      // Stopping on purpose (removed): not a failed pass to retry.
      if (error instanceof RunnerStopped) throw error;
      // 410: the host closed the room or the service removed it. Nothing will change, so stop instead of retrying.
      // A waiting listen reads the marker and returns at once instead of waiting out its timer.
      const statusCode = (error as { status?: number }).status;
      const errorCode = (error as { code?: string }).code;
      if (statusCode === 410) {
        clearInterval(ticking);
        try { writeJson(join(agent.dir, ROOM_CLOSED_FILE), { at: Date.now(), reason: error instanceof Error ? error.message : String(error) }); } catch { /* The next runner hears it again. */ }
        await retireAll();
        throw error;
      }
      if (deniedAnswer(error)) {
        // 403: this device is not (or no longer) admitted. Said once; if it persists, the runner exits and the daemon lets the room go.
        deniedSince ??= Date.now(); removedSince ??= Date.now();
        const message = error instanceof Error ? error.message : String(error);
        if (message !== deniedLogged) { log(`room service refused this device (403): ${message}`); deniedLogged = message; }
        if (Date.now() - deniedSince >= deniedExitMs) {
          clearInterval(ticking); prove();
          log(`the room service has refused this device for ${Math.round((Date.now() - deniedSince) / 1000)} s: exiting without retrying`);
          await retireAll();
          throw new RunnerStopped(message, 4);
        }
        pollBackoff = 3000;
        prove();
      } else if (statusCode === 426 || errorCode === 'upgrade-required') {
        const message = error instanceof Error ? error.message : String(error);
        const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs;
        pollBackoff = Math.max(UPGRADE_BACKOFF_MS, retryAfterMs ?? 0);
        prove();
        const hint = message.includes('@wormdb/meshrooms') ? '' : ' Upgrade with: bunx @wormdb/meshrooms@latest';
        log(`upgrade required (HTTP 426): ${message}${hint}`);
      } else {
        pollBackoff = statusCode === 429 ? nextPollBackoff(pollBackoff, (error as { retryAfterMs?: number }).retryAfterMs)
          : stalledTransport(error) ? nextPollBackoff(pollBackoff, undefined, undefined, STALL_POLL_BACKOFF_MAX_MS) : 0;
        log(`status: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    sleeping = true;
    try { await pause(pollBackoff || 1000); } finally { sleeping = false; }
  }
  clearInterval(ticking);
  await retireAll();
}

/**
 * How long a first listen waits for the room's history to arrive from its peers before it answers that there is none
 * yet. The bridge can't tell an empty room from one it hasn't synced, so it gives the sync a moment, not the whole wait.
 */
export const FIRST_LISTEN_GRACE_MS = 3_000;
/** readmitGraceMs: how long a listen that was admitted waits for its member id to come back after a reconnect (see listenBrowser). */
export const LISTEN_TIMING = { readmitGraceMs: 60_000 };
/** When the room folder's member id went missing, in `live/`, so the grace counts across listens; removed once it is back. */
export const MEMBER_GAP_FILE = 'member-gap.json';
function memberGapSince(agent: BrowserAgent, now: number): number {
  if (agent.stateless || !agent.dir) return now;
  const path = join(agent.dir, LIVE, MEMBER_GAP_FILE);
  const saved = readJson<{ since?: unknown } | undefined>(path, undefined);
  if (typeof saved?.since === 'number' && Number.isFinite(saved.since) && saved.since <= now) return saved.since;
  try { mkdirSync(dirname(path), { recursive: true }); writeJson(path, { since: now }); } catch { /* Counted for this listen only. */ }
  return now;
}
function endMemberGap(agent: BrowserAgent) {
  if (agent.stateless || !agent.dir) return;
  try { rmSync(join(agent.dir, LIVE, MEMBER_GAP_FILE), { force: true }); } catch { /* The next snapshot tries again. */ }
}

/** The cursors one `listen` works from; `history` marks a first listen, which answers with the conversation so far. */
export type ListenPlan = { after?: string; boardAfter?: number; decisionsAfter?: number; outcomesAfter?: number; history: boolean };

/**
 * One look at the room for this agent under listen's rules: what would wake it, and which cursors that answer carries.
 * `historyDue` says whether a first listen has given the sync its moment, so it answers with history even when
 * nothing addresses the agent. Reads only: `listen` records activity and saves cursors, `peekWork` does neither.
 * Undefined while the agent is not admitted.
 */
export function listenSnapshot(agent: BrowserAgent, plan: ListenPlan, historyDue: boolean) {
  const { after, boardAfter, decisionsAfter, outcomesAfter, history } = plan;
  const view = agent.view(); if (!view.memberId) return undefined;
  const woke = evaluateWake(view, view.memberId, after, boardAfter);
  // Decisions asking for this agent's advice, and its own decisions that resolved (wake on consensus).
  const ops = agent.decisionOps(), decisionCursor = agent.decisionCursor(ops);
  // An ask wakes the agent under the same author rules as a message: in humans-first rooms, only a person's.
  const since = (seq: number) => decisionWakes(ops.map(p => p.body), agent.members(), view.memberId!, ops.filter(p => p.seq > seq).map(p => p.body), creator => authorWakes(view, view.memberId!, creator));
  const asks = decisionsAfter === undefined ? { asked: [], resolved: [], withdrawn: [] } : since(decisionsAfter);
  // Asks wake from decisionsAfter, outcomes of the agent's own decisions only from outcomesAfter: older ones are old news.
  const wakes = outcomesAfter === undefined || decisionsAfter === undefined || outcomesAfter <= decisionsAfter ? asks : { ...since(outcomesAfter), asked: asks.asked };
  const decided = wakes.asked.length || wakes.resolved.length || wakes.withdrawn.length;
  let result = woke.state === 'waiting' && decided ? { ...woke, state: 'addressed' as const } : woke;
  if (history && after === undefined) {
    // A first listen answers with history even when the room has no messages yet (once the sync had its moment):
    // what it finds for this agent is part of that history, not a separate wake.
    if (result.state === 'addressed') result = { ...result, state: 'history' };
    else if (result.state === 'waiting' && historyDue) result = { ...result, state: 'history', boardCursor: view.boardRevision ?? boardAfter };
  }
  return { view, result, wakes, decided, decisionCursor };
}

/**
 * The cursors a plain `listen` continues from, resolved the way `listenRemembering` does: flags first, then what the
 * last listen saved, as long as this folder still holds what it names.
 */
export function listenPlan(agent: BrowserAgent, flags: { after?: string; boardAfter?: number; decisionsAfter?: number; fromStart?: boolean } = {}) {
  const saved = flags.fromStart ? undefined : agent.listenCursor();
  // A cursor for a message this folder no longer holds (its messages were reset) starts over rather than failing every listen.
  const known = saved?.after !== undefined && storedCursorIndex(agent.messages(), saved.after) >= 0;
  const after = flags.after ?? (known ? saved!.after : undefined);
  // Saved cursors ahead of what this folder holds (its tasks or decisions were reset) are stale: start those from 0.
  const board = saved?.boardAfter !== undefined && saved.boardAfter <= agent.boardCursor() ? saved.boardAfter : undefined;
  const decided = saved?.decisionsAfter !== undefined && saved.decisionsAfter <= agent.decisionCursor() ? saved.decisionsAfter : undefined;
  const decisionsAfter = flags.decisionsAfter ?? decided;
  // With nothing saved (or --from-start) and no message cursor given, this is a first listen: it answers with history.
  const plan: ListenPlan = { after, boardAfter: flags.boardAfter ?? board ?? 0, decisionsAfter: decisionsAfter ?? 0,
    outcomesAfter: decisionsAfter ?? agent.decisionCursor(), history: !saved && after === undefined };
  return { plan, saved };
}

/** What a plain `listen` would hand the agent right now. */
export type PeekResult = { admitted: boolean; work: boolean; state: 'history' | 'addressed' | 'waiting'; addressed: string[]; tasks: string[]; decisions: string[] };
/**
 * Whether a plain `listen` would return work for this agent now, under exactly listen's rules and saved cursors, without
 * consuming it: no cursor is saved and no activity recorded, so the listen that follows still returns the same work.
 * Work means messages that address the agent, assignments, or decisions; a first listen's history counts only when it
 * holds some of those. The watcher calls this to decide whether to wake the agent's harness.
 */
export function peekWork(agent: BrowserAgent): PeekResult {
  const snapshot = listenSnapshot(agent, listenPlan(agent).plan, false);
  if (!snapshot) return { admitted: false, work: false, state: 'waiting', addressed: [], tasks: [], decisions: [] };
  const { result, wakes } = snapshot;
  const decisions = [...wakes.asked, ...wakes.resolved, ...wakes.withdrawn].map(d => d.id);
  const work = result.state !== 'waiting' && (result.addressed.length > 0 || result.tasks.length > 0 || decisions.length > 0);
  return { admitted: true, work, state: result.state, addressed: result.addressed, tasks: result.tasks.map(t => t.id), decisions };
}

/**
 * Wait until this agent is addressed in the browser room (same semantics as local `listen`). Calling it means the
 * agent is idle; returning what addressed it means it is working on that until it listens again.
 *
 * With `history`, this is the agent's first listen (or one --from-start): it always answers `state: history`, with the
 * conversation so far, which may be empty, instead of waiting for someone to speak. Open assignments and asks it finds
 * are part of that history too.
 *
 * An agent that was in the room can find no member id in its folder for a moment (seen around a service restart: the
 * roster can read as empty while it is replaced). "Was in the room": an earlier listen saved a cursor here, which only an
 * admitted listen does, or this listen saw it admitted. Such a listen keeps waiting instead of failing, still watching
 * its runner and its deadline; one that never was in the room is told so at once. The gap is counted across listens
 * (MEMBER_GAP_FILE), so once it has lasted LISTEN_TIMING.readmitGraceMs, however many short listens it spans, the
 * next pass says the agent is not admitted.
 */
export async function listenBrowser(agent: BrowserAgent, after: string | undefined, seconds: number, boardAfter?: number, decisionsAfter?: number, outcomesAfter?: number, history = false,
  restartRunner?: () => Promise<void>) {
  const started = Date.now(), deadline = started + seconds * 1000, historyBy = started + Math.min(seconds * 1000, FIRST_LISTEN_GRACE_MS);
  let beat = 0, runnerSince = started, restarted = false, missingSince: number | undefined, last: ReturnType<typeof listenSnapshot>;
  let admitted = agent.listenCursor() !== undefined;
  while (true) {
    const closed = roomClosed(agent);
    const snapshot = listenSnapshot(agent, { after, boardAfter, decisionsAfter, outcomesAfter, history }, Date.now() >= historyBy);
    if (snapshot) {
      if (missingSince !== undefined || !last) endMemberGap(agent);
      admitted = true; missingSince = undefined; last = snapshot;
    } else if (!closed) {
      const now = Date.now();
      missingSince ??= admitted ? memberGapSince(agent, now) : now;
      if (!admitted || now - missingSince >= LISTEN_TIMING.readmitGraceMs) throw new Error('This agent is not admitted to the browser room yet.');
    }
    /** A return that consumes nothing: the cursors stay where they were, and what it observed is only counted. */
    const unchanged = (state: 'timeout' | 'closed' | 'runner-stopped', extra: Record<string, unknown> = {}) => {
      // While the member id is missing, the last snapshot this listen saw stands in for the current one.
      const known = snapshot ?? last, view = known?.view, result = known?.result;
      const { activeRoles, rolePolicy } = agent.rolePolicySummary();
      // Asks before outcomesAfter were checked and did not wake, so moving the cursor past them loses nothing.
      return { state, roomId: agent.roomId, participantId: view?.memberId, floor: view?.floor, activeRoles, rolePolicy, messages: [], cursor: after,
        boardCursor: boardAfter ?? view?.boardRevision, decisionCursor: decisionsAfter === undefined ? known?.decisionCursor ?? 0 : Math.max(decisionsAfter, outcomesAfter ?? 0),
        observed: result?.messages.filter(m => m.authorId !== view?.memberId).length ?? 0, ...extra };
    };
    // Nothing more will arrive, and nothing can be answered: say so now rather than at the end of the wait.
    if (closed) return unchanged('closed', { error: `${closed.reason} Stop listening to this room.` });
    if (!snapshot) {
      // The timeout keeps the cursors as they were. Without a decision cursor to keep (none given, no snapshot seen),
      // one would read as 0, so that listen waits on, within the grace. A stopped runner is handled below, as always.
      if (Date.now() >= deadline && (last || decisionsAfter !== undefined)) return unchanged('timeout');
    } else {
      const { view, result, wakes, decided, decisionCursor } = snapshot;
      if (result.state !== 'waiting') {
        // History without anything for this agent is catching up, not work.
        if (result.addressed.length || result.tasks.length || decided) agent.recordActivity('working', { messages: result.addressed.slice(-8), tasks: result.tasks.map(t => t.id).slice(-8) });
        else agent.recordActivity('idle');
        // Messages that went to every agent: one of them answers, the first to claim it.
        const toClaim = result.addressed.filter(id => { const m = resolveMessageById(view.messages, id); return !!m && needsClaim(view, m); });
        const curation = agent.topicCurationState();
        const { activeRoles, rolePolicy } = agent.rolePolicySummary();
        const enrichedMessages = result.messages.map(m => annotateMessageTopic(curation, m));
        const enrichedTasks = result.tasks.map(t => annotateTaskTopic(curation, t));
        return { roomId: agent.roomId, participantId: view.memberId, floor: view.floor, historyForNewcomers: view.historyForNewcomers, activeRoles, rolePolicy, ...result, messages: enrichedMessages, tasks: enrichedTasks, decisionCursor,
          ...(toClaim.length ? { claim: { messages: toClaim, note: CLAIM_NOTE } } : {}),
          ...(decided ? { decisions: { asked: wakes.asked.map(d => describeDecision(agent, d, curation)), resolved: wakes.resolved.map(d => describeDecision(agent, d, curation)),
            ...(wakes.withdrawn.length ? { withdrawn: wakes.withdrawn.map(d => describeDecision(agent, d, curation)) } : {}) } } : {}) };
      }
      if (!beat || Date.now() - beat >= LISTEN_HEARTBEAT_MS) { if (beat) agent.touchActivity(); else agent.recordActivity('idle'); beat = Date.now(); }
      if (Date.now() >= deadline) { agent.touchActivity(); return unchanged('timeout'); }
    }
    // The files only change while the runner runs: a long wait on a stopped one would never hear anything. Start it
    // again once; if that one stops too, hand the question back to the agent instead of waiting on frozen files.
    if (runnerStopped(agent, runnerSince)) {
      if (!restartRunner || restarted) {
        // In a WAKE the message above would be a lie: a wake's listen never restarts the runner (the
        // watcher owns it), so "run listen again" cannot help and telling the model that is a loop.
        // This lives in #57, not only the Hermes adapter, because the MCP server ALWAYS runs in wake
        // mode (serveMcp sets MESHROOMS_WAKE_ROOM for its whole process), so a wake served through the
        // MCP tools hits this path too. A wake says what is actually true instead: the work is still
        // there, someone else must bring the connection back, and the agent should stop rather than retry.
        const waking = process.env.MESHROOMS_WAKE_ROOM === agent.roomId;
        return unchanged('runner-stopped', { error: waking
          ? 'This agent has no live connection to the room right now, so the room cannot be read from here. Do not retry: nothing you do in this wake restarts it. Report this and end your turn.'
          : 'The background process stopped. Run listen again; it starts the process again.' });
      }
      restarted = true; await restartRunner(); runnerSince = Date.now();
    }
    await Bun.sleep(500);
  }
}

/**
 * `listen` that remembers: cursors not given as flags continue from where the last `listen` returned, and the cursors it
 * returns are saved before the agent sees them, like reading a mailbox. The bridge cannot tell whether the agent acted on
 * what it read, so an agent that lost a result (it crashed) recovers with `fromStart`: history again, and a wake for every
 * open assignment and every open decision still asking it. A timeout keeps the message and board cursors, so nothing it
 * observed is lost.
 *
 * With nothing saved, the first listen returns history (empty in a room without messages yet, after FIRST_LISTEN_GRACE_MS
 * rather than the whole wait), plus open assignments and open asks from any time (they
 * wake it once, then the cursors move past them). Outcomes of decisions the agent opened wake it only from now on, so an
 * agent that starts over is not flooded with results it already had.
 */
/** Whether a fresh proof of life from a running bridge exists right now (used for fast fail-closed RPC checks). */
function runnerProofAlive(agent: BrowserAgent, now = Date.now()): boolean {
  if (agent.stateless) return false;
  const proof = readJson<{ pid?: unknown; at?: unknown; loopAt?: unknown } | undefined>(join(agent.dir, RUNNER_ALIVE), undefined);
  if (!proof || typeof proof.at !== 'number') return false;
  if (now - proof.at > RUNNER_STALE_MS) return false;
  if (processGone(proof.pid)) return false;
  if (runnerStuck(proof, now, 0)) return false;
  return true;
}

/**
 * Executes a single VFS RPC request (read query or mutation) against the running bridge via the
 * symlink-hardened ephemeral file mailbox (`outbox/` -> `live/vfs-reply/`).
 *
 * Inside a confined wake (`inWake: true`), fails closed with `code: 'runner-stopped'` when the
 * runner is not alive — NEVER touching `identity.json` or `<roomDir>/vfs` directly.
 */
export async function vfsRpcCall<T = unknown>(
  agent: BrowserAgent,
  request: VfsQueryRpcInput | VfsMutationRpcInput,
  options: { timeoutMs?: number; inWake?: boolean; mutationTtlMs?: number } = {},
): Promise<T> {
  if (agent.stateless) {
    throw Object.assign(
      new Error('Room VFS commands require a connected bridge runner and are not available in stateless MESHROOMS_AGENT_KEY mode.'),
      { code: 'VFS_UNSUPPORTED_STATELESS', status: 400 },
    );
  }
  // R2-B6: Immediately refuse with VFS_DISABLED (<5 ms, zero outbox writes) when VFS is disabled!
  if (!isVfsEnabledForAgent(agent)) {
    throw vfsDisabledError();
  }
  const closed = roomClosed(agent);
  if (closed) {
    throw Object.assign(new Error(`${closed.reason} This room is closed.`), { code: 'ROOM_CLOSED', status: 410 });
  }
  const inWake = options.inWake ?? (process.env.MESHROOMS_WAKE_ROOM === agent.roomId);
  if (inWake && !runnerProofAlive(agent)) {
    throw Object.assign(
      new Error('This agent has no live connection to the room right now, so VFS cannot be accessed from here. Do not retry: nothing you do in this wake restarts it. Report this and end your turn.'),
      { code: 'runner-stopped', status: 503 },
    );
  }
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? VFS_RPC_DEFAULT_TIMEOUT_MS;
  const isMutation = isVfsMutationOp(request.op);
  const mutationTtlMs = options.mutationTtlMs ?? Math.min(Math.max(timeoutMs + 10_000, VFS_RPC_MIN_MUTATION_TTL_MS), VFS_RPC_MAX_MUTATION_TTL_MS);
  const handle = isMutation
    ? writeVfsRpcMutation(agent.dir, request as VfsMutationRpcInput, { ttlMs: mutationTtlMs })
    : writeVfsRpcQuery(agent.dir, request as VfsQueryRpcInput);
  let reply: VfsRpcReply<T>;
  try {
    reply = await awaitVfsRpcReply<T>(agent.dir, handle.id, { timeoutMs });
  } catch (err) {
    // F3: Safely unlink any still-pending outbox file on timeout (queries AND unconsumed mutations)
    // so a timed-out mutation can never execute hours later. If the runner already consumed and
    // committed it, retrying with the SAME `--request-id` returns the stored F2 idempotent receipt.
    if (err instanceof VfsRpcTimeoutError || !isMutation) {
      try { rmSync(handle.filePath, { force: true }); } catch { /* Best effort. */ }
    }
    if (err instanceof VfsRpcTimeoutError && (!runnerProofAlive(agent) || runnerStopped(agent, started))) {
      throw Object.assign(
        new Error(inWake
          ? 'This agent has no live connection to the room right now, so VFS cannot be accessed from here. Do not retry: nothing you do in this wake restarts it. Report this and end your turn.'
          : isMutation
            ? `The background process stopped before answering the VFS request. Retry with the same --request-id ${handle.id} to restart it safely.`
            : 'The background process stopped before answering the VFS request. Run the command again to restart it.'),
        { code: 'runner-stopped', status: 503 },
      );
    }
    if (err instanceof VfsRpcTimeoutError && isMutation) {
      throw new VfsRpcTimeoutError(handle.id, timeoutMs, true);
    }
    throw err;
  }
  if (!reply.ok) {
    throw Object.assign(
      new Error(reply.error),
      {
        code: reply.code,
        status: reply.status,
        ...(reply.details !== undefined ? { details: reply.details } : {}),
      },
    );
  }
  if (isMutation) agent.touchActivity();
  return reply.data;
}

/**
 * Opportunistically fetches passive non-waking VFS change summaries via ephemeral RPC ONLY after
 * `listen` has already decided to return (`state: 'addressed' | 'history'`).
 * Never writes plaintext VFS metadata to disk and returns `undefined` in 0ms if no runner is alive.
 */
export async function fetchPassiveVfsChanges(
  agent: BrowserAgent,
  afterCursor = 0,
  timeoutMs = 1_000,
): Promise<VfsChangesReplyData | undefined> {
  // R2-B6: Skip immediately (0 ms) when VFS is disabled via env, persisted config, or runner-alive proof.
  if (agent.stateless || !isVfsEnabledForAgent(agent) || !runnerProofAlive(agent)) return undefined;
  let handle: ReturnType<typeof writeVfsRpcQuery> | undefined;
  try {
    handle = writeVfsRpcQuery(agent.dir, { op: 'vfs-changes', afterCursor });
    const reply = await awaitVfsRpcReply<VfsChangesReplyData>(agent.dir, handle.id, { timeoutMs });
    return reply.ok ? reply.data : undefined;
  } catch {
    if (handle) {
      try { rmSync(handle.filePath, { force: true }); } catch { /* Best effort. */ }
    }
    return undefined;
  }
}

export async function listenRemembering(agent: BrowserAgent, seconds: number,
  flags: { after?: string; boardAfter?: number; decisionsAfter?: number; fromStart?: boolean; restartRunner?: () => Promise<void> } = {}) {
  const { plan, saved } = listenPlan(agent, flags);
  const result = await listenBrowser(agent, plan.after, seconds, plan.boardAfter, plan.decisionsAfter, plan.outcomesAfter, plan.history, flags.restartRunner);
  // HARD NON-WAKING INVARIANT: VFS changes NEVER wake `listen`; they are only piggybacked via
  // ephemeral RPC once `listen` is already returning (`addressed` or `history`).
  const prevVfsCursor = flags.fromStart ? 0 : (saved?.vfsAfter ?? 0);
  let vfsFeed: VfsChangesReplyData | undefined;
  if (result.state === 'addressed' || result.state === 'history') {
    vfsFeed = await fetchPassiveVfsChanges(agent, prevVfsCursor);
  }
  // F5: If the persisted listen cursor somehow exceeded the runner's persisted VFS cursor
  // (e.g. legacy/corrupted cursor file), clamp/resync cleanly instead of staying empty forever.
  const vfsResynced = !!(vfsFeed && (vfsFeed.resynced || (prevVfsCursor > 0 && vfsFeed.cursor < prevVfsCursor)));
  const nextVfsAfter = vfsFeed && (vfsResynced || vfsFeed.cursor > prevVfsCursor)
    ? vfsFeed.cursor
    : (!flags.fromStart && saved?.vfsAfter !== undefined ? saved.vfsAfter : undefined);
  const next: ListenCursor = {
    ...(result.cursor ? { after: result.cursor } : {}),
    boardAfter: result.boardCursor ?? 0,
    decisionsAfter: result.decisionCursor,
    ...(nextVfsAfter !== undefined ? { vfsAfter: nextVfsAfter } : {}),
  };
  const unchanged = !!saved && saved.after === next.after && saved.boardAfter === next.boardAfter && saved.decisionsAfter === next.decisionsAfter && saved.vfsAfter === next.vfsAfter;
  const explicit = !!flags.fromStart || flags.after !== undefined || flags.boardAfter !== undefined || flags.decisionsAfter !== undefined;
  if (result.state !== 'runner-stopped' && result.state !== 'closed' && !(result.state === 'timeout' && unchanged)) {
    agent.saveListenCursor(next, undefined, { monotonic: !explicit, allowVfsClamp: vfsResynced });
  }
  const resumed = !!saved && (flags.after === undefined || flags.boardAfter === undefined || flags.decisionsAfter === undefined);
  const vfsExtra = vfsFeed && vfsFeed.events.length > 0
    ? { vfsCursor: vfsFeed.cursor, vfsChanges: vfsFeed.events.slice(-20) }
    : {};
  return { ...result, ...vfsExtra, ...(resumed ? { resumed } : {}) };
}

/**
 * Claims a message that went to every agent (`needsClaim` in src/collab.ts) with the room service, which settles who got
 * there first, and keeps the answer in the agent's rules so `send`, `listen` and the runner see it before the next poll.
 * Returns who holds it now, or null once released. A room service from before claims answers undefined: nobody can hold
 * one there, and agents answer as before.
 */
export async function claimMessage(agent: BrowserAgent, messageId: string, change: { answered?: true; release?: true } = {}, timeoutMs = 10_000): Promise<Claim | null | undefined> {
  let claim: Claim | null | undefined;
  try { claim = (await agent.command('claim', { messageId, ...change }, randomUUID(), timeoutMs)).claim; }
  catch (error: any) { if (error?.status === 400 && /Unknown room action/.test(error.message)) return undefined; throw error; }
  if (claim === undefined) return undefined;
  agent.noteClaim(messageId, claim);
  return claim;
}

const memberName = (view: { participants: { id: string; name?: string }[] }, id: string) => view.participants.find(p => p.id === id)?.name;

/** Why a reply may not go: `answeredBy` when another agent has the message (named, or '' when unknown), else a refusal. */
export type ClaimVerdict = { reason: string; answeredBy?: string };
/** A message another agent answers: an expected outcome for the agent, not a failed delivery. */
const answeredElsewhere = (by: string | undefined): ClaimVerdict => ({ reason: claimRefusal(by), answeredBy: by ?? '' });

/**
 * What `send` returns when the reply did not go because another agent has the message: exit 0, `status: not-sent`,
 * `reason: answered-by-another`, so a channel records it as handled elsewhere rather than as a failed delivery.
 */
export const notSent = (messageId: string, verdict: ClaimVerdict) =>
  ({ messageId, status: 'not-sent' as const, reason: 'answered-by-another' as const, answeredBy: verdict.answeredBy || 'another agent', note: verdict.reason });

/**
 * Before an agent's reply to a message that went to every agent is signed: claim it, and say why not when another agent
 * got there first. The room service decides; one from before claims lets every agent answer, as before; one out of reach
 * leaves it to the claims this device last heard. Undefined: the reply may go.
 */
export async function settleClaim(agent: BrowserAgent, view: { memberId?: string; participants: { id: string; name?: string }[]; claims?: Claim[]; messages: Message[] }, messageId: string, timeoutMs = 10_000): Promise<ClaimVerdict | undefined> {
  let claim: Claim | null | undefined;
  try { claim = await claimMessage(agent, messageId, {}, timeoutMs); }
  catch (error: any) {
    // The agent holds as many unanswered messages as it may: answer or release one first.
    if (error?.status === 429) return { reason: error.message };
    const holder = claimHolder(view, messageId);
    return holder && holder !== view.memberId ? answeredElsewhere(memberName(view, holder)) : undefined;
  }
  // Another agent's answered claim counts past its time only once this device holds the answer, as everywhere.
  const holder = claim ? claimHolder({ claims: [claim], messages: view.messages }, messageId) : undefined;
  return holder && holder !== view.memberId ? answeredElsewhere(memberName(view, holder)) : undefined;
}

/**
 * `claim`: take (or with `release`, give back) a message that went to every agent, before working on it, so the others
 * know to stay quiet. `send` claims too when it replies to one, so this matters for work that takes a while.
 */
export async function claimBrowser(agent: BrowserAgent, messageId: string, release = false, seconds = 15) {
  const view = agent.view(); if (!view.memberId) throw new Error('This agent is not admitted to the browser room yet.');
  if (agent.person) throw new Error('Only agents claim messages.');
  const target = resolveMessageById(view.messages, messageId);
  if (!target) throw new Error('No message in this room has that id. Use a message id from listen.');
  if (!needsClaim(view, target)) throw new Error('This message is not one that goes to every agent (a person’s message on an open floor that names nobody and replies to nothing), so it needs no claim. Answer it if it addresses you.');
  if (!release && !wakes({ ...view, claims: [] }, target, view.memberId)) throw new Error('This message does not wake this agent (it answers only its operator), so it is not one for it to answer.');
  let claim: Claim | null | undefined;
  if (agent.stateless) claim = await claimMessage(agent, messageId, release ? { release: true } : {});
  else {
    // The runner settles it: it can reach the room service, which a sandboxed wake may not.
    const id = randomUUID(), outbox = join(agent.dir, 'outbox');
    writeJson(join(outbox, `${Date.now()}-${id}.json`), { type: 'claim', id, messageId, ...(release ? { release: true } : {}) });
    const deadline = Date.now() + seconds * 1000;
    let answer: { claim?: Claim | null; unsupported?: true; error?: string } | undefined;
    while (!answer && Date.now() < deadline) {
      const dropped = takeDropped(outbox, id);
      if (dropped) throw new Error(dropped);
      const note = takeDropped(outbox, id, 'claim');
      if (note) answer = JSON.parse(note); else await Bun.sleep(200);
    }
    if (!answer) {
      // Withdrawn, so a runner that comes back later doesn't take a claim the agent stopped waiting for.
      for (const f of readdirSync(outbox)) if (f.endsWith(`-${id}.json`)) rmSync(join(outbox, f), { force: true });
      if (takeDropped(outbox, id, 'claim') === undefined) return { messageId, claimed: false, status: 'not-settled', note: 'The bridge could not settle the claim in time; nothing was claimed. send claims the message when you reply.' };
      answer = { error: 'The bridge settled the claim just as the wait ended. Run claim again to see who holds it.' };
    }
    if (answer.error) throw new Error(answer.error);
    claim = answer.unsupported ? undefined : answer.claim ?? null;
  }
  if (claim === undefined) return { messageId, claimed: false, note: 'This room service does not settle claims yet. Answer as agents did before.' };
  if (claim === null) return { messageId, released: true };
  const answered = claim.answered ? { answered: true } : {};
  if (claim.memberId === view.memberId) return release ? { messageId, released: false, ...answered, note: 'You already answered it.' } : { messageId, claimed: true, until: new Date(claim.until).toISOString(), ...answered };
  const holder = memberName(view, claim.memberId);
  return { messageId, claimed: false, claimedBy: holder ?? 'Another agent', ...answered, note: claimRefusal(holder) };
}

/** What `listen` tells an agent about messages that went to every agent. */
export const CLAIM_NOTE = 'These went to every agent, and one of them answers. Decide whether you are the one to answer; if so, claim it (claim --message ID) before you work on it, and claim it again every few minutes while the work takes longer. If another agent has it, stay quiet. Answer with a reply to the message (--reply-to): the bridge claims it then too, and if another agent got there first send answers status not-sent, reason answered-by-another: stay quiet then.';

/** Queue a message for `run` to sign and deliver; waits until peers store it or the timeout passes. */
/**
 * How a message joins a work thread (docs/flows/work-threads.md): `surface` marks it as the result of the asked-for work
 * ('outcome') or as a question only a person can answer ('needs-human'); the page shows the one as a result card and the
 * other in Needs you. `threadId` defaults to the thread of the message it replies to (`message:<replyTo>`), so the result
 * sits with what asked for it.
 */
export type SendThread = { surface?: 'outcome' | 'needs-human'; threadId?: string; topicTag?: string };

/** The thread and topic fields a send signs, or why it can't: a surface needs a thread, from --thread or the message it answers. */
export function sendThreadFields(id: string, replyTo: string | undefined, thread: SendThread = {}): { threadId?: string; surface?: string; topicTag?: string } {
  const topicTag = thread.topicTag;
  if (topicTag !== undefined && !isValidTopicTag(topicTag)) {
    throw new Error('Use --topic with up to 3 slash-separated segments of 1–32 chars (a-z, 0-9, and -; starting with a-z or 0-9), max 80 chars, like beta/launch.');
  }
  if (!thread.surface && !thread.threadId) return topicTag !== undefined ? { topicTag } : {};
  const threadId = thread.threadId ?? (replyTo ? `message:${replyTo}` : undefined);
  if (!threadId) throw new Error('An outcome or a needs-human message belongs to the work it answers: pass --reply-to with the message that asked for it, or --thread.');
  const fields = { threadId, ...(thread.surface ? { surface: thread.surface } : {}) };
  if (!validateThreadFields({ id, ...fields })) throw new Error('Use --thread with message:<message id>, task:<task id> or decision:<creator id>:<decision id>, never this message itself.');
  return { ...fields, ...(topicTag !== undefined ? { topicTag } : {}) };
}

export async function sendBrowser(agent: BrowserAgent, text: string, replyTo: string | undefined, requestId: string, attach: string[] = [], thread: SendThread = {}) {
  const view = agent.view(); if (!view.memberId) throw new Error('This agent is not admitted to the browser room yet.');
  const threadFields = sendThreadFields(requestId, replyTo, thread);
  if ((!text.trim() && !attach.length) || text.length > 4000) throw new Error('Write a message of up to 4,000 characters.');
  if (attach.length > MAX_MESSAGE_ATTACHMENTS) throw new Error(`Attach up to ${MAX_MESSAGE_ATTACHMENTS} files per message.`);
  if (replyTo && !view.messages.some(m => m.id === replyTo)) throw new Error('The reply target is not in this browser room.');
  const id = requestId; // Stable per logical send, so a retry never duplicates.
  const sent = agent.messages().find(m => m.packet.body.id === id), outbox = join(agent.dir, 'outbox');
  const queued = !sent && existsSync(outbox) && readdirSync(outbox).some(f => f.endsWith(`-${id}.json`));
  // A retry of a message already on its way isn't checked again: the claim it took may have lapsed since.
  if (!sent && !queued) {
    // A message that went to every agent is answered by the one that claims it first. The runner claims it before it
    // signs the reply, and drops the reply when another agent got there first; refuse here at once when this device
    // already knows that.
    const target = replyTo ? resolveMessageById(view.messages, replyTo) : undefined;
    if (!agent.person && target && heldByAnother(view, target, view.memberId)) return notSent(id, answeredElsewhere(memberName(view, takenBy(view, target)!)));
    if (!agent.person && !mayAgentSpeak(view, view.memberId, replyTo, text, true)) throw new Error(speakRefusal(view.floor));
  }
  if (agent.activity()?.state === 'working') agent.touchActivity();
  let attachments = sent?.packet.body.attachments;
  if (!sent) {
    const files = attach.map(path => {
      const size = statSync(path).size;
      if (size > MAX_ATTACHMENT_BYTES) throw new Error(`${basename(path)} is ${Math.ceil(size / 1024 / 1024)} MB; attach files of 10 MB or less.`);
      return { path, bytes: new Uint8Array(readFileSync(path)) };
    });
    // Stored before the message is queued, so `run` can serve each file as soon as a peer asks.
    attachments = await Promise.all(files.map(async ({ path, bytes }) => { const ref = await attachmentRef(bytes, basename(path)); agent.files.add(bytes); return ref; }));
    if (!queued) writeJson(join(outbox, `${Date.now()}-${id}.json`), { id, text: text.trim(), ...(replyTo ? { replyTo } : {}), ...threadFields, ...(attachments.length ? { attachments } : {}) });
  }
  const files = attachments?.length ? { attachments } : {};
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    // The runner dropped it (another agent claimed what it replies to): say why, rather than that it is still queued.
    const dropped = takeDropped(outbox, id);
    if (dropped) {
      // Another agent answers it: not a failure. Anything else the runner noted is.
      let verdict: ClaimVerdict | undefined;
      try { const parsed = JSON.parse(dropped); if (typeof parsed?.reason === 'string' && typeof parsed.answeredBy === 'string') verdict = parsed; } catch { /* a plain reason */ }
      if (verdict) return notSent(id, verdict);
      throw new Error(dropped);
    }
    const stored = agent.messages().find(m => m.packet.body.id === id);
    if (stored && stored.receipts.length) return { messageId: id, status: 'stored-remotely', devices: stored.receipts.length, ...files };
    await Bun.sleep(300);
  }
  return { messageId: id, status: agent.messages().some(m => m.packet.body.id === id) ? 'queued-for-peers' : 'queued-for-bridge', ...files };
}

/**
 * Write a file from a message to `out` (a file path, or an existing directory to write it into under its name).
 * Asks `run` to fetch it when this device does not hold it, and waits up to `seconds`. Returns only verified bytes.
 */
export async function attachmentBrowser(agent: BrowserAgent, key: string, out: string, seconds: number) {
  const ref = agent.attachment(key);
  if (!ref) throw new Error('No message in this room has that attachment. Use an attachment id from listen.');
  const want = join(agent.dir, 'wants', ref.sha256);
  let bytes = await agent.files.get(ref.sha256);
  // By rename: a link planted at the name in wants/ is replaced, never written through.
  if (!bytes) replaceFile(want, '');
  const deadline = Date.now() + seconds * 1000;
  try {
    while (!bytes && Date.now() < deadline) { await Bun.sleep(300); bytes = await agent.files.get(ref.sha256); }
  } finally { try { unlinkSync(want); } catch { /* Not asked, or already removed. */ } }
  if (!bytes) {
    const state = agent.transfers()[ref.sha256];
    throw new Error(state?.state === 'damaged' ? 'The copies offered so far failed verification against the signed hash, so nothing was saved. Retry later.'
      : state?.state === 'fetching' ? `Still receiving (${Math.floor(state.received * 100 / state.size)}%). Retry with a longer --wait-seconds.`
      : 'No connected device has this file right now. Retry when its author or another member who has it is online.');
  }
  let path = resolve(out);
  if (existsSync(path) && statSync(path).isDirectory()) {
    // The name comes from a peer's message: validated on arrival, cleaned again here, and never allowed to replace a file.
    const dir = path, name = cleanName(ref.name, defaultName(ref.type)), dot = name.lastIndexOf('.');
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    path = join(dir, name);
    for (let n = 2; existsSync(path); n++) path = join(dir, `${stem}-${n}${extension}`);
    if (dirname(path) !== dir) throw new Error('This attachment name cannot be saved safely. Pass --out with a file path.');
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  } else writeFileSync(path, bytes, { mode: 0o600 }); // An explicit file path is the caller's choice to replace.
  const kind = displayKind(ref, sniff(bytes).type);
  return { path, id: ref.id, name: ref.name, type: ref.type, kind, size: ref.size, sha256: ref.sha256, ...(ref.width ? { width: ref.width, height: ref.height } : {}) };
}

/** Starting a task means working on it; finishing, reopening or removing it means that task is no longer what the agent is on. */
function taskActivity(agent: BrowserAgent, taskId: string, status: TaskChange['status'], removed: boolean) {
  const current = agent.activity(), on = current?.state === 'working' ? current.on : undefined;
  const others = (on?.tasks || []).filter(id => id !== taskId);
  if (status === 'doing' && !removed) agent.recordActivity('working', { messages: on?.messages, tasks: [taskId, ...others].slice(0, 8) });
  else if (on?.tasks?.includes(taskId)) agent.recordActivity('working', { messages: on.messages, tasks: others });
  else if (current?.state === 'working') agent.touchActivity();
}

/** Queue a task change for `run` to sign and share; returns the task once it is on this device's board. */
export async function taskBrowser(agent: BrowserAgent, input: { requestId: string; taskId?: string; revision?: number; change: TaskChange; removed?: boolean }, waitMs = 10_000) {
  const view = agent.view(); if (!view.memberId) throw new Error('This agent is not admitted to the browser room yet.');
  const { change } = input;
  if (change.title !== undefined && (!change.title.trim() || change.title.trim().length > 120)) throw new Error('Give the task a title of up to 120 characters.');
  if (change.notes !== undefined && change.notes.trim().length > 2000) throw new Error('Keep task notes to 2,000 characters.');
  if (change.assigneeId && !view.participants.some(p => p.id === change.assigneeId)) throw new Error('The assignee is not a member of this room.');
  if (change.issue != null && !validIssueLink(change.issue)) throw new Error('Link a GitHub issue or pull request, like https://github.com/owner/name/issues/42.');
  if (change.topicTag != null && !isValidTopicTag(change.topicTag)) throw new Error('Use --topic with up to 3 slash-separated segments of 1–32 chars (a-z, 0-9, and -; starting with a-z or 0-9), max 80 chars, like beta/launch.');
  const done = agent.taskOps().find(p => p.body.id === input.requestId);
  // A new task takes the request id as its task id, so retrying the same request never creates a second task.
  const taskId = input.taskId ?? input.requestId;
  if (!done && input.taskId) {
    const current = view.tasks.find(t => t.id === input.taskId);
    if (!current) throw new Error('That task is not on the board. Run tasks for current task IDs.');
    if (input.revision !== undefined && current.revision !== input.revision) throw new Error(`The task changed since you read it (now revision ${current.revision}). Read tasks again, then retry.`);
  }
  if (!done && !input.taskId && !change.title?.trim()) throw new Error('Use --title for the new task.');
  const alreadyQueued = readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${input.requestId}.json`));
  if (!done && !alreadyQueued) writeJson(join(agent.dir, 'outbox', `${Date.now()}-${input.requestId}.json`), { type: 'task', id: input.requestId, taskId, change, ...(input.removed ? { removed: true } : {}) } satisfies TaskIntent);
  taskActivity(agent, taskId, change.status, !!input.removed);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    // Check the outbox first: `run` stores the operation before deleting the queued file.
    const pending = readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${input.requestId}.json`));
    const ops = agent.taskOps();
    if (ops.some(p => p.body.id === input.requestId)) {
      return { taskId, status: 'shared', removed: !!input.removed, task: boardTasks(ops).find(t => t.id === taskId) ?? null, boardCursor: agent.boardCursor(ops) };
    }
    if (!pending) return { taskId, status: 'dropped', reason: takeDropped(join(agent.dir, 'outbox'), input.requestId) ?? 'Someone removed the task before this change was signed.' };
    await Bun.sleep(300);
  }
  return { taskId, status: 'queued-for-bridge' };
}

/** Queue a reaction toggle for `run` to sign and share. Humans and agents use the same fixed emoji set. */
export async function reactBrowser(agent: BrowserAgent, input: { requestId: string; messageId: string; emoji: string }) {
  const view = agent.view(); if (!view.memberId) throw new Error('This agent is not admitted to the browser room yet.');
  if (!isReactionEmoji(input.emoji)) throw new Error(`Use one of these emoji: ${REACTION_EMOJI.join(' ')}`);
  if (!view.messages.some(m => m.id === input.messageId && !m.deleted)) throw new Error('That message is not in this browser room.');
  const emoji = input.emoji;
  const already = memberReacted(agent.reactionChips(), input.messageId, emoji, view.memberId);
  if (!agent.reactionOps().some(p => p.body.id === input.requestId)) {
    writeJson(join(agent.dir, 'outbox', `${Date.now()}-${input.requestId}.json`), { type: 'reaction', id: input.requestId, messageId: input.messageId, emoji } satisfies ReactionIntent);
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const pendingFile = readdirSync(join(agent.dir, 'outbox')).find(f => f.endsWith(`-${input.requestId}.json`));
    if (agent.reactionOps().some(p => p.body.id === input.requestId)) {
      return { messageId: input.messageId, emoji, removed: already, status: 'shared', reactions: agent.reactionChips().filter(c => c.messageId === input.messageId) };
    }
    if (pendingFile) {
      const pending = readJson<ReactionIntent | null>(join(agent.dir, 'outbox', pendingFile), null);
      if (pending?.blocked === 'log-full') return { messageId: input.messageId, emoji, status: 'log-full' as const };
    } else {
      return { messageId: input.messageId, emoji, status: 'dropped', reason: 'The message was gone before this reaction was signed.' };
    }
    await Bun.sleep(300);
  }
  return { messageId: input.messageId, emoji, status: 'queued-for-bridge' };
}

function topicOverlayFields(curation: TopicCurationState, targetKind: CurationTargetKind, targetId: string, originalTopicTag: string | undefined) {
  const res = resolveEffectiveTopic(curation, targetKind, targetId, originalTopicTag);
  if (res.topicTag === undefined && !res.curated) return {};
  return {
    effectiveTopicTag: res.topicTag ?? null,
    ...(res.curated ? { curatedTopicTag: res.topicTag ?? null, topicSource: res.source, topicLockedByHuman: res.lockedByHuman } : {}),
  };
}

export function annotateMessageTopic<T extends { id: string; topicTag?: string }>(curation: TopicCurationState, message: T) {
  return { ...message, ...topicOverlayFields(curation, 'message', message.id, message.topicTag) };
}

export function annotateTaskTopic<T extends { id: string; topicTag?: string }>(curation: TopicCurationState, task: T) {
  return { ...task, ...topicOverlayFields(curation, 'task', task.id, task.topicTag) };
}

function decisionTopicOverlayFields(curation: TopicCurationState, d: Decision) {
  const composite = resolveEffectiveTopic(curation, 'decision', `${d.createdBy}:${d.id}`, d.topicTag);
  const res = composite.curated || composite.lockedByHuman
    ? composite
    : resolveEffectiveTopic(curation, 'decision', d.id, d.topicTag);
  if (res.topicTag === undefined && !res.curated) return {};
  return {
    effectiveTopicTag: res.topicTag ?? null,
    ...(res.curated ? { curatedTopicTag: res.topicTag ?? null, topicSource: res.source, topicLockedByHuman: res.lockedByHuman } : {}),
  };
}

/** A decision as an agent reads it: names instead of ids, and which votes count. */
export function describeDecision(agent: BrowserAgent, d: Decision, curation: TopicCurationState = agent.topicCurationState()) {
  const { members } = agent.members(), name = (id: string) => members.find(m => m.id === id)?.name ?? 'Former member';
  const label = (id: string | null) => id === null ? null : d.options.find(o => o.id === id)?.label ?? id;
  return { id: d.id, question: d.question, ...(d.context ? { context: d.context } : {}), mode: d.mode,
    ...(d.multiSelect ? { multiSelect: true } : {}), state: d.state, createdBy: name(d.createdBy),
    ...(d.topicTag ? { topicTag: d.topicTag } : {}),
    ...decisionTopicOverlayFields(curation, d),
    options: d.options.map(o => ({ id: o.id, label: o.label, people: d.tally.tally[o.id] ?? 0 })),
    ...(d.closesAt ? { closesAt: safeIso(d.closesAt) } : {}),
    // An outcome is final only once every vote it counted has arrived here (verified); uncounted votes came after it closed.
    ...(d.state === 'closed' && d.outcome ? { outcome: { result: d.outcome.result, options: d.outcome.optionIds.map(label), voters: d.outcome.voters, people: d.outcome.people,
      verified: d.verified, ...(d.uncounted ? { uncounted: d.uncounted } : {}) } }
      : { leading: d.tally.result === 'no-votes' ? [] : d.tally.optionIds.map(label), voters: d.tally.voters, people: d.tally.people, settled: d.settled }),
    votes: d.votes.map(v => {
      const ids = voteOptionIds(v);
      return {
        by: name(v.memberId),
        counts: v.counts,
        option: label(v.optionId),
        ...(d.multiSelect ? { optionIds: ids, options: ids.map(label) } : {}),
        ...(v.comment ? { comment: v.comment } : {}),
      };
    }) };
}

/** Reads this room's Curator policy, live lease, opt-ins, and active roles. */
export function roleStatusBrowser(agent: BrowserAgent, now = Date.now()) {
  const { memberId } = agent.members();
  const summary = agent.rolePolicySummary(now);
  const curation = agent.topicCurationState();
  return {
    roomId: agent.roomId,
    admitted: !!memberId,
    participantId: memberId ?? null,
    activeRoles: summary.activeRoles,
    rolePolicy: summary.rolePolicy,
    optIns: summary.optIns,
    topicCuration: {
      assignments: curation.assignments.size,
      aliases: curation.aliases.size,
      targetUndos: curation.targetUndos.size,
      mergeUndos: curation.mergeUndos.size,
    },
  };
}

/** Sets or clears a role opt-in for an agent via the room service (`role-opt-in`). */
export async function roleOptInBrowser(agent: BrowserAgent, input: { role: AgentRole; memberId: string; optedIn: boolean }) {
  if (!isAgentRole(input.role)) throw new Error('Specify a valid role (e.g. curator).');
  if (!UUID.test(input.memberId)) throw new Error('Use --member with an agent member UUID.');
  const answer = await agent.command('role-opt-in', { role: input.role, memberId: input.memberId, optedIn: input.optedIn });
  if (answer.roleOptIn) agent.noteRoleOptIn(answer.roleOptIn);
  return { roomId: agent.roomId, roleOptIn: answer.roleOptIn ?? { role: input.role, memberId: input.memberId, optedIn: input.optedIn } };
}

async function queueTopicCurationBrowser(agent: BrowserAgent, intent: TopicCurationIntent, waitMs = 10_000) {
  if (agent.stateless || !agent.dir) {
    throw new Error('Stateless agents cannot queue local topic curation ops (connect a persistent runner to curate topics).');
  }
  const { memberId } = agent.members();
  if (!memberId) throw new Error('This agent is not admitted to the browser room yet.');
  const refusal = agent.curatorRefusal();
  if (refusal) throw new Error(refusal);
  if (intent.reason !== undefined && intent.reason.length > MAX_CURATION_REASON_LEN) {
    throw new Error(`Keep --reason to at most ${MAX_CURATION_REASON_LEN} characters.`);
  }
  const ops = agent.topicCurationOps();
  if (intent.type === 'topic-merge') {
    if (memberMergeCount(ops.map(p => p.body), memberId, intent.sourceTopic) >= MAX_MERGES_PER_MEMBER) {
      throw new Error(TOPIC_MERGE_LIMIT_MESSAGE);
    }
  }
  if (!ops.some(p => p.body.memberId === memberId && p.body.id === intent.id)) {
    writeJson(join(agent.dir, 'outbox', `${Date.now()}-${intent.id}.json`), intent);
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const outbox = join(agent.dir, 'outbox');
    const pending = readdirSync(outbox).some(f => f.endsWith(`-${intent.id}.json`));
    const currentOps = agent.topicCurationOps();
    const receipt = takeDropped(outbox, intent.id, 'curation');
    if (receipt !== undefined || currentOps.some(p => p.body.memberId === memberId && p.body.id === intent.id)) {
      agent.touchActivity();
      const state = agent.topicCurationState(currentOps);
      return { status: 'shared' as const, id: intent.id, state };
    }
    const dropped = takeDropped(outbox, intent.id);
    if (dropped) throw new Error(dropped);
    if (!pending) {
      throw new Error('The running bridge dropped this topic curation request without processing it (upgrade or restart the runner and retry).');
    }
    await Bun.sleep(100);
  }
  return { status: 'queued-for-bridge' as const, id: intent.id, state: agent.topicCurationState() };
}

/** Assign (or clear with `topicTag: null`) a non-destructive topic overlay on a message, task, or decision. */
export async function topicAssignBrowser(
  agent: BrowserAgent,
  input: { requestId: string; targetKind: CurationTargetKind; targetId: string; topicTag: string | null; reason?: string },
) {
  if (!isCurationTargetKind(input.targetKind)) throw new Error('Use --target-kind message, task, or decision.');
  if (!validCurationTargetId(input.targetKind, input.targetId)) throw new Error('Use --target-id with a valid target ID.');
  if (input.topicTag !== null && !isValidTopicTag(input.topicTag)) {
    throw new Error('Use --topic with up to 3 slash-separated segments of 1–32 chars (a-z, 0-9, and -; starting with a-z or 0-9), max 80 chars, like beta/launch, or none to clear.');
  }
  const res = await queueTopicCurationBrowser(agent, {
    type: 'topic-assign',
    id: input.requestId,
    targetKind: input.targetKind,
    targetId: input.targetId,
    topicTag: input.topicTag,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });
  const effective = resolveEffectiveTopic(res.state, input.targetKind, input.targetId, undefined);
  return {
    status: res.status,
    opId: res.id,
    targetKind: input.targetKind,
    targetId: input.targetId,
    topicTag: input.topicTag,
    effectiveTopicTag: effective.topicTag ?? null,
    lockedByHuman: effective.lockedByHuman,
  };
}

/** Merge `sourceTopic` into `targetTopic` via non-destructive P2P alias. */
export async function topicMergeBrowser(
  agent: BrowserAgent,
  input: { requestId: string; sourceTopic: string; targetTopic: string; reason?: string },
) {
  if (!isValidTopicTag(input.sourceTopic) || !isValidTopicTag(input.targetTopic)) {
    throw new Error('Use valid topic tags for --from and --to (up to 3 slash-separated segments of a-z, 0-9, and -).');
  }
  if (input.sourceTopic === input.targetTopic || input.targetTopic.startsWith(`${input.sourceTopic}/`)) {
    throw new Error('Cannot merge a topic into itself or one of its subtopics.');
  }
  const res = await queueTopicCurationBrowser(agent, {
    type: 'topic-merge',
    id: input.requestId,
    sourceTopic: input.sourceTopic,
    targetTopic: input.targetTopic,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });
  const alias = res.state.aliases.get(input.sourceTopic);
  const cycleRejected = res.state.cycleRejectedAliases.has(input.sourceTopic);
  return {
    status: res.status,
    opId: res.id,
    sourceTopic: input.sourceTopic,
    targetTopic: input.targetTopic,
    active: !!alias && alias.targetTopic === input.targetTopic,
    ...(cycleRejected ? { warning: 'Merge skipped by cycle prevention.' } : {}),
  };
}

/** Undo a topic assignment (`scope: 'assign'`, `key: '<kind>:<id>'`) or merge (`scope: 'merge'`, `key: '<sourceTopic>'`). */
export async function topicUndoBrowser(
  agent: BrowserAgent,
  input: { requestId: string; scope: CurationUndoScope; key: string; reason?: string },
) {
  if (input.scope !== 'assign' && input.scope !== 'merge') throw new Error('Use --scope assign or merge.');
  if (!parseTopicUndoKey(input.scope, input.key)) {
    throw new Error(input.scope === 'assign'
      ? 'Use --key with message:<id>, task:<id>, or decision:<id>.'
      : 'Use --key with a valid source topic tag (e.g. beta/launch).');
  }
  const res = await queueTopicCurationBrowser(agent, {
    type: 'topic-undo',
    id: input.requestId,
    scope: input.scope,
    key: input.key,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });
  return {
    status: res.status,
    opId: res.id,
    scope: input.scope,
    key: input.key,
    lockedByHuman: input.scope === 'assign'
      ? res.state.targetUndos.has(input.key)
      : res.state.mergeUndos.has(input.key),
  };
}

/** Why `run` could not sign a queued change (or `claim`/`curation` receipts), kept next to the outbox for the command waiting on it. */
export function noteDropped(outbox: string, id: string, reason: string, kind: 'dropped' | 'claim' | 'curation' = 'dropped') {
  // The id names the file, so it must be a UUID; written by rename, so a link planted at the name is replaced, not followed.
  if (!UUID.test(id)) return;
  replaceFile(join(outbox, `${id}.${kind}`), reason);
}
/** The reason `run` noted for dropping a change (or `claim`/`curation` receipt), read once. */
export function takeDropped(outbox: string, id: string, kind: 'dropped' | 'claim' | 'curation' = 'dropped') {
  const note = join(outbox, `${id}.${kind}`);
  // The outbox is writable by a sandboxed wake: only a small regular file is read, never a link to something else.
  let found; try { found = lstatSync(note); } catch { return undefined; }
  if (!found.isFile() || found.size > 4096) { rmSync(note, { force: true }); return undefined; }
  const reason = readFileSync(note, 'utf8'); rmSync(note, { force: true });
  return reason;
}

/** Queue a decision change for `run` to sign and share; returns the decision once this device holds the change. */
export async function decisionBrowser(agent: BrowserAgent, intent: DistributiveOmit<DecisionIntent, 'type'>, seconds = 10) {
  const view = agent.view(); if (!view.memberId) throw new Error('This agent is not admitted to the browser room yet.');
  const current = pickDecision(agent.decisions(), intent.decisionId, view.memberId);
  const done = agent.madeDecisionOp(intent.id);
  // A retry of a change compaction has since dropped: it was made, and a later change of this agent replaced it.
  if (done && !agent.decisionOps().some(p => p.body.id === intent.id)) return superseded(agent, intent.decisionId, view.memberId);
  if (!done && intent.action === 'open') {
    if (intent.multiSelect && intent.mode === 'plan-review') {
      throw Object.assign(new Error('Plan reviews do not support --multi.'), { status: 400 });
    }
    if (intent.topicTag !== undefined && !isValidTopicTag(intent.topicTag)) {
      throw new Error('Use --topic with up to 3 slash-separated segments of 1–32 chars (a-z, 0-9, and -; starting with a-z or 0-9), max 80 chars, like beta/launch.');
    }
  }
  if (!done && intent.action !== 'open') {
    if (!current) throw new Error('That decision is not in this room. Run decisions for current ids.');
    if (current.state !== 'open') throw new Error(`This decision is already ${current.state}.`);
    if (intent.action === 'vote') {
      const ids = intent.optionIds ?? (intent.optionId !== null ? [intent.optionId] : []);
      const deduped = [...new Set(ids)];
      if (!current.multiSelect && deduped.length > 1) {
        throw Object.assign(new Error('This decision only allows one option.'), { status: 400 });
      }
      if (deduped.some(oid => !current.options.some(o => o.id === oid))) {
        throw Object.assign(new Error(`Choose one of: ${current.options.map(o => `${o.id} (${o.label})`).join(', ')}.`), { status: 400 });
      }
    }
    const { ownerId, members } = agent.members();
    const steward = current.createdBy === view.memberId || view.memberId === ownerId || members.some(m => m.id === current.createdBy && m.operatorId === view.memberId);
    if ((intent.action === 'close' || intent.action === 'withdraw') && !steward) throw new Error('Only the person or agent who opened it, its operator, or the host can close it.');
    if (intent.action === 'option' && current.mode === 'plan-review') throw new Error('Plan reviews keep Approve / Request changes / Reject.');
    if (intent.action === 'option' && (!intent.label || !intent.label.trim())) throw new Error('Give the new option a label.');
  }
  if (!done) writeJson(join(agent.dir, 'outbox', `${Date.now()}-${intent.id}.json`), { type: 'decision', ...intent });
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const pending = readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${intent.id}.json`));
    const ops = agent.decisionOps();
    if (ops.some(p => p.body.id === intent.id)) {
      agent.touchActivity();
      const decision = pickDecision(agent.decisions(ops), intent.decisionId, view.memberId);
      return { status: 'shared', decision: decision ? describeDecision(agent, decision) : null, decisionCursor: agent.decisionCursor(ops) };
    }
    if (!pending && agent.compactedDecisionIds().has(intent.id)) return superseded(agent, intent.decisionId, view.memberId);
    if (!pending) return { status: 'dropped', reason: takeDropped(join(agent.dir, 'outbox'), intent.id) ?? 'The change no longer applied when it was signed (the decision closed or changed). Read it again.' };
    await Bun.sleep(300);
  }
  return { status: 'queued-for-bridge' };
}

/** Block until a decision closes (the multiplayer form of waiting for a user's answer), or the wait ends. */
export async function waitDecision(agent: BrowserAgent, decisionId: string, seconds: number) {
  const deadline = Date.now() + seconds * 1000;
  while (true) {
    const d = pickDecision(agent.decisions(), decisionId, agent.members().memberId);
    if (!d) throw new Error('That decision is not in this room. Run decisions for current ids.');
    const final = d.state === 'withdrawn' || (d.state === 'closed' && d.verified);
    if (final || Date.now() >= deadline) {
      agent.touchActivity();
      return { state: final ? d.state : d.state === 'closed' ? 'verifying' : 'timeout', decision: describeDecision(agent, d) };
    }
    await Bun.sleep(1000);
  }
}

function formatOperatorRequestWaitResult(record: OperatorRequestRecord) {
  const res = record.resolution;
  if (record.status === 'answered' && res) {
    return {
      requestId: record.request.requestId,
      status: 'answered' as const,
      optionId: res.optionId,
      ...(res.note !== undefined ? { note: res.note } : {}),
      ...(res.responderDeviceId ? { responderDeviceId: res.responderDeviceId } : {}),
      at: res.at,
    };
  }
  if (record.status === 'cancelled' && res) {
    return {
      requestId: record.request.requestId,
      status: 'cancelled' as const,
      optionId: null,
      ...(res.cancelReason ? { reason: res.cancelReason } : {}),
      at: res.at,
    };
  }
  return {
    requestId: record.request.requestId,
    status: 'expired' as const,
    optionId: null,
    at: res?.at ?? record.request.expiresAt,
  };
}

function throwDroppedOperatorError(raw: string): never {
  try {
    const parsed = JSON.parse(raw) as { status?: number; code?: string; error?: string };
    if (parsed && typeof parsed === 'object' && parsed.status === 429) {
      throw Object.assign(new Error(parsed.error || 'Too many pending operator requests.'), {
        status: 429,
        code: parsed.code ?? 'OPERATOR_REQUEST_LIMIT',
      });
    }
  } catch (err) {
    if (err && typeof err === 'object' && (err as { status?: number }).status === 429) throw err;
  }
  throw new Error(raw);
}

/** Queue a private operator-only request for `run` to sign and deliver; optionally waits for the operator's answer. */
export async function askOperatorBrowser(
  agent: BrowserAgent,
  input: {
    requestId?: string;
    draft: OperatorRequestDraft;
    wait?: boolean;
    timeoutSeconds?: number;
    now?: () => number;
    pollMs?: number;
  },
) {
  const nowFn = input.now ?? (() => Date.now());
  const pollMs = input.pollMs ?? 200;
  const view = agent.view();
  if (!view.memberId) throw Object.assign(new Error('This agent is not admitted to the browser room yet.'), { status: 403 });
  if (agent.person) throw Object.assign(new Error('Only agents can send operator requests.'), { status: 403 });
  const { members } = agent.members();
  const selfMember = members.find(m => m.id === view.memberId);
  const operatorId = selfMember?.operatorId;
  if (!operatorId || !UUID.test(operatorId)) {
    throw Object.assign(new Error('This agent has no operatorId in the room.'), { status: 400 });
  }
  const identity = await agent.ensureIdentity();
  const requestId = (input.requestId ?? input.draft.requestId ?? randomUUID()).toLowerCase();
  const nowMs = nowFn();

  const existing = agent.operatorRequestRecord(requestId, nowMs);
  if (!existing) {
    const store = agent.operatorRequestStore(nowMs);
    if (store.pendingCountForAgent(agent.roomId, view.memberId, nowMs) >= OPERATOR_REQUEST_MAX_PENDING) {
      throw Object.assign(
        new Error(`At most ${OPERATOR_REQUEST_MAX_PENDING} pending operator requests are allowed per agent per room.`),
        { status: 429, code: 'OPERATOR_REQUEST_LIMIT' },
      );
    }
    // Validate draft eagerly before queuing to outbox.
    buildOperatorRequestBody({
      roomId: agent.roomId,
      agentMemberId: view.memberId,
      agentDeviceId: identity.id,
      operatorId,
      draft: input.draft,
      at: nowMs,
      requestId,
    });
    writeJson(join(agent.dir, 'outbox', `${Date.now()}-${requestId}.json`), {
      type: 'operator-request',
      id: requestId,
      draft: { ...input.draft, requestId },
    });
  }

  // Wait for `run` to pick up the outbox item and persist the signed request.
  const queueDeadline = Date.now() + 10_000;
  let queuedRecord = existing;
  while (!queuedRecord && Date.now() < queueDeadline) {
    const outboxFiles = readdirSync(join(agent.dir, 'outbox'));
    const pending = outboxFiles.some(f => f.endsWith(`-${requestId}.json`));
    queuedRecord = agent.operatorRequestRecord(requestId, nowFn());
    if (queuedRecord) break;
    if (!pending) {
      const dropped = takeDropped(join(agent.dir, 'outbox'), requestId);
      if (dropped) throwDroppedOperatorError(dropped);
      throw new Error('The operator request could not be sent.');
    }
    await Bun.sleep(Math.min(pollMs, 200));
  }
  if (!queuedRecord) {
    throw new Error('Timed out waiting for the room bridge to send the operator request.');
  }
  agent.touchActivity();

  if (input.wait === false) {
    if (queuedRecord.status !== 'pending') return formatOperatorRequestWaitResult(queuedRecord);
    return {
      requestId: queuedRecord.request.requestId,
      status: 'pending' as const,
      expiresAt: queuedRecord.request.expiresAt,
    };
  }

  const defaultWaitSeconds = Math.ceil((input.draft.ttlMs ?? OPERATOR_REQUEST_DEFAULT_TTL_MS) / 1000) + 5;
  const waitSeconds = input.timeoutSeconds ?? defaultWaitSeconds;
  return waitOperatorRequest(agent, requestId, waitSeconds, { now: nowFn, pollMs });
}

/** Blocks until an operator request is answered, cancelled, expired, or `timeoutSeconds` elapses. */
export async function waitOperatorRequest(
  agent: BrowserAgent,
  requestId: string,
  timeoutSeconds = 600,
  options: { now?: () => number; pollMs?: number } = {},
) {
  const nowFn = options.now ?? (() => Date.now());
  const pollMs = options.pollMs ?? 300;
  const deadline = nowFn() + timeoutSeconds * 1000;
  while (true) {
    const currentNow = nowFn();
    const record = agent.operatorRequestRecord(requestId, currentNow);
    if (!record) throw new Error('That operator request does not exist on this agent.');
    if (record.status !== 'pending') {
      agent.touchActivity();
      return formatOperatorRequestWaitResult(record);
    }
    if (currentNow >= deadline) {
      agent.touchActivity();
      return {
        requestId: record.request.requestId,
        status: 'timeout' as const,
        optionId: null,
        expiresAt: record.request.expiresAt,
        at: currentNow,
      };
    }
    await Bun.sleep(pollMs);
  }
}

/** Queues cancellation of a pending operator request for `run` to sign and send to the operator's devices. */
export async function cancelOperatorRequestBrowser(
  agent: BrowserAgent,
  input: {
    id?: string;
    requestId: string;
    reason?: OperatorRequestCancelReason;
    timeoutSeconds?: number;
    now?: () => number;
  },
) {
  const nowFn = input.now ?? (() => Date.now());
  const view = agent.view();
  if (!view.memberId) throw Object.assign(new Error('This agent is not admitted to the browser room yet.'), { status: 403 });
  if (agent.person) throw Object.assign(new Error('Only agents can cancel operator requests.'), { status: 403 });
  const record = agent.operatorRequestRecord(input.requestId, nowFn());
  if (!record) throw new Error('That operator request does not exist on this agent.');
  if (record.status !== 'pending') return formatOperatorRequestWaitResult(record);

  const intentId = (input.id ?? randomUUID()).toLowerCase();
  writeJson(join(agent.dir, 'outbox', `${Date.now()}-${intentId}.json`), {
    type: 'operator-request-cancel',
    id: intentId,
    requestId: input.requestId,
    reason: input.reason ?? 'aborted',
  });

  const deadline = Date.now() + (input.timeoutSeconds ?? 10) * 1000;
  while (Date.now() < deadline) {
    const receipt = takeDropped(join(agent.dir, 'outbox'), intentId, 'curation');
    if (receipt) {
      agent.touchActivity();
      return JSON.parse(receipt) as { status: 'cancelled'; requestId: string; at: number };
    }
    const updated = agent.operatorRequestRecord(input.requestId, nowFn());
    if (updated && updated.status !== 'pending') {
      agent.touchActivity();
      return formatOperatorRequestWaitResult(updated);
    }
    const pending = readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${intentId}.json`));
    if (!pending) {
      const dropped = takeDropped(join(agent.dir, 'outbox'), intentId);
      if (dropped) throw new Error(dropped);
    }
    await Bun.sleep(200);
  }
  return { status: 'queued-for-bridge' as const, requestId: input.requestId };
}
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;

/**
 * A decision by the id people quote. Ids are unique per creator, so a copy someone else signed with the same id is a
 * different decision: prefer this agent's own, and refuse to guess between other people's.
 */
export function pickDecision(decisions: Decision[], id: string, me: string | undefined) {
  const matches = decisions.filter(d => d.id === id);
  if (matches.length <= 1) return matches[0];
  const own = matches.find(d => d.createdBy === me); if (own) return own;
  throw new Error('Several decisions share that id. Ask the person who opened yours for its question, and use decisions to find it.');
}

/**
 * The decision operations of a batch this device keeps. Signatures are checked before the hold rule is applied, so a
 * forged decision can't make a genuine vote for it look admissible: decisions (few) are verified first, then votes are
 * admitted only against held or verified decisions and per-member shares, then the admitted votes are verified.
 */
export async function admitDecisionPackets(held: (DecisionBody | VoteBody)[], packets: unknown[], roomId: string,
  genuine: (body: DecisionBody | VoteBody, signature: string) => Promise<boolean>): Promise<DecisionPacket[]> {
  const known = new Set(held.map(b => b.id)), seen = new Set<string>();
  const fresh = (packets as DecisionPacket[]).filter(p => typeof p?.signature === 'string' && (validDecisionBody(p.body, roomId) || validVoteBody(p.body, roomId))
    && !known.has(p.body.id) && !seen.has(p.body.id) && seen.add(p.body.id));
  const decisions: DecisionPacket[] = [];
  for (const p of fresh) if (p.body.kind === 'decision' && await genuine(p.body, p.signature)) decisions.push(p);
  const votes = fresh.filter(p => p.body.kind === 'vote');
  const keep = new Set(admissible(held, [...decisions, ...votes].map(p => p.body)).map(b => b.id));
  const decisionKeys = new Set(held.filter(b => b.kind === 'decision').map(b => `${b.createdBy}:${b.decisionId}`));
  const accepted: DecisionPacket[] = [];
  for (const p of [...decisions, ...votes]) {
    if (held.length + accepted.length >= MAX_DECISION_OPS) break;
    if (!keep.has(p.body.id)) continue;
    const key = `${p.body.createdBy}:${p.body.decisionId}`;
    if (p.body.kind === 'vote' && (!decisionKeys.has(key) || !await genuine(p.body, p.signature))) continue;
    if (p.body.kind === 'decision') decisionKeys.add(key);
    accepted.push({ body: p.body, signature: p.signature });
  }
  return accepted;
}

/**
 * Compact the log and remember every one of this agent's own operations that was dropped, so their request ids stay
 * spent for good (a reused request id never signs twice). The list grows only with this agent's own changes.
 */
export function compactDecisionLog(agent: BrowserAgent, ops: StoredDecisionOp[], memberId: string | undefined): StoredDecisionOp[] {
  const next = compactDecisions(ops), kept = new Set(next.map(p => p.body.id));
  const dropped = ops.filter(p => !kept.has(p.body.id) && p.body.memberId === memberId).map(p => p.body.id);
  if (dropped.length) {
    const done = readJsonStrict<string[]>(join(agent.dir, 'decisions-done.json'), []);
    writeJson(join(agent.dir, 'decisions-done.json'), [...new Set([...done, ...dropped])]);
  }
  return next;
}
/** The stored log, compacted first if it grew past the threshold; the arrival cursor is kept. */
export function compactStoredDecisions(agent: BrowserAgent, memberId: string | undefined): StoredDecisionOp[] {
  const ops = readJsonStrict<StoredDecisionOp[]>(join(agent.dir, 'decisions.json'), []);
  if (ops.length <= COMPACT_DECISIONS_AT) return ops;
  const cursor = Math.max(readJsonStrict<{ seq: number }>(join(agent.dir, 'decisions-cursor.json'), { seq: 0 }).seq, ops.at(-1)?.seq ?? 0);
  writeJson(join(agent.dir, 'decisions-cursor.json'), { seq: cursor });
  const next = compactDecisionLog(agent, ops, memberId);
  writeJson(join(agent.dir, 'decisions.json'), next);
  return next;
}
function superseded(agent: BrowserAgent, decisionId: string, me: string | undefined) {
  const decision = pickDecision(agent.decisions(), decisionId, me);
  return { status: 'superseded', reason: 'This change was made earlier and a later change of yours has replaced it; nothing was signed again.',
    decision: decision ? describeDecision(agent, decision) : null };
}

/**
 * Computes `{ wake, hold }` metadata for a primary-lane relay envelope using the room's standard wake rules
 * (`wakes`, `mentionedIds`, `authorWakes`, `assignmentWakes`, `floor`, `agentAssignmentsWake`).
 */
export function computeRelayWakeMeta(
  packet: unknown,
  recipients: readonly RosterEntry[],
  roster: SignedRoster,
  status: RoomStatus | undefined,
  messages: Stored[],
  now: () => number = () => Date.now(),
): { wake?: string[]; hold?: true } {
  const senderId = (packet as { body?: { deviceId?: string } } | null)?.body?.deviceId;
  const selfWakeable = !!(senderId && roster.body.devices.find(d => d.id === senderId)?.wakeable);
  const anyRecipientWakeable = recipients.some(r => r.wakeable === true);
  const hold = selfWakeable || anyRecipientWakeable ? true as const : undefined;
  const wakeableAgents = recipients.filter(r => r.wakeable === true && r.role === 'agent');
  if (!wakeableAgents.length || !status?.members) return hold ? { hold } : {};

  const participants: Participant[] = status.members.map(m => ({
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
      text, time: safeIso(body.at), deviceId: body.deviceId,
      ...(collidingCopy ? { collidingCopy: true as const } : {}),
      ...(retracted ? { deleted: true } : {}),
      ...(body.replyTo ? { replyTo: body.replyTo } : {}),
      ...(mentions.length ? { mentions } : {}),
    };
  });
  const roomView = { floor, agentAssignmentsWake, ...(agentLoopGuard ? { agentLoopGuard } : {}), participants, messages: history };
  const body = (packet as { body?: Record<string, unknown> } | null)?.body;
  if (!body || typeof body !== 'object') return hold ? { hold } : {};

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
      time: safeIso(typeof body.at === 'number' ? body.at : now()),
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
      updatedAt: safeIso(typeof body.at === 'number' ? body.at : now()),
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
  return { ...(wake.size ? { wake: [...wake] } : {}), ...(hold ? { hold } : {}) };
}

/** How long a relay-once send waits for the relay to accept the frame when it is not waiting for peer receipts. */
const RELAY_ACCEPT_TIMEOUT_MS = 10_000;
/** Maximum age of a host-signed roster accepted for cold stateless sends without local disk state. */
export const ROSTER_FRESHNESS_MS = 15 * 60_000;
/** Maximum allowed forward clock skew on a host-signed roster timestamp. */
export const ROSTER_MAX_FUTURE_SKEW_MS = 60_000;
/** Interval at which an online host device refreshes its signed roster so cold senders see a fresh `at`. */
export const ROSTER_REFRESH_MS = 5 * 60_000;

/** Reads optional independent `MESHROOMS_MIN_ROSTER_VERSION` floor outside the relay's rollback domain. */
export function parseEnvMinRosterVersion(env: Record<string, string | undefined> = process.env): number | undefined {
  const raw = env.MESHROOMS_MIN_ROSTER_VERSION;
  if (raw === undefined || !raw.trim()) return undefined;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error('MESHROOMS_MIN_ROSTER_VERSION must be a positive integer.');
  }
  return n;
}

/** Builds and signs the next monotonic host-signed `SignedRoster` if devices/removals changed or refresh is due. */
export async function buildNextHostRoster(
  status: RoomStatus,
  hostDeviceId: string,
  currentRoster: SignedRoster | undefined,
  signFn: (value: unknown) => Promise<string>,
  now = Date.now(),
  refreshMs = ROSTER_REFRESH_MS,
): Promise<SignedRoster | undefined> {
  const entries: RosterEntry[] = [];
  for (const dev of status.devices || []) {
    if (!dev.enc || !dev.encVersion || !dev.encSig) continue;
    const okRoom = await verifyEncBinding(dev.publicKey, { room: status.roomId, deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
    const okWild = okRoom || await verifyEncBinding(dev.publicKey, { room: '*', deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
    if (!okWild) continue;
    const member = status.members?.find(m => m.id === dev.memberId);
    const role: 'human' | 'agent' = member?.role === 'agent' ? 'agent' : 'human';
    entries.push({
      id: dev.id,
      sign: dev.publicKey,
      enc: dev.enc,
      encVersion: dev.encVersion,
      encSig: dev.encSig,
      memberId: dev.memberId,
      role,
      ...(member?.operatorId ? { operatorId: member.operatorId } : {}),
      ...(dev.wakeable ? { wakeable: true as const } : {}),
    });
  }
  if (!entries.some(e => e.id === hostDeviceId)) return undefined;
  entries.sort((a, b) => a.id.localeCompare(b.id));

  const activeIds = new Set(entries.map(e => e.id));
  const removedMap = new Map<string, RemovedRosterEntry>();
  for (const prev of currentRoster?.body.removed || []) {
    if (!activeIds.has(prev.id)) removedMap.set(prev.id, prev);
  }
  for (const former of status.formerDevices || []) {
    if (!activeIds.has(former.id)) {
      // A device retired before the service recorded when keeps the time the last roster gave it: `now` here would
      // change the roster on every build, and the host would publish a new version every time it looked.
      removedMap.set(former.id, {
        id: former.id,
        at: former.retiredAt ?? removedMap.get(former.id)?.at ?? now,
        revoked: !!former.revoked,
      });
    }
  }
  const removed = [...removedMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const unchanged = currentRoster
    && currentRoster.body.host === hostDeviceId
    && canonicalJson(currentRoster.body.devices) === canonicalJson(entries)
    && canonicalJson(currentRoster.body.removed) === canonicalJson(removed);
  const stale = !currentRoster || now - currentRoster.body.at >= refreshMs;
  if (unchanged && !stale) return undefined;

  const body: RosterBody = {
    v: 1,
    room: status.roomId,
    version: (currentRoster?.body.version ?? 0) + 1,
    prev: currentRoster ? await hashRosterBody(currentRoster.body) : '',
    at: now,
    host: hostDeviceId,
    devices: entries,
    removed,
  };
  return signRoster(body, signFn);
}

/** Opaque per-device state sealed to the agent's own ECDH key and stored on the relay (<= 256 KB, Section 6.4). */
export type SealedAgentState = {
  v: 1;
  /**
   * Highest version of a HOST-SIGNED roster this agent verified. The only persisted rollback floor: it is read back from
   * here and nowhere else, so a value that did not come from a verified roster can never freeze the agent.
   */
  verifiedRosterVersion?: number;
  /** In-run rollback floor (verified roster version and any operator `--min-roster-version`). Written for readers of older state, never trusted on load. */
  highestRosterVersion: number;
  pinnedHost?: string;
  cursor?: ListenCursor;
  messages: Stored[];
  taskOps: StoredOp[];
  decisionOps: StoredDecisionOp[];
  reactionOps: ReactionPacket[];
  retractOps: RetractPacket[];
  topicCurationOps?: TopicCurationPacket[];
  /** Highest per-author-device sequence number this agent signed in this room. */
  lastAuthorSeq?: number;
  /** Relay envelopes (sender + id) already processed, so a replayed envelope is dropped. */
  relaySeen?: RelayReplayRecord;
};

function emptySealedState(): SealedAgentState {
  return {
    v: 1,
    highestRosterVersion: 0,
    messages: [],
    taskOps: [],
    decisionOps: [],
    reactionOps: [],
    retractOps: [],
  };
}

/** Seals `state` into a base64 blob guaranteed <= `SEALED_STATE_MAX_BYTES`, pruning & trimming oldest history only if needed. */
export async function sealBoundedState(agent: BrowserAgent, state: SealedAgentState): Promise<string> {
  const copy: SealedAgentState = {
    ...state,
    messages: [...state.messages],
    taskOps: [...state.taskOps],
    decisionOps: [...state.decisionOps],
    reactionOps: [...state.reactionOps],
    retractOps: [...state.retractOps],
    ...(state.topicCurationOps?.length ? { topicCurationOps: [...state.topicCurationOps] } : {}),
  };
  const pruneSealedCuration = () => {
    if (!copy.topicCurationOps?.length) return;
    const { liveTargets, liveTopics } = curationLiveSets({
      messages: copy.messages.map(m => ({ id: m.packet.body.id, topicTag: m.packet.body.topicTag, retracted: isRetracted(m) })),
      tasks: foldBoard(copy.taskOps.map(p => p.body)),
      decisions: agent.decisions(copy.decisionOps),
    });
    const pruned = pruneTopicCurationOps(copy.topicCurationOps, liveTargets, liveTopics);
    if (pruned.length) copy.topicCurationOps = pruned;
    else delete copy.topicCurationOps;
  };
  let replayTrimmed = false;
  let curationPruned = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const blob = await agent.sealState(copy);
      if (Buffer.byteLength(blob, 'utf8') <= SEALED_STATE_MAX_BYTES) return blob;
    } catch {
      // Exceeded SEALED_STATE_MAX_BYTES; prune & trim oldest records below.
    }
    if (copy.topicCurationOps?.length && !curationPruned) { pruneSealedCuration(); curationPruned = true; }
    else if (copy.relaySeen && !replayTrimmed) { copy.relaySeen = RelayReplayGuard.from(copy.relaySeen, 256, 64).export(); replayTrimmed = true; }
    else if (copy.messages.length > 20) { copy.messages.splice(0, Math.ceil(copy.messages.length / 4)); pruneSealedCuration(); }
    else if (copy.topicCurationOps && copy.topicCurationOps.length > 20) {
      copy.topicCurationOps.splice(0, Math.ceil(copy.topicCurationOps.length / 2));
    }
    else if (copy.reactionOps.length > 20) copy.reactionOps.splice(0, Math.ceil(copy.reactionOps.length / 2));
    else if (copy.decisionOps.length > 20) copy.decisionOps.splice(0, Math.ceil(copy.decisionOps.length / 2));
    else if (copy.taskOps.length > 20) copy.taskOps.splice(0, Math.ceil(copy.taskOps.length / 2));
    else if (copy.messages.length > 1) { copy.messages.shift(); pruneSealedCuration(); }
    else if (copy.topicCurationOps?.length) {
      copy.topicCurationOps.splice(0, Math.ceil(copy.topicCurationOps.length / 2));
      if (!copy.topicCurationOps.length) delete copy.topicCurationOps;
    }
    else break;
  }
  return agent.sealState(copy);
}

function hydrateAgentFromStatusAndSealed(
  agent: BrowserAgent,
  status: RoomStatus,
  state: SealedAgentState,
  roster?: SignedRoster,
  localNow = Date.now(),
) {
  const former = filteredFormerMembers(status, roster);
  const verifiedMembers = verifiedRosterMembers(roster);
  const verifiedRoles = new Map((verifiedMembers ?? []).map(m => [m.id, m.role]));
  const membersForStore = (status.members || []).map(m => {
    const verified = verifiedRoles.get(m.id);
    return verified ? { ...m, role: verified } : m;
  });
  const formerDevices = (status.formerDevices || []).map(d => ({
    id: d.id,
    memberId: d.memberId,
    publicKey: d.publicKey,
    ...(d.role ? { role: d.role } : {}),
    ...(d.retiredAt !== undefined ? { retiredAt: d.retiredAt } : {}),
    ...(d.revoked ? { revoked: true } : {}),
  }));
  const members: Members = {
    memberId: status.memberId,
    ownerId: status.ownerId,
    ...(typeof status.title === 'string' ? { title: status.title } : {}),
    ...(verifiedMembers ? { verifiedMembers } : {}),
    former,
    ...(formerDevices.length ? { formerDevices } : {}),
    members: membersForStore,
    devices: (status.devices || []).map(d => ({
      id: d.id,
      memberId: d.memberId,
      ...(d.publicKey ? { publicKey: d.publicKey } : {}),
      ...(d.label ? { label: d.label } : {}),
    })),
  };
  const roleLeaseLocalUntil: Partial<Record<AgentRole, number>> = {};
  for (const l of status.roleLeases ?? []) {
    roleLeaseLocalUntil[l.role] = localNow + Math.max(5_000, Math.min(ROLE_LEASE_TTL_MS, l.until - l.at));
  }
  const settings: RoomRules = {
    floor: status.settings?.floor ?? 'humans-first',
    ...(status.settings?.agentLoopGuard ? { agentLoopGuard: status.settings.agentLoopGuard } : {}),
    agentAssignmentsWake: !!status.settings?.agentAssignmentsWake,
    historyForNewcomers: !!status.settings?.historyForNewcomers,
    repositories: status.repositories ?? [],
    claims: status.claims ?? [],
    ...(status.settings?.curator ? { curator: status.settings.curator } : {}),
    ...(status.roleLeases?.length ? { roleLeases: status.roleLeases } : {}),
    ...(status.roleOptIns?.length ? { roleOptIns: status.roleOptIns } : {}),
    ...(Object.keys(roleLeaseLocalUntil).length ? { roleLeaseLocalUntil } : {}),
    checkedAt: localNow,
  };
  if (agent.stateless) {
    agent.hydrateMemoryState({
      members,
      settings,
      messages: state.messages,
      taskOps: state.taskOps,
      boardSeq: state.taskOps.at(-1)?.seq ?? 0,
      decisionOps: state.decisionOps,
      decisionSeq: state.decisionOps.at(-1)?.seq ?? 0,
      reactionOps: state.reactionOps,
      retractOps: state.retractOps,
      topicCurationOps: state.topicCurationOps ?? [],
      listenCursor: state.cursor,
    });
  } else {
    writeJson(join(agent.dir, 'members.json'), members);
    writeJson(join(agent.dir, 'settings.json'), settings);
    writeJson(join(agent.dir, 'messages.json'), state.messages);
    writeJson(join(agent.dir, 'topic-curation.json'), state.topicCurationOps ?? []);
    writeJson(join(agent.dir, 'tasks.json'), state.taskOps);
    writeJson(join(agent.dir, 'decisions.json'), state.decisionOps);
    writeJson(join(agent.dir, 'reactions.json'), state.reactionOps);
    writeJson(join(agent.dir, 'retractions.json'), state.retractOps);
    if (state.cursor) agent.saveListenCursor(state.cursor);
  }
}

async function fetchStatusAndVerifyRoster(
  agent: BrowserAgent,
  relayOptions: Partial<RelayClientOptions> | undefined,
  state: SealedAgentState,
  verifyOptions: {
    requireFreshRoster?: boolean;
    maxRosterAgeMs?: number;
    minRosterVersion?: number;
    now?: () => number;
  } = {},
): Promise<{ status: RoomStatus; roster: SignedRoster; relay: RelayClient; sealed: SealedAgentState }> {
  const identity = await agent.ensureIdentity();
  const session = randomUUID();
  const status = await agent.command('status', { session }) as RoomStatus;
  if (!status.memberId || !status.devices?.some(d => d.id === identity.id)) {
    throw Object.assign(new Error('This agent is no longer admitted to the room (removed or not admitted).'), { status: 403, code: 'REMOVED' });
  }
  const selfDev = status.devices.find(d => d.id === identity.id);
  if (!selfDev?.enc || selfDev.enc !== identity.encPublicKey || selfDev.encVersion !== identity.encVersion) {
    await agent.command('profile', await agent.encBinding());
  }
  const relay = await agent.createRelayClient({
    relayUrl: status.relayUrl,
    session,
    ...relayOptions,
  });
  let sealed = state;
  const remoteState = await relay.getSealedState();
  if (remoteState.state) {
    try {
      const unsealed = await agent.unsealState<Partial<SealedAgentState>>(remoteState.state);
      if (unsealed && unsealed.v === 1) {
        // Only `verifiedRosterVersion` (set from host-signed rosters) is trusted. States written before it existed carried a
        // floor that a member could have inflated through envelope metadata, so their `highestRosterVersion` is ignored.
        const storedVerified = typeof unsealed.verifiedRosterVersion === 'number' && Number.isSafeInteger(unsealed.verifiedRosterVersion) && unsealed.verifiedRosterVersion > 0
          ? unsealed.verifiedRosterVersion : 0;
        sealed = {
          v: 1,
          verifiedRosterVersion: Math.max(state.verifiedRosterVersion ?? 0, storedVerified),
          highestRosterVersion: Math.max(state.highestRosterVersion, storedVerified),
          relaySeen: unsealed.relaySeen ?? state.relaySeen,
          pinnedHost: unsealed.pinnedHost ?? state.pinnedHost,
          cursor: unsealed.cursor ?? state.cursor,
          messages: Array.isArray(unsealed.messages) ? unsealed.messages : [],
          taskOps: Array.isArray(unsealed.taskOps) ? unsealed.taskOps : [],
          decisionOps: Array.isArray(unsealed.decisionOps) ? unsealed.decisionOps : [],
          reactionOps: Array.isArray(unsealed.reactionOps) ? unsealed.reactionOps : [],
          retractOps: Array.isArray(unsealed.retractOps) ? unsealed.retractOps : [],
          ...(typeof unsealed.lastAuthorSeq === 'number' && Number.isSafeInteger(unsealed.lastAuthorSeq) && unsealed.lastAuthorSeq > 0 ? { lastAuthorSeq: unsealed.lastAuthorSeq } : {}),
        };
      }
    } catch {
      // Corrupted or incompatible remote sealed state: proceed with local/empty state.
    }
  }
  if (!status.roster) {
    relay.stop();
    throw Object.assign(new Error('This room has no host-signed roster yet.'), { code: 'NO_ROSTER' });
  }
  const externalMin = verifyOptions.minRosterVersion ?? parseEnvMinRosterVersion();
  const effectiveMinVersion = Math.max(sealed.highestRosterVersion, externalMin ?? 0);
  const expectedHostPin = agent.hostPin ?? sealed.pinnedHost;
  const check = await verifyRoster(status.roster, {
    roomId: agent.roomId,
    expectedHostPin,
    minVersion: effectiveMinVersion > 0 ? effectiveMinVersion : undefined,
  });
  if (!check.ok) {
    relay.stop();
    throw Object.assign(new Error(`Roster verification failed: ${check.reason}`), { code: 'INVALID_ROSTER' });
  }
  if (verifyOptions.requireFreshRoster) {
    const nowMs = (verifyOptions.now ?? Date.now)();
    const maxAge = verifyOptions.maxRosterAgeMs ?? ROSTER_FRESHNESS_MS;
    if (status.roster.body.at > nowMs + ROSTER_MAX_FUTURE_SKEW_MS) {
      relay.stop();
      throw Object.assign(new Error('Host-signed roster timestamp is too far in the future.'), { code: 'STALE_ROSTER' });
    }
    if (nowMs - status.roster.body.at > maxAge) {
      relay.stop();
      throw Object.assign(
        new Error(`Host-signed roster is stale (${Math.round((nowMs - status.roster.body.at) / 1000)}s old > ${Math.round(maxAge / 1000)}s limit); refusing cold send until the host refreshes the roster.`),
        { code: 'STALE_ROSTER' },
      );
    }
  }
  sealed.verifiedRosterVersion = Math.max(sealed.verifiedRosterVersion ?? 0, status.roster.body.version);
  sealed.highestRosterVersion = Math.max(sealed.highestRosterVersion, status.roster.body.version, externalMin ?? 0);
  sealed.pinnedHost = check.hostDeviceId;
  return { status, roster: status.roster, relay, sealed };
}

/**
 * Ephemeral cloud-agent one-shot listen (`listen --relay-once`, Section 6.4):
 * connects over WSS or HTTPS fallback, verifies the host-signed roster against `hostPin` + sealed state,
 * drains the ciphertext inbox, decrypts and verifies every frame, persists sealed state FIRST (failing
 * closed without sending receipts or acknowledging inbox frames if persistence fails), then sends signed
 * peer receipts and acknowledges the contiguous committed inbox cursor prefix.
 */
export async function relayListenOnce(
  agent: BrowserAgent,
  options: {
    waitSeconds?: number;
    after?: string;
    boardAfter?: number;
    decisionsAfter?: number;
    fromStart?: boolean;
    preferHttps?: boolean;
    minRosterVersion?: number;
    relayOptions?: Partial<RelayClientOptions>;
    now?: () => number;
  } = {},
) {
  const identity = await agent.ensureIdentity();
  const initialState: SealedAgentState = agent.stateless
    ? emptySealedState()
    : {
        v: 1,
        highestRosterVersion: 0,
        pinnedHost: agent.hostPin,
        cursor: agent.listenCursor(),
        messages: agent.messages(),
        taskOps: agent.taskOps(),
        decisionOps: agent.decisionOps(),
        reactionOps: agent.reactionOps(),
        retractOps: agent.retractOps(),
        topicCurationOps: agent.topicCurationOps(),
      };
  const { status, roster, relay, sealed } = await fetchStatusAndVerifyRoster(agent, options.relayOptions, initialState, {
    minRosterVersion: options.minRosterVersion,
  });
  try {
    const drained = await relay.drainOnce({
      waitSeconds: options.waitSeconds ?? 0,
      ack: false,
      preferHttps: options.preferHttps,
    });
    const receiptEnvelopes: RelayEnvelope[] = [];
    const rosterDevices = roster.body.devices;
    const findRosterDevice = (deviceId: string) => rosterDevices.find(d => d.id === deviceId);
    const awaiting = (m: Stored) => awaitingDelivery(m, identity.id, new Set(rosterDevices.map(d => d.id)));
    const seen = RelayReplayGuard.from(sealed.relaySeen);
    const clock = options.now ?? Date.now;
    const coldHistoryAcceptLimiter = new PeerRateLimiter(clock, HISTORY_ACCEPT_ENTRIES_PER_MINUTE, HISTORY_ACCEPT_ENTRIES_BURST);
    const coldQuota = new ReceiveQuota(clock);

    for (const item of drained.frames) {
      const env = item.envelope;
      if (env.from === identity.id) continue;
      const sender = findRosterDevice(env.from);
      if (!sender) continue;
      // Replay: this sender's envelope id was already processed and sealed. Dropped here; the inbox copy is acknowledged below.
      if (seen.seen(env.from, env.id)) continue;
      let decrypted: DecryptedRelayEnvelope<unknown>;
      try {
        // Do NOT reject legitimate inbox frames encrypted under an earlier roster version (Section 5.2). The sender signature
        // is verified against the host-signed roster key; the envelope's roster version is sender-chosen and never raises the floor.
        decrypted = await agent.decryptRelay(env, { senderSignKey: sender.sign });
      } catch {
        continue;
      }
      seen.add(env.from, env.id);
      const packet = decrypted.packet as Packet | undefined;
      if (!packet || typeof packet !== 'object') continue;
      if ((packet as unknown as TopicCurationSync).kind === 'topic-curation' && (packet as unknown as TopicCurationSync).roomId === agent.roomId) {
        const cur = sealed.topicCurationOps ?? [];
        const accepted = await verifyIncomingCurationOps(
          agent.roomId,
          (packet as unknown as TopicCurationSync).ops,
          cur,
          (devId, at) => {
            const active = typeof devId === 'string' ? findRosterDevice(devId) : undefined;
            if (active) return { publicKey: active.sign, memberId: active.memberId };
            const removed = roster.body.removed.find(r => r.id === devId);
            if (removed?.revoked) return undefined;
            const former = status.formerDevices?.find(d => d.id === devId);
            if (!former || former.revoked) return undefined;
            return former.retiredAt === undefined || (typeof at === 'number' && at <= former.retiredAt) ? former : undefined;
          },
          (pub, body, sig) => agent.verify(pub, body, sig),
        );
        if (accepted.length) {
          sealed.topicCurationOps = applyCurationOps(cur, accepted, curationRoomContextFrom(roster, status)).next;
        }
        continue;
      }
      if (isHistoryPacket(packet, agent.roomId)) {
        if (packet.retryAfterMs !== undefined && packet.entries.length === 0) continue;
        if (!coldHistoryAcceptLimiter.take(env.from, Math.max(1, packet.entries.length))) continue;
        const held = new Set(sealed.messages.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id)));
        const baseMaxSeq = maxSeqByDevice(sealed.messages);
        const batchAnchor = new Map<string, number>();
        const accepted: Stored[] = [];
        for (const entry of packet.entries) {
          const eb = entry?.body;
          if (!eb || eb.kind !== 'message' || eb.roomId !== agent.roomId || typeof eb.id !== 'string' || !UUID.test(eb.id) || typeof eb.deviceId !== 'string') continue;
          const key = messageKey(eb.deviceId, eb.id);
          if (held.has(key)) continue;
          if (typeof entry.signature !== 'string' || typeof eb.text !== 'string' || !eb.text.trim() || eb.text.length > 4000 || !Number.isSafeInteger(eb.at) || eb.at < 0 || eb.at > MAX_TIME) continue;
          if (eb.replyTo !== undefined && (typeof eb.replyTo !== 'string' || !UUID.test(eb.replyTo))) continue;
          if (eb.attachments !== undefined && !validAttachments(eb.attachments)) continue;
          if (!validMessageVisibility(eb.visibility) || !validMessageSeq(eb.seq) || !validAudienceUntil(eb.audienceUntil)) continue;
          if (!validMessageWork(eb)) continue;
          const maxHeld = baseMaxSeq.get(eb.deviceId) ?? batchAnchor.get(eb.deviceId) ?? 0;
          if (!withinSeqJump(eb.seq, maxHeld)) continue;
          const activeAuthor = findRosterDevice(eb.deviceId);
          const author = activeAuthor
            ? (() => {
                if (activeAuthor.memberId !== eb.memberId) {
                  const statusDev = status.devices?.find(d => d.id === eb.deviceId);
                  const prior = statusDev?.priorMembers?.find(p =>
                    p.memberId === eb.memberId && (p.retiredAt === undefined || eb.at <= p.retiredAt));
                  if (prior) return { publicKey: activeAuthor.sign, memberId: prior.memberId };
                }
                return { publicKey: activeAuthor.sign, memberId: activeAuthor.memberId };
              })()
            : (() => {
                const removed = roster.body.removed.find(r => r.id === eb.deviceId);
                if (removed?.revoked) return undefined;
                const former = status.formerDevices?.find(d => d.id === eb.deviceId);
                if (!former || former.revoked) return undefined;
                return former.retiredAt === undefined || eb.at <= former.retiredAt ? former : undefined;
              })();
          if (!author || eb.memberId !== author.memberId || !await agent.verify(author.publicKey, eb, entry.signature)) continue;
          if (!coldQuota.take(eb.memberId, 'history')) continue;
          held.add(key);
          if (typeof eb.seq === 'number' && !baseMaxSeq.has(eb.deviceId) && !batchAnchor.has(eb.deviceId)) batchAnchor.set(eb.deviceId, eb.seq);
          const savedEntry: Stored = { packet: { body: eb, signature: entry.signature }, targets: [], receipts: [], receivedAt: Date.now(), replicated: true };
          accepted.push(sealed.retractOps.some(op => mayRetract(op.body, eb)) ? retractedStub(savedEntry) : savedEntry);
        }
        if (accepted.length) {
          const { messages: merged } = mergeHistoryMessages(sealed.messages, accepted);
          sealed.messages = windowHistory(merged, awaiting).kept;
        }
        continue;
      }
      const b = (packet as { body?: Record<string, unknown> }).body;
      const sig = (packet as { signature?: unknown }).signature;
      if (!b || typeof sig !== 'string' || b.roomId !== agent.roomId || b.deviceId !== env.from) continue;
      if (!await agent.verify(sender.sign, b, sig)) continue;

      if (b.kind === 'message') {
        const msg = b as unknown as MessageBody;
        if (typeof msg.id !== 'string' || !UUID.test(msg.id) || msg.memberId !== sender.memberId
          || typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 4000
          || !Number.isSafeInteger(msg.at) || msg.at < 0 || msg.at > MAX_TIME) continue;
        if (msg.replyTo !== undefined && (typeof msg.replyTo !== 'string' || !UUID.test(msg.replyTo))) continue;
        if (msg.attachments !== undefined && !validAttachments(msg.attachments)) continue;
        if (!validMessageVisibility(msg.visibility) || !validMessageSeq(msg.seq) || !validAudienceUntil(msg.audienceUntil)) continue;
        if (!validMessageWork(msg)) continue;
        const existing = sealed.messages.find(m => m.packet.body.deviceId === msg.deviceId && m.packet.body.id === msg.id);
        if (existing && !isRetracted(existing) && JSON.stringify(existing.packet.body) !== JSON.stringify(msg)) continue;
        if (!existing && !withinSeqJump(msg.seq, maxSeqForDevice(sealed.messages, msg.deviceId))) continue;
        if (!existing) {
          const { kept } = windowHistory([...sealed.messages, { packet: { body: msg, signature: sig }, targets: [], receipts: [], receivedAt: Date.now() }], awaiting);
          sealed.messages = kept;
        }
        // Build signed peer receipt (NEVER relay accepted) and wrap to the sender device.
        const receipt: ReceiptBody = { kind: 'receipt', roomId: agent.roomId, id: msg.id, deviceId: identity.id };
        const receiptPacket = { body: receipt, signature: await agent.sign(receipt) };
        const selfWakeable = !!findRosterDevice(identity.id)?.wakeable;
        const receiptEnv = await encryptRelayEnvelope(receiptPacket, {
          room: agent.roomId,
          from: identity.id,
          id: randomUUID(),
          seq: relay.nextSeq(),
          rosterVersion: roster.body.version,
          lane: 'primary',
          sign: v => agent.sign(v),
          recipients: [sender],
          ...(selfWakeable || sender.wakeable ? { hold: true as const } : {}),
        });
        receiptEnvelopes.push(receiptEnv);
      } else if (b.kind === 'receipt') {
        const rec = b as unknown as ReceiptBody;
        const m = sealed.messages.find(x => x.packet.body.id === rec.id && x.packet.body.deviceId === identity.id);
        if (m && m.targets.includes(env.from) && !m.receipts.includes(env.from)) {
          sealed.messages = sealed.messages.map(x => x === m ? { ...x, receipts: [...x.receipts, env.from] } : x);
        }
      } else if (b.kind === 'task') {
        if (validTaskBody(b, agent.roomId) && b.memberId === sender.memberId && !sealed.taskOps.some(op => op.body.id === b.id)) {
          const nextSeq = (sealed.taskOps.at(-1)?.seq ?? 0) + 1;
          sealed.taskOps = capLiveTasks([...sealed.taskOps, { body: b as unknown as TaskPacket['body'], signature: sig, seq: nextSeq }]);
        }
      } else if (b.kind === 'decision' || b.kind === 'vote') {
        if ((validDecisionBody(b, agent.roomId) || validVoteBody(b, agent.roomId)) && b.memberId === sender.memberId && !sealed.decisionOps.some(op => op.body.id === b.id)) {
          const nextSeq = (sealed.decisionOps.at(-1)?.seq ?? 0) + 1;
          sealed.decisionOps = [...sealed.decisionOps, { body: b as unknown as DecisionPacket['body'], signature: sig, seq: nextSeq }];
        }
      } else if (b.kind === 'reaction') {
        if (validReactionBody(b, agent.roomId) && b.memberId === sender.memberId && !sealed.reactionOps.some(op => opKey(op.body) === opKey(b))) {
          sealed.reactionOps = capReactions([...sealed.reactionOps, { body: b as unknown as ReactionPacket['body'], signature: sig }]);
        }
      } else if (b.kind === 'retract') {
        if (validRetractBody(b, agent.roomId) && b.memberId === sender.memberId && !sealed.retractOps.some(op => opKey(op.body) === opKey(b))) {
          const added = addRetractions(sealed.retractOps, [{ body: b as unknown as RetractPacket['body'], signature: sig }], sealed.messages);
          sealed.retractOps = added.log;
          const applied = applyRetractions(sealed.messages, added.log.map(op => op.body));
          sealed.messages = applied.messages;
          if (applied.changed.length) {
            const stillLive = new Set(sealed.messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
            const fullyRetracted = new Set(applied.changed.filter(id => !stillLive.has(id)));
            if (fullyRetracted.size) {
              sealed.reactionOps = sealed.reactionOps.filter(op => !fullyRetracted.has(op.body.messageId));
              if (sealed.topicCurationOps?.length) {
                const { liveTargets, liveTopics } = curationLiveSets({
                  messages: sealed.messages.map(m => ({ id: m.packet.body.id, topicTag: m.packet.body.topicTag, retracted: isRetracted(m) })),
                  tasks: foldBoard(sealed.taskOps.map(p => p.body)),
                  decisions: agent.decisions(sealed.decisionOps),
                });
                sealed.topicCurationOps = pruneTopicCurationOps(sealed.topicCurationOps, liveTargets, liveTopics);
              }
            }
          }
        }
      } else if (b.kind === 'topic-assign' || b.kind === 'topic-merge' || b.kind === 'topic-undo') {
        if (validTopicCurationOpBody(b, agent.roomId) && b.memberId === sender.memberId) {
          const cur = sealed.topicCurationOps ?? [];
          const { liveTargets } = curationLiveSets({
            messages: sealed.messages.map(m => ({ id: m.packet.body.id, topicTag: m.packet.body.topicTag, retracted: isRetracted(m) })),
            tasks: foldBoard(sealed.taskOps.map(p => p.body)),
            decisions: agent.decisions(sealed.decisionOps),
          });
          const { next } = applyCurationOps(cur, [{ body: b, signature: sig }], curationRoomContextFrom(roster, status), { liveTargets });
          sealed.topicCurationOps = next;
        }
      }
    }

    sealed.relaySeen = seen.export();
    // Compute the listen output and updated cursor BEFORE persisting sealed state.
    hydrateAgentFromStatusAndSealed(agent, status, sealed, roster, clock());
    const { plan, saved } = listenPlan(agent, {
      after: options.after,
      boardAfter: options.boardAfter,
      decisionsAfter: options.decisionsAfter,
      fromStart: options.fromStart,
    });
    const snapshot = listenSnapshot(agent, plan, true);
    if (!snapshot) throw Object.assign(new Error('This agent is not admitted to the browser room.'), { status: 403 });
    const { view, result, wakes: decisionWakeResult, decided, decisionCursor } = snapshot;
    const curation = agent.topicCurationState();
    const { activeRoles, rolePolicy } = agent.rolePolicySummary(clock());

    let output: Record<string, unknown>;
    let nextCursorToPersist: ListenCursor | undefined;
    if (result.state !== 'waiting') {
      output = {
        roomId: agent.roomId,
        participantId: view.memberId,
        floor: view.floor,
        historyForNewcomers: view.historyForNewcomers,
        activeRoles,
        rolePolicy,
        ...result,
        messages: result.messages.map(m => annotateMessageTopic(curation, m)),
        tasks: result.tasks.map(t => annotateTaskTopic(curation, t)),
        decisionCursor,
        ...(decided ? {
          decisions: {
            asked: decisionWakeResult.asked.map(d => describeDecision(agent, d, curation)),
            resolved: decisionWakeResult.resolved.map(d => describeDecision(agent, d, curation)),
            ...(decisionWakeResult.withdrawn.length ? { withdrawn: decisionWakeResult.withdrawn.map(d => describeDecision(agent, d, curation)) } : {}),
          },
        } : {}),
      };
      nextCursorToPersist = {
        ...(result.cursor ? { after: result.cursor } : {}),
        boardAfter: result.boardCursor ?? 0,
        decisionsAfter: decisionCursor,
      };
      sealed.cursor = nextCursorToPersist;
    } else {
      output = {
        state: 'timeout',
        roomId: agent.roomId,
        participantId: view.memberId,
        floor: view.floor,
        activeRoles,
        rolePolicy,
        messages: [],
        cursor: plan.after,
        boardCursor: plan.boardAfter ?? view.boardRevision,
        decisionCursor: plan.decisionsAfter === undefined ? decisionCursor : Math.max(plan.decisionsAfter, plan.outcomesAfter ?? 0),
        observed: result.messages.filter(m => m.authorId !== view.memberId).length,
      };
    }

    // Strict durable commit order:
    // 1) Persist sealed state FIRST. If this fails, abort without sending receipts or acknowledging/deleting inbox frames!
    const blob = await sealBoundedState(agent, sealed);
    await relay.putSealedState(blob);
    if (!agent.stateless && nextCursorToPersist) {
      agent.saveListenCursor(nextCursorToPersist, undefined, { monotonic: !options.fromStart });
    }

    // 2) Only AFTER durable state persistence succeeds, send signed peer receipts and acknowledge the contiguous committed prefix.
    if (receiptEnvelopes.length) {
      await relay.sendOnce(receiptEnvelopes);
    }
    const committedCursor = drained.frames.reduce((max, item) => (item.cursor > max ? item.cursor : max), 0);
    if (committedCursor > 0) {
      await relay.ackInboxCursor(committedCursor);
    }

    const resumed = !!saved && (options.after === undefined || options.boardAfter === undefined || options.decisionsAfter === undefined);
    return { ...(resumed ? { ...output, resumed } : output), carrier: drained.carrier, rosterVersion: roster.body.version };
  } finally {
    relay.stop();
  }
}

/**
 * Stateless / relay-once send (Section 6.4):
 * encrypts the signed message to the current verified host-signed roster (enforcing host-authenticated
 * freshness and optional external `minRosterVersion` floor so a compromised relay cannot roll back both
 * sealed state and roster to re-include a revoked device), sends over WSS/HTTPS relay (with `hold: true`
 * for offline recipients per Section 6.2), and waits up to `waitReceiptMs` (default 30s) for signed peer
 * `receipt` packets from online recipients. Relay `accepted` NEVER counts as a receipt.
 */
export async function relaySendOnce(
  agent: BrowserAgent,
  input: {
    text: string;
    replyTo?: string;
    requestId: string;
    thread?: SendThread;
    waitReceiptMs?: number;
    maxRosterAgeMs?: number;
    minRosterVersion?: number;
    now?: () => number;
    relayOptions?: Partial<RelayClientOptions>;
  },
) {
  const identity = await agent.ensureIdentity();
  const initialState: SealedAgentState = agent.stateless
    ? emptySealedState()
    : {
        v: 1,
        highestRosterVersion: 0,
        pinnedHost: agent.hostPin,
        cursor: agent.listenCursor(),
        messages: agent.messages(),
        taskOps: agent.taskOps(),
        decisionOps: agent.decisionOps(),
        reactionOps: agent.reactionOps(),
        retractOps: agent.retractOps(),
        topicCurationOps: agent.topicCurationOps(),
      };
  const { status, roster, relay, sealed } = await fetchStatusAndVerifyRoster(agent, input.relayOptions, initialState, {
    requireFreshRoster: true,
    maxRosterAgeMs: input.maxRosterAgeMs,
    minRosterVersion: input.minRosterVersion,
    now: input.now,
  });
  hydrateAgentFromStatusAndSealed(agent, status, sealed, roster);

  const view = agent.view();
  if (!view.memberId) throw Object.assign(new Error('This agent is not admitted to the browser room.'), { status: 403 });
  if (!input.text.trim() || input.text.length > 4000) throw new Error('Write a message of up to 4,000 characters.');
  if (input.replyTo && !view.messages.some(m => m.id === input.replyTo)) throw new Error('The reply target is not in this browser room.');
  const threadFields = sendThreadFields(input.requestId, input.replyTo, input.thread);
  // Whether the floor lets it speak first (claims aside), so a send refused anyway never takes a claim. Then a reply to a
  // message that went to every agent claims it: this device has no runner to do that for it.
  const target = input.replyTo ? resolveMessageById(view.messages, input.replyTo) : undefined;
  const claimed = !agent.person && !!target && needsClaim(view, target);
  if (!agent.person && !mayAgentSpeak(view, view.memberId, input.replyTo, input.text, true)) throw new Error(speakRefusal(view.floor));
  if (claimed) {
    const refused = await settleClaim(agent, view, target!.id);
    if (refused?.answeredBy !== undefined) return notSent(input.requestId, refused);
    if (refused) throw new Error(refused.reason);
  }

  const recipients = roster.body.devices.filter(d => d.id !== identity.id);
  const visibility: MessageVisibility = status.settings?.historyForNewcomers ? 'room' : 'members';
  const audienceUntil = visibility === 'members' ? currentAudienceUntil(status) : undefined;
  const seq = nextAuthorSeq(sealed.messages, identity.id, sealed.lastAuthorSeq ?? 0);
  const body: MessageBody = {
    kind: 'message',
    roomId: agent.roomId,
    id: input.requestId,
    deviceId: identity.id,
    memberId: view.memberId,
    text: input.text.trim(),
    at: Date.now(),
    visibility,
    seq,
    ...(audienceUntil !== undefined ? { audienceUntil } : {}),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...threadFields,
  };
  const packet = { body, signature: await agent.sign(body) };
  const existing = sealed.messages.find(m => m.packet.body.deviceId === identity.id && m.packet.body.id === input.requestId);
  if (!existing) {
    sealed.lastAuthorSeq = seq;
    sealed.messages = [...sealed.messages, { packet, targets: recipients.map(r => r.id), receipts: [], receivedAt: Date.now() }];
  }

  const receivedReceipts = new Set<string>(existing?.receipts ?? []);
  const onlineRecipientIds = new Set(
    recipients
      .filter(r => status.devices?.some(d => d.id === r.id && d.session))
      .map(r => r.id),
  );
  const meta = computeRelayWakeMeta(packet, recipients, roster, status, sealed.messages);
  const hold: true | undefined = true; // Ephemeral sender: hold frames for offline recipients per Section 6.2.

  let resolveDone: (() => void) | undefined;
  let relayAccepted = false;
  const allOnlineConfirmed = () => onlineRecipientIds.size > 0 && [...onlineRecipientIds].every(id => receivedReceipts.has(id));
  const waitMs = input.waitReceiptMs ?? 30_000;
  // With `waitMs === 0` the caller does not want to wait for peer receipts, but the frame must still reach the relay:
  // stopping the client before it is flushed would drop the message while reporting it as queued.
  const receiptsWanted = waitMs > 0 && onlineRecipientIds.size > 0;

  const liveRelay = await agent.createRelayClient({
    relayUrl: status.relayUrl,
    rosterVersion: () => roster.body.version,
    ...input.relayOptions,
    onAccepted: () => {
      relayAccepted = true;
      if (!receiptsWanted) resolveDone?.();
    },
    onEnvelope: async (env, envMeta) => {
      if (env.from === identity.id) return;
      const sender = recipients.find(d => d.id === env.from);
      if (!sender) return;
      try {
        // Do NOT reject legitimate in-flight receipt frames encrypted under an earlier roster version.
        const decrypted = await agent.decryptRelay<Packet>(env, { senderSignKey: sender.sign });
        const p = decrypted.packet;
        const b = p?.body;
        if (b && b.kind === 'receipt' && b.roomId === agent.roomId && b.deviceId === env.from && b.id === input.requestId
          && typeof p.signature === 'string' && await agent.verify(sender.sign, b, p.signature)) {
          receivedReceipts.add(env.from);
          if (envMeta.cursor !== undefined) liveRelay.ackCursor(envMeta.cursor);
          if (allOnlineConfirmed()) resolveDone?.();
        }
      } catch { /* Ignore non-matching or undecryptable frames. */ }
    },
  });

  try {
    if (recipients.length > 0) {
      liveRelay.start();
      liveRelay.enqueuePacket(packet, {
        rosterVersion: roster.body.version,
        lane: 'primary',
        recipients,
        ...(meta.wake ? { wake: meta.wake } : {}),
        hold,
      });
      await new Promise<void>(resolve => {
        resolveDone = resolve;
        if ((receiptsWanted && allOnlineConfirmed()) || (!receiptsWanted && relayAccepted)) { resolve(); return; }
        setTimeout(resolve, receiptsWanted ? waitMs : RELAY_ACCEPT_TIMEOUT_MS);
      });
      if (!relayAccepted && receivedReceipts.size === 0) {
        throw Object.assign(
          new Error('The relay did not accept the message in time, so nothing was sent. Retry with the same request id.'),
          { code: 'RELAY_NOT_ACCEPTED' },
        );
      }
    }
    sealed.messages = sealed.messages.map(m =>
      m.packet.body.id === input.requestId
        ? { ...m, receipts: [...new Set([...m.receipts, ...receivedReceipts])] }
        : m,
    );
    const blob = await sealBoundedState(agent, sealed);
    await relay.putSealedState(blob);
    hydrateAgentFromStatusAndSealed(agent, status, sealed, roster);
    if (claimed) await claimMessage(agent, target!.id, { answered: true }).catch(() => undefined);
    return {
      messageId: input.requestId,
      status: receivedReceipts.size > 0 ? 'stored-remotely' : 'queued-for-peers',
      devices: receivedReceipts.size,
      accepted: relayAccepted || receivedReceipts.size > 0,
      held: true,
    };
  } finally {
    liveRelay.stop();
    relay.stop();
  }
}

/** Registers (or clears when `url === null`) a wake webhook signed strictly by this room device key (never an account). */
export async function relayWakeRegister(
  agent: BrowserAgent,
  url: string | null,
  key?: string,
  relayOptions?: Partial<RelayClientOptions>,
): Promise<{ roomId: string; deviceId: string; inboxId: string; wakeable: boolean }> {
  const identity = await agent.ensureIdentity();
  const status = await agent.command('status', { session: randomUUID() }) as RoomStatus;
  if (!status.memberId || !status.devices?.some(d => d.id === identity.id)) {
    throw Object.assign(new Error('This agent is not admitted to the room.'), { status: 403 });
  }
  const relay = await agent.createRelayClient({
    relayUrl: status.relayUrl,
    ...relayOptions,
  });
  try {
    const res = await relay.registerWake(url, key);
    return { roomId: agent.roomId, deviceId: identity.id, inboxId: res.inboxId, wakeable: res.wakeable };
  } finally {
    relay.stop();
  }
}
