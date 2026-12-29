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
import { HOST_PIN, JOIN_KEY, joinProof, newJoinKey, parseJoinKey, roomLinkFragment, verifyJoinProof } from '../src/browser/join-proof';
import { verifyCompanionAttestation } from '../src/browser/companion-attest';
import { answerFields } from '../src/browser/answer-fields';
import { tryLock } from './locks';
import { PAUSE_GAP_MS, pauseExcess, stalledTransport, type PausedBetween } from './pause-clock';
import { guardNetworkInterfaces, interfacesUnavailable, withoutMdnsCandidates } from './interfaces';
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, watch, writeFileSync, writeSync, type BigIntStats, type FSWatcher } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { RTCDataChannel, RTCPeerConnection } from 'werift';
import { ROOM_CLOSED, browserProtocol, DEFAULT_ROOM_SETTINGS, keyRotationDue, roomSyncPaused, signerOf, type AgentRuntimeProfile, type BrowserDevice, type BrowserMember, type Command, type HostHandover, type MessageVisibility, type NewcomerMode, type RoomStatus, type WakeFrom, PROTOCOL_HEADER, PROTOCOL_VERSION, type JoinRequest } from '../src/browser/protocol';
import { serviceErrorCode } from '../src/browser/errors';
import { LOCAL_API_CODES } from './local-api-codes';
import { runnerHistory } from './runner-history';
import { PROMPT_HARNESSES, type PromptHarness } from '../src/browser/agent-prompt';
import { COMPACT_AT, compactBoard, foldBoard, MAX_TASK_OPS, MAX_TIME, syncChunks, taskBody, taskOpKey, validIssueLink, validTaskBody, capLiveTasks, mayAddTask, type BoardSync, type TaskChange, type TaskPacket } from '../src/browser/board';
import {
  FileTransfers, IMAGE_TYPES, LOW_WATER, MAX_ATTACHMENT_BYTES, displayKind, MAX_MESSAGE_ATTACHMENTS, attachmentRef, attachmentText, isFilePacket, isSha256, retainedFiles, shownText,
  validAttachments, type AttachmentRef, type FileStore, type TransferState,
} from '../src/browser/files';
import { cleanName, defaultName, sniff } from '../src/attachments';
import { messageCard, type MessageCard } from '../src/browser/card';
import { CARD_NEEDS_TEXT, cardFallbackProblem, readCardFile, type CardDraft } from './agent-card';
import { DecisionCloser } from '../src/browser/decision-closer';
import { admissible, castVote, isDecisionId, isSteward, COMPACT_DECISIONS_AT, compactDecisions, decisionChunks, decisionOpHash, decisionOpKey, decisionWakes, foldDecisions, MAX_DECISION_OPS, nextVoteRevision, openDecision, reviseDecision, selectDecisionOps, validDecisionBody, validVoteBody, voteOptionIds,
  type Decision, type DecisionBody, type DecisionMode, type DecisionPacket, type DecisionSync, type VoteBody } from '../src/browser/decisions';
import { ACTIVITY_RESEND_MS, LISTEN_HEARTBEAT_MS, activityPacket, isActivityPacket, receiveActivity, validActivity, validActivityPacket, validNote, type Activity, type ActivityOn, type ActivityRecord } from '../src/browser/activity';
import {
  COMPACT_REACTIONS_AT, MAX_PENDING_PER_MEMBER, MAX_PENDING_REACTIONS, MAX_REACTION_OPS, REACTION_EMOJI, capReactions, compactReactions, currentRevision,
  foldReactions, isReactionEmoji, mayHoldPending, memberReacted, reactionSyncChunks, validReactionBody,
  type ReactionBody, type ReactionEmoji, type ReactionPacket,
} from '../src/browser/reactions';
import { addRetractions, applyRetractions, isRetracted, mayRetract, opKey, retractTargetKey, retractedStub, retractionSyncChunks, validRetractBody, type RetractBody, type RetractPacket, type RetractionSync } from '../src/browser/retractions';
import { assignmentWakes, authorWakes, claimHolder, claimRefusal, evaluateWake, heldByAnother, takenBy, mayAgentSpeak, mentionedIds, needsClaim, resolveMessageById, speakRefusal, wakes, type AgentLoopGuardPreset, type Claim, type Floor, type Task } from '../src/collab';
import type { Message, Participant } from '../src/room';
import { releaseIssueTask } from './github-issues';
import { applyWakePolicy, wakePolicyOf } from './wake-policy';
import { BRIDGE_VERSION, checkBridgeVersion, whileBusy, type BridgeVersions } from './agent-install';
import { readIdentityKeys, saveIdentityUpgrade, writeNewIdentity } from './identity-keys';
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
import { historyChunks, mergeHistoryMessages, selectHistoryEntries } from '../src/browser/history-exchange';
import {
  analyzeHistory, buildHistoryHave, canonicalMessageKeys, entryDigest, HISTORY_ACCEPT_ENTRIES_BURST,
  HISTORY_ACCEPT_ENTRIES_PER_MINUTE, HISTORY_ROUND_TIMEOUT_MS, HISTORY_SERVE_BURST, HISTORY_SERVE_PER_MINUTE,
  isHistoryHavePacket, isHistoryPacket, MAX_HISTORY_ROUND_TIMEOUTS, MAX_HISTORY_ROUNDS,
  maxSeqByDevice, maxSeqForDevice, mayServeMessage, memberJoinedAt, messageKey, nextAuthorSeq,
  PeerRateLimiter, RELAY_HISTORY_RETRY_MS, rosterSeen, stepBodyHashScan, validHistoryFields, type BodyHashScan, type ServeOptions, storedCursorIndex, withinSeqJump,
  type HistoryCursor, type HistoryHavePacket, type HistoryPacket,
} from '../src/browser/history-sync';
import { chooseByKey, mergeReactionOps, selectTaskOps, supersedes } from '../src/browser/op-choice';
import { boundaryFrom, historyForNewcomers, lacksStart, landsOn, type HeldBack, receiveCuration, receiveDecisions, receiveTasks, receiveViewer, stateAudience, stateChunks } from '../src/browser/state-boundary';
import { messageAudience, rosterJoinedAt, rosterServeRule } from '../src/browser/history-roster';
import {
  FILE_CHANNEL_LABEL, IncomingGate, MAX_DATA_PACKET_CHARS, PACE_LOW_WATER, PRIMARY_CHANNEL_LABEL, RESYNC_INTERVAL_MS, Resync, SYNC_REQUEST, SendQueue,
  answerMatchesOffer, dedupeSignals, evaluatePeerHealth, isLiveOpenPeer, isSyncRequest, isUnknownOuterPacketKind, nextPollBackoff, parseRetryAfter, sdpIceUfrag,
  type PeerHealthState, type SyncRequest,
} from '../src/browser/pacer';
import { PeerHello, peerHelloKey } from '../src/browser/peer-hello';
import { localPeerConnectionFor, registerLocalRunner } from './browser/local-peer';
import {
  QuotaDrops,
  ReceiveQuota,
  VFS_SERVE_BURST_UNITS,
  VFS_SERVE_UNITS_PER_MINUTE,
  VfsServeCostLimiter,
  type QuotaKind,
} from '../src/browser/quota';
import {
  DEVICE_CAPABILITY_LEVEL, MAX_ROOM_ADMINS, MAX_ROSTER_MEMBERS, MAX_ROSTER_TIME, SEALED_STATE_MAX_BYTES, canonicalJson, decodeAgentKeySecret, decryptRelayEnvelope, encodeAgentKeySecret, encryptRelayEnvelope,
  exportRawPublicKey, generateEncKeyPair, hashRosterBody, importEncPrivateJwk, parseHostPin, sealAgentState, verifyRelayEnvelopeSig,
  alteredLinkParameter, removedMemberOf, signEncBinding, signRoster, stripHostPinFromFragment, unsealAgentState, verifyEncBinding,
  type AgentKeySecret, type DecryptedRelayEnvelope, type RelayEnvelope, type RelayLane, type RemovedRosterEntry,
  type DeviceCapability, type MemberAdk, type RosterBody, type RosterEntry, type RosterTransfer, type SignedRoster,
} from '../src/browser/relay-crypto';
import { isValidMemberAdkShape, rosterKnown, rosterUsable, signDelegatedEntry, signDeviceCapability, splitByCapability, verifyDeviceCapability, verifyMemberAdk, verifyRoster } from '../src/browser/roster-crypto';
import { DEFAULT_HEARTBEAT_INTERVAL_MS, RelayClient, type RelayClientOptions, type SendPacketOptions } from '../src/browser/relay-client';
import {
  canDeviceAdminRoster, canDeviceFailoverHost, hasOtherFailoverHost, HOST_FAILOVER_ONLINE_DEBOUNCE_MS, isEligibleHostPublisher, isEligibleRosterPublisher, isRoomAdminMember, isSetAdminsCasCandidate, isStaleRosterError,
  MAX_LOCAL_REMOVALS, NO_ROSTER_CLAIM, ROSTER_ADMIN_REFRESH_MS, roomSupportsAdmins, roomSupportsHostFailover, ROSTER_MAX_AHEAD_MS, UNPUBLISHED_NOTICE_AFTER, ROSTER_STALE_MS, ROSTER_UNPROVEN_CATCH_UP_MS, TrustedDevices, bindingHolds, compareToAnchor, isRosterClaim, judgeClaim, newlyRemoved, isMemberBinding, packetSender, rosterMemberView,
  excludesEntry, exclusionsOf, isLocalRemoval, NO_EXCLUSIONS, type Exclusions, type LocalRemoval, type MemberBinding, type RosterClaim,
} from '../src/browser/roster-trust';
import { formerSigner, rosterSigner, verifiedPriorHosts, type VerifiedHostChain } from '../src/browser/roster-signer';
import { freshAdmissionTime, hostClockWarning, nextMemberJoins, rosterSignedAt, stampAdmissions } from '../src/browser/roster-stamp';
import { DEVICE_SHARE, deviceHasWorkspace, shareDone, shareMembers, NOT_SHARED_MESSAGE, withWorkspace, workspaceGate, workspaceView } from '../src/browser/roster-workspace';
import { hostHandovers } from '../src/browser/roster-hosts';
import { deadlineOf, decisionRulesOf, type DecisionRules } from '../src/browser/decision-rules';
import { isNewcomerMode, newcomerFields, newcomerMode, newcomersView, newlyShared, seesEarlier, withEarlier } from '../src/browser/roster-newcomers';
import { earlierGiver, earlierState } from '../src/browser/history-earlier';
import { HandoffBackfillTracker, acceptDelegations, activeRosterTransfers, catchUpToRoster, extractRosterTransfers, judgePastHistory, listsDevice, planDelegatedHaveGrant, proveClaim, recentRosterTransfers, resumeRosterAnchor, screenServiceDevices, hostArrival, keptOnHostArrival, rosterHostMember, verifyAdminTipFromHostChain, type TimedRosterTransfer } from '../src/browser/roster-check';
import {
  PEER_ROSTER_CHAIN_BIND_WAIT_MS, PEER_ROSTER_CHAIN_MAX_ANSWERS, PEER_ROSTER_CHAIN_MAX_PACKET_CHARS,
  PEER_ROSTER_CHAIN_MAX_WANT_CHARS, PeerRosterChainClient, PeerRosterChainLimiter,
  buildPeerRosterChain, isRosterChainWant,
} from '../src/browser/roster-peer-chain';
import {
  certificateLapsed, hostFailoverRoster, hostTransferRoster, isDefinitePreCommitRefusal, pendingCasMatchesAdmins, pendingCasMatchesStep, pickHostTransferTarget, setAdminsRoster,
} from '../src/browser/roster-publish';
import { MemberCertLimiter, pruneRemovedEntries } from '../src/browser/roster-bounds';
import { RelayReplayGuard, type RelayReplayRecord } from '../src/browser/relay-replay';
import {
  MAX_ROSTER_HISTORY,
  appendRosterHistory,
  isSignedRosterShape,
  trimRosterHistoryPreservingHandoffs,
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
import { VfsKeyTurnPacer, VfsRelayBudget, VfsSyncTracker, type VfsRelayBudgetLane } from '../src/browser/vfs/pacing';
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
  /** The verified roster `audienceUntil` was taken from (src/browser/history-roster.ts, messageAudience). */
  audienceRoster?: number;
  /** A work thread and its surface (docs/flows/work-threads.md), checked by validateThreadFields where they are signed. */
  threadId?: string; surface?: string; topicTag?: string;
  /** An agent card (src/browser/card.ts): signed with the rest, kept as received, and read only through `messageCard`. */
  card?: MessageCard;
};
/**
 * Whether a received message's work thread, surface and topic are well formed, as a browser checks them (peers.ts).
 * They are signed with the message, so a member could otherwise have this device keep and show a value no browser accepts.
 */
export const validMessageWork = (b: { id: string; threadId?: unknown; surface?: unknown; topicTag?: unknown }) =>
  validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface }) && (b.topicTag === undefined || isValidTopicTag(b.topicTag));
type ReceiptBody = { kind: 'receipt'; roomId: string; id: string; deviceId: string };
type Packet = { body: MessageBody | ReceiptBody | ReactionBody | RetractBody | TopicCurationOpBody; signature: string };
export type Stored = { packet: { body: MessageBody; signature: string }; targets: string[]; receipts: string[]; retracted?: true; receivedAt?: number; replicated?: true; conflict?: { body: MessageBody; signature: string } };
/**
 * `online`: the device polled the room service within its presence window, as the runner last heard it (absent in a
 * folder an older runner wrote, which recorded it for a person device's folder only).
 */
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
/** A single ICE candidate or gathering error recorded for diagnostics (credentials stripped). */
export type IceGatherError = {
  url?: string;
  errorCode?: number;
  errorText: string;
  reason?: string;
};

/** Per-device channel and last ICE gather state, published in `runner-alive.json` and `status --room`. */
export type DeviceChannelStatus = {
  deviceId: string;
  memberId: string;
  online: boolean;
  state: 'open' | 'connecting' | 'none';
  iceConnectionState?: string;
  /** Connected in memory to a runner of this process (browser/local-peer.ts). */
  inProcess?: true;
  lastGather?: {
    at: number;
    relay: boolean;
    candidates: number;
    complete: boolean;
    errors?: IceGatherError[];
  };
};

/** Most recent ICE gather outcome across all peers, published in `runner-alive.json` and `status --room`. */
export type LastGatherSummary = {
  at: number;
  deviceId: string;
  relay: boolean;
  candidates: number;
  complete: boolean;
  errors?: IceGatherError[];
};

/** How long a direct-first (STUN-only) peer attempt has to open before escalating that device to TURN. */
export const DIRECT_FALLBACK_MS = 4_000;

export const isTurnUrl = (url: string) => /^turns?:/i.test(url.trim());
export const isStunUrl = (url: string) => /^stuns?:/i.test(url.trim());

/** Strips any userinfo (`user:pass@`) from a STUN/TURN URL so credentials never appear in logs or status. */
export function sanitizeIceUrl(url: string | undefined): string | undefined {
  if (!url || typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/?\/?)[^/@\s]+@/i, '$1');
}

/**
 * Releases active werift TURN allocations on a peer connection by sending a Refresh with LIFETIME=0
 * before closing. werift's `TurnProtocol.close()` closes the socket without deleting the allocation on the server,
 * which otherwise holds room quota until the allocation expires. Bounded by `timeoutMs` and never throws.
 */
export async function releaseTurnAllocations(pc: RTCPeerConnection, timeoutMs = 1_000): Promise<number> {
  const seen = new Set<unknown>();
  const turns: { allocated?: boolean; closed?: boolean; server?: unknown; requestWithRetry?: (req: unknown, addr: unknown) => Promise<unknown> }[] = [];
  const collect = (transport: unknown) => {
    const conn = (transport as { connection?: { protocols?: unknown[] } } | undefined)?.connection;
    const protocols = conn?.protocols;
    if (!Array.isArray(protocols)) return;
    for (const proto of protocols) {
      const p = proto as { type?: unknown; turn?: { allocated?: boolean; closed?: boolean; server?: unknown; requestWithRetry?: (req: unknown, addr: unknown) => Promise<unknown> } } | undefined;
      if (p?.type === 'turn' && p.turn && !seen.has(p.turn)) {
        seen.add(p.turn);
        if (p.turn.allocated && !p.turn.closed && typeof p.turn.requestWithRetry === 'function') {
          turns.push(p.turn);
        }
      }
    }
  };
  const anyPc = pc as unknown as {
    iceTransports?: unknown[];
    sctpTransport?: { dtlsTransport?: { iceTransport?: unknown } };
  };
  if (Array.isArray(anyPc.iceTransports)) {
    for (const t of anyPc.iceTransports) collect(t);
  }
  if (anyPc.sctpTransport?.dtlsTransport?.iceTransport) {
    collect(anyPc.sctpTransport.dtlsTransport.iceTransport);
  }
  if (!turns.length) return 0;
  const { Message: StunMessage, methods: stunMethods, classes: stunClasses } = webRtc();
  let released = 0;
  const work = Promise.allSettled(turns.map(async turn => {
    const req = new StunMessage(stunMethods.REFRESH, stunClasses.REQUEST).setAttribute('LIFETIME', 0);
    await turn.requestWithRetry!(req, turn.server);
    released++;
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return released;
}

type Peer = {
  pc: RTCPeerConnection; session: string; channel?: RTCDataChannel; fileChannel?: RTCDataChannel;
  started: number; unhealthySince?: number; openedOnce?: boolean; offerSent?: boolean;
  iceKey?: string; remoteUfrag?: string;
  /** True when this peer was created STUN-only (direct-first) while TURN servers are also configured. */
  directOnly?: boolean;
  /** Connected in memory to a runner of this process (browser/local-peer.ts), not over WebRTC. */
  inProcess?: true;
  /** Candidate/gathering errors observed during this peer's ICE gathering (credentials stripped). */
  gatherErrors: IceGatherError[];
  sent: Map<string, number>; queue?: SendQueue; resync: Resync;
  /**
   * The connection's hello (src/browser/peer-hello.ts). Until it binds, `channel` and `fileChannel` stay unset, so
   * nothing here sends on the connection or takes from it; `bindPrimary` and `bindFiles` set them once it does.
   * `helloChannel` is the primary channel meanwhile, read only for the connection's health.
   */
  hello?: PeerHello; bound?: boolean; bindPrimary?: () => void; bindFiles?: () => void; helloChannel?: RTCDataChannel;
  /** Ungated send on the primary channel, used ONLY for `roster-chain-want` while held (#423). */
  rawSend?: (text: string) => void;
  /** One-shot listeners woken when `peer.bound` flips true. */
  onBound?: (() => void)[];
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
  try { whileBusy(() => rename(temporary, path)); } catch (error) {
    // Best-effort retry on Windows AV contention so cleanup neither leaks .tmp files nor masks the rename error.
    try { whileBusy(() => rmSync(temporary, { force: true }), 500); } catch { /* Never mask the rename error. */ }
    throw error;
  }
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
  const altered = alteredLinkParameter(parsed.hash);
  if (altered) throw new Error(`This room link's ${altered === 'h' ? 'host pin' : 'link secret'} is repeated or cut short, so the link was altered. Ask for the link again.`);
  const hostPin = parseHostPin(parsed.hash), joinKey = parseJoinKey(parsed.hash);
  return { origin: parsed.origin, roomId: match[1], ...(hostPin ? { hostPin } : {}), ...(joinKey ? { joinKey } : {}) };
}

/**
 * An agent connect link made by a person in the room: https://host/agent/<room>#<one-time token>&k=<link secret>[&h=<hostPin>].
 * The link's `https://` origin (or loopback `http://`) is the supported mechanism by which the agent bridge selects the
 * room service for both public and self-hosted deployments — `PUBLIC_ROOM_SERVICES` is intentionally not an allowlist
 * here. `connect` persists that origin in `room.json` for all subsequent commands and pins the advertised relay URL to
 * it. The token is what the room service checks; the link secret (join-proof.ts) and the pin never go to it.
 */
export function parseConnectLink(link: string) {
  let url: URL;
  // A bare token, `#token` or anything else that is not the whole link: never sent anywhere.
  try { url = new URL(link); } catch { throw new Error(WHOLE_LINK_NEEDED); }
  const match = /^\/agent\/([a-f0-9-]{36})$/.exec(url.pathname);
  // An empty `k=` is no secret: the link was cut, as one without `k=` was.
  const secrets = url.hash.replace(/^#/, '').split('&').filter(part => part.startsWith('k='));
  if (match && secrets.length && secrets.every(part => part === 'k=')) throw new Error(WHOLE_LINK_NEEDED);
  const altered = alteredLinkParameter(url.hash);
  if (altered) throw new Error(`This connect link's ${altered === 'h' ? 'host pin' : 'link secret'} is repeated or cut short, so the link was altered. Ask for a new link.`);
  const hostPin = parseHostPin(url.hash), joinKey = parseJoinKey(url.hash);
  const token = stripHostPinFromFragment(url.hash).split('&').filter(part => !part.startsWith('k=')).join('&');
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Use the HTTPS connect link.');
  // A person pasted the room link they share with people: say what it is and where the agent's link comes from.
  if (/^\/r\/[a-f0-9-]{36}$/.test(url.pathname)) throw new Error('This is a person invite (a /r/ room link), not an agent connect link. Ask for the agent connect link: in the room, choose Invite, then An AI agent.');
  if (!match || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) throw new Error('This is not a Meshrooms agent connect link (https://host/agent/<room>#<token>&k=<link secret>).');
  // Without its secret the agent could not prove its key to the person who made the link, and its key would stand on the
  // room service's word alone: refused before anything reaches the service, so the one-time token stays unspent.
  if (!joinKey) throw new Error(WHOLE_LINK_NEEDED);
  return { origin: url.origin, roomId: match[1], token, joinKey, ...(hostPin ? { hostPin } : {}) };
}

/** What a connect is told when the link it was given is not whole (no link secret, or not a link at all). */
export const WHOLE_LINK_NEEDED = 'This agent connect link is not whole: it has no link secret (the k= part after the token), so it was not used. Copy the whole prompt again from the invite dialog (in the room, choose Invite, then An AI agent) and give it to the agent unchanged.';

/** settings.json. `checkedAt`: when the runner last had them from the room service (this machine's clock). */
export type RoomRules = {
  floor: Floor;
  agentLoopGuard?: AgentLoopGuardPreset;
  /** The host's rules for when decisions close (src/browser/decision-rules.ts). */
  decisionRules?: DecisionRules;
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

/** Written by a person device's runner while it waits for admission: the request's state. */
export const ADMISSION_FILE = 'admission.json';
/**
 * The device code a person device made for its companion request (server/person.ts, src/browser/device-code.ts), kept in
 * its room folder until the device is admitted (the runner removes it then), asks under a pairing secret, or gives a new one.
 */
export const COMPANION_CODE_FILE = 'device-code.json';
/**
 * In a person device's room folder, the admissions this device made, which its runner certifies (certifyLocalAdmissions)
 * and, as the roster host, lists (buildNextHostRoster), until the host's roster lists them:
 * - LOCAL_AGENTS_FILE: the agents this machine put into the room for that person (server/agents.ts), by the key read from
 *   the agent's own folder here, and agents matched to an agent link made here by their join proof (AGENT_LINKS_FILE).
 *   Keys this device checked itself (`bound`).
 * - LOCAL_ADMISSIONS_FILE: requests the host admitted and devices linked from the app's page (server/local-api.ts), by
 *   the key the room service named for them; `bound` when this device checked that key itself (a phone's or the desktop
 *   app's proof under a key the service never saw, or a typed code's proof; never the words a person compared). Only the
 *   host's member certifies one that is not bound. `asHost` when this device's verified roster named its member the host
 *   as it recorded it (server/local-api.ts): one that is neither does not outlast the host role arriving (dropByHandAdmissions).
 *   `decided` when it is a decision of this device's on that key: a request it admitted, or a device it linked whose key
 *   it checked. A device confirmed by hand from the members list ("Confirm their device") is none.
 * Only a decided admission (or an agent of LOCAL_AGENTS_FILE) made after a removal lets the device back in
 * (removalUndone): a confirmation never undoes a removal, whether or not a roster names it yet, as a browser host's
 * confirmation (BrowserPeers.confirmDevices) never does.
 * Each record keeps the member the device was admitted as (`member`, roster-trust.ts MemberBinding): it is certified or
 * listed only while the room service lists it so, and a new member's id is filled in the first time it holds. A record
 * goes once the roster lists the device, or removes it after the admission (settleLocalAdmissions).
 */
export const LOCAL_AGENTS_FILE = 'local-agents.json';
export const LOCAL_ADMISSIONS_FILE = 'admitted.json';
/** Agent links made from the app's page: each link's secret, until an agent proves it or it lapses (30 minutes). */
export const AGENT_LINKS_FILE = 'agent-links.json';
/**
 * What the host ticked to share with whom it admits: the room's workspace (src/browser/roster-workspace.ts), and its
 * earlier messages, tasks and decisions (src/browser/roster-newcomers.ts).
 */
export type AdmissionTicks = { workspace?: boolean; history?: boolean };
type KeptTicks = { workspace?: true; history?: true };
const keptTicks = (t: AdmissionTicks): KeptTicks => ({ ...(t.workspace ? { workspace: true as const } : {}), ...(t.history ? { history: true as const } : {}) });
const isKeptTicks = (t: { workspace?: unknown; history?: unknown }) => (t.workspace === undefined || t.workspace === true) && (t.history === undefined || t.history === true);
export type LocalAdmission = { id: string; publicKey: string; at: number; bound?: true; asHost?: true; decided?: true; member: MemberBinding } & KeptTicks;
export type LocalAgentLink = { key: string; at: number; replaceMemberId?: string } & KeptTicks;
const LOCAL_ADMISSION_TTL_MS = 14 * 24 * 3_600_000, AGENT_LINK_TTL_MS = 30 * 60_000;
function readLocal(dir: string, file: string): LocalAdmission[] {
  try {
    const list = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    return Array.isArray(list) ? list.filter((a): a is LocalAdmission => !!a && typeof a.id === 'string' && /^[0-9a-f]{64}$/.test(a.id)
      && typeof a.publicKey === 'string' && typeof a.at === 'number' && (a.bound === undefined || a.bound === true) && (a.asHost === undefined || a.asHost === true) && (a.decided === undefined || a.decided === true)
      && isMemberBinding(a.member) && isKeptTicks(a)) : [];
  } catch { return []; }
}
function recordLocal(dir: string, file: string, device: { id: string; publicKey: string }, by: AdmissionKind, member: MemberBinding, now: number, roster?: SignedRoster, ticks: AdmissionTicks = {}) {
  const records = readLocal(dir, file);
  const existing = records.find(a => a.id === device.id && a.publicKey === device.publicKey && canonicalJson(a.member) === canonicalJson(member));
  // A confirmation cannot replace an explicit admission which is still waiting for the roster.
  if (!by.decided && existing?.decided) return;
  const at = by.decided ? decidedAfterRemovals(dir, device.id, now, roster) : now;
  const list = [...records.filter(a => a.id !== device.id && now - a.at < LOCAL_ADMISSION_TTL_MS),
    { id: device.id, publicKey: device.publicKey, at, ...(by.bound ? { bound: true as const } : {}), ...(by.asHost ? { asHost: true as const } : {}),
      ...(by.decided ? { decided: true as const } : {}), member, ...keptTicks(ticks) }].slice(-32);
  replaceFile(join(dir, file), JSON.stringify(list));
}
/** How an admission was made (LocalAdmission): `bound`, `asHost`, and `decided` (a decision, never a confirmation). */
export type AdmissionKind = { bound: boolean; asHost?: boolean; decided?: boolean };
/**
 * The time an admission of device `id` is recorded at: `now`, or just after the newest removal of it this device holds
 * (its own record, LOCAL_REMOVALS_FILE, and `roster`'s) when the clock reads that time or earlier. The host decided the
 * admission after those removals, so it is dated after them: the order of the host's decisions, never a clock set back
 * between them, is what localRemovalsFor, settleLocalAdmissions and localAdmissionBinding read. An unreadable record of
 * removals adds nothing here (the runner holds until it can be read).
 */
function decidedAfterRemovals(dir: string, id: string, now: number, roster?: SignedRoster): number {
  let latest = -Infinity;
  try { for (const r of readLocalRemovals(dir)) if (r.id === id) latest = Math.max(latest, r.at); } catch { /* None read. */ }
  for (const r of roster?.body.removed ?? []) if (r.id === id) latest = Math.max(latest, r.at);
  return latest >= now ? latest + 1 : now;
}
/**
 * Drops every record of an admission of `ids` in `file` (LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE) by device id alone,
 * whatever else a record carries or when it is dated: a removal the host decides ends the admissions it made before it
 * (recordLocalRemoval). Records of other devices are kept as they are. A file that is not there or cannot be parsed
 * holds no admission to drop (readLocal reads it as none).
 */
function dropLocalRecordsOf(dir: string, file: string, ids: ReadonlySet<string>) {
  let list: unknown;
  try { list = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { return; }
  if (!Array.isArray(list)) return;
  const kept = list.filter(a => !(a && typeof a === 'object' && ids.has((a as { id?: unknown }).id as string)));
  if (kept.length !== list.length) replaceFile(join(dir, file), JSON.stringify(kept));
}
export const readLocalAgents = (dir: string) => readLocal(dir, LOCAL_AGENTS_FILE);
export const readLocalAdmissions = (dir: string) => readLocal(dir, LOCAL_ADMISSIONS_FILE);
/**
 * The admissions of this device's that let a device it removed back in, once made after the removal: its agents
 * (LOCAL_AGENTS_FILE, keys it checked for agents it put in or linked) and its decided admissions. Never a device
 * confirmed by hand.
 */
const undoingRemovals = (dir: string) => [...readLocalAgents(dir), ...readLocalAdmissions(dir).filter(a => a.decided)];
/**
 * Records an agent whose key this machine checked itself (see LOCAL_AGENTS_FILE), as the agent of `operatorId` (a new
 * one, or `memberId` when known); the newest 32 are kept.
 */
export function recordLocalAgent(dir: string, agent: { id: string; publicKey: string }, member: { operatorId: string; memberId?: string }, now = Date.now(), ticks: AdmissionTicks = {}) {
  recordLocal(dir, LOCAL_AGENTS_FILE, agent, { bound: true, decided: true }, { role: 'agent', ...member }, now, undefined, ticks);
}
/**
 * The one rule for a device that holds a roster but no verified one (the upgrade wait): the newest roster it verified
 * (`anchor`, the last one it keeps) is from before capabilities (rosterUsable), so it has no roster it trusts to judge
 * an admission against (bindingHolds). Nothing is recorded (LOCAL_ADMISSIONS_FILE, LOCAL_AGENTS_FILE, AGENT_LINKS_FILE),
 * certified (certifyLocalAdmissions needs a verified roster: the same condition), or signed or pinned against the anchor:
 * the room's host refuses to admit or link (local-api.ts command), and no person adds an agent, whose link would be
 * pinned to the anchor's host (agents.ts verifiedHostOf). Its first roster from this release ends the wait a moment
 * later. Another person's link to a device goes ahead, unrecorded: the host confirms that device. A removal the host asks
 * for applies at once (it only takes devices out), and so does a re-anchor on its operator's room link.
 */
export const admissionsPaused = (anchor: SignedRoster | undefined): boolean => !!anchor && !rosterUsable(anchor);
/**
 * Whether device `deviceId` (this device's own identity) is the host device of `anchor`: the room's host as its roster
 * says, never the room service, and never by a member id the service fed (agents.ts verifiedHostOf compares the same way).
 */
export const hostsRoster = (anchor: SignedRoster, deviceId: string): boolean => anchor.body.host === deviceId;
/** What this device answers linking one of its person's devices, or adding an agent, while ownRosterMember refuses. */
export const NOT_ON_ROSTER_MESSAGE = "This device is not admitted to the room yet. The room's device list it keeps does not list it as a person, so it links no device and adds no agent until it does. Try again in a moment.";
export class NotOnRoster extends Error {
  readonly code = 'NOT_ON_ROSTER';
  constructor() { super(NOT_ON_ROSTER_MESSAGE); }
}
/**
 * This device's own member, in a person device's room folder `dir`: whom it links one of its person's devices as
 * (local-api.ts) and who operates an agent it adds (agents.ts putIntoRoom). Under a roster (`kept`, the newest one this
 * device keeps, read strictly by the caller; one from before capabilities included), the member that roster lists this
 * device (`deviceId`, its own identity) under, whatever the room service says. A roster that does not list this device
 * as a person throws NotOnRoster: the service's word is never taken instead. Only with no roster at all (a room's first
 * host before its first roster, or a member before it took one) is the service's word, as the runner last heard it
 * (PERSON_STATUS_FILE), all there is: the first roster lists its host under that same member (buildNextHostRoster takes
 * the service's record for it), and from then on the roster answers.
 */
export function ownRosterMember(dir: string, deviceId: string, kept: SignedRoster | undefined): string | undefined {
  if (kept) {
    const self = kept.body.devices.find(d => d.id === deviceId);
    if (!self || self.role !== 'human' || typeof self.memberId !== 'string') throw new NotOnRoster();
    return self.memberId;
  }
  const said = readJson<{ memberId?: unknown }>(join(dir, PERSON_STATUS_FILE), {}).memberId;
  return typeof said === 'string' ? said : undefined;
}
/** What the host answers an admission with while admissions are paused (admissionsPaused). */
export const ADMISSION_UPGRADING_MESSAGE = 'The room’s device list is being upgraded. Try again in a moment.';
/**
 * What this device answers an admission, a link or adding an agent with while the rosters it keeps cannot be read
 * (`rosterHistory({ strict: true })` throws): a hold, never taken as holding no roster.
 */
export const ROSTER_HISTORY_UNREADABLE_MESSAGE = "This device can't read the room's device list it keeps, so until it can it admits no one, makes no link, adds no agent and removes no member as a whole. Removing a single device still goes ahead; if it is someone's last device, the room service also removes the agents they run.";
/**
 * What the room's host answers a removal with while its record of removals (LOCAL_REMOVALS_FILE) cannot be read: refused
 * before the room service hears of it, since a removal it could not record would not hold once the record is mended.
 */
export const REMOVALS_UNREADABLE_REFUSAL = "This device can't read the removals it recorded for this room, so it removes no one until it can. Nothing was removed.";
/**
 * Records a request admitted or a device linked from the app's page (see LOCAL_ADMISSIONS_FILE), as `member`, dated after
 * every removal of the device this host holds (its own record and `roster`'s, decidedAfterRemovals).
 */
export function recordLocalAdmission(dir: string, device: { id: string; publicKey: string }, by: AdmissionKind, member: MemberBinding, now = Date.now(), roster?: SignedRoster, ticks: AdmissionTicks = {}) {
  recordLocal(dir, LOCAL_ADMISSIONS_FILE, device, by, member, now, roster, ticks);
}
/**
 * What the app's page is told this device trusts (RoomStatus.trust), from the runner's verified roster and in place of
 * anything the room service sends, as a browser's own engine tells its page (BrowserPeers.prepareStatus): the devices
 * the service lists that the roster neither lists nor certifies (`unconfirmed`: the page shows them as waiting for the
 * host, never as ordinary devices), whether this device itself waits, whether the roster is stale (as a browser says), the host the roster names and the member it is
 * listed under (`host`, `hostMember`), the fragment of the room links the page makes (`invite`: this device's link secret
 * and that host's pin, as a browser makes it, join-proof.ts roomLinkFragment), the join requests that proved that secret
 * (`linkedRequests`), the waiting companion requests whose statement the runner checked, this device's own member as the
 * roster lists it, and the listed devices the roster removed or this host's removals keep out (`removedDevices`, a removal
 * no roster names yet included), which a confirmation from the page never brings back (server/local-api.ts trust-confirm). Nothing before this device is admitted.
 */
export function pageTrust(status: RoomStatus, trust: TrustedDevices, self: string, attestedRequests: readonly string[] = [],
  link: { key?: string; linkedRequests?: readonly string[]; stale?: boolean } = {}): RoomStatus['trust'] | undefined {
  if (!status.memberId) return undefined;
  const ownMember = trust.listedHuman(self)?.memberId;
  const { ids: removedHereIds, members: removedHereMembers } = trust.excluded;
  const removedDevices = trust.roster ? (status.devices ?? []).filter(d => trust.roster!.body.removed.some(r => r.id === d.id)
    || removedHereIds.has(d.id) || removedHereMembers.has(d.memberId)).map(d => d.id) : [];
  const host = trust.roster?.body.host, hostMember = rosterHostMember(trust.roster);
  const canFailoverHost = Boolean(
    trust.roster
    && trust.roster.body.host !== self
    && canDeviceFailoverHost(trust.roster.body, self)
    && roomSupportsHostFailover(status, self, { removedIds: removedHereIds }),
  );
  const isAdmin = Boolean(trust.roster && ownMember && isRoomAdminMember(trust.roster.body, ownMember));
  const canAdminRoster = Boolean(
    trust.roster
    && trust.roster.body.host !== self
    && !canFailoverHost
    && canDeviceAdminRoster(trust.roster.body, self)
    && roomSupportsAdmins(status, self, { removedIds: removedHereIds }),
  );
  const deviceAdmissions = trust.admissionTimes();
  const certified = (status.devices ?? []).filter(d => trust.isDelegated(d.id)).map(d => d.id);
  return {
    unconfirmed: trust.unconfirmed(status.devices, self),
    ...(certified.length ? { certified } : {}),
    ...(trust.anchored && !trust.has(self) ? { waiting: true as const } : {}),
    ...(link.stale ? { stale: true as const } : {}),
    ...(host ? { host } : {}),
    ...(canFailoverHost ? { canFailoverHost: true as const } : {}),
    ...(isAdmin ? { isAdmin: true as const } : {}),
    ...(canAdminRoster ? { canAdminRoster: true as const } : {}),
    ...(hostMember ? { hostMember } : {}),
    ...(deviceAdmissions ? { deviceAdmissions } : {}),
    ...(link.key ? { invite: roomLinkFragment(link.key, host) } : {}),
    ...(link.linkedRequests?.length ? { linkedRequests: [...link.linkedRequests] } : {}),
    ...(attestedRequests.length ? { attestedRequests: [...attestedRequests] } : {}),
    ...(ownMember ? { ownMember } : {}),
    ...(removedDevices.length ? { removedDevices } : {}),
  };
}
/**
 * Who the app's page treats as the room's host (RoomStatus.ownerId): the member the runner's verified roster lists its
 * host device under. Only with no roster at all is it the room service's word, and then the page is told no `host`, so
 * nothing that needs the host verified is offered (server/local-api.ts trust-confirm refuses it too).
 */
export function pageOwnerId(status: RoomStatus, trust: TrustedDevices): string | undefined {
  return trust.roster ? rosterHostMember(trust.roster) : status.ownerId;
}
/**
 * Who the app's page treats as room admins (RoomStatus.adminIds): strictly from the runner's verified roster
 * (`roster.body.admins`), never the coordinator's claim once a verified roster is held.
 */
export function pageAdminIds(status: RoomStatus, trust: TrustedDevices): string[] | undefined {
  if (trust.roster) return trust.roster.body.admins?.length ? [...trust.roster.body.admins] : undefined;
  return status.adminIds?.length ? [...status.adminIds] : undefined;
}
export type HostTransferErrorCode =
  | 'host-transfer-no-roster'
  | 'host-transfer-not-host'
  | 'host-transfer-target-missing'
  | 'host-transfer-unsent'
  | 'admission-roster-upgrading'
  | 'roster-history-unreadable'
  | 'local-removals-unreadable';

export class HostTransferError extends Error {
  constructor(readonly status: number, message: string, readonly code: HostTransferErrorCode) {
    super(message);
  }
}

async function rosterAnswerHolds(roomId: string, got: unknown, step: SignedRoster): Promise<boolean> {
  if (!got || typeof got !== 'object' || Array.isArray(got)) return false;
  const candidate = got as SignedRoster;
  if (!candidate.body || typeof candidate.body !== 'object' || typeof candidate.body.version !== 'number' || typeof candidate.signature !== 'string') {
    return false;
  }
  try {
    if (candidate.body.version === step.body.version) {
      return candidate.signature === step.signature
        && candidate.head === step.head
        && await hashRosterBody(candidate.body) === await hashRosterBody(step.body);
    }
    if (candidate.body.version === step.body.version + 1) {
      return (await verifyRoster(candidate, { roomId, previous: step })).ok;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Performs an atomic, CAS-first signed host transfer on a Desktop person device (`server/local-api.ts`).
 * - If the room has no roster and does not use the relay, returns `{ rostered: false }` so the caller may send a bare
 *   `transfer-host`.
 * - If the room uses rosters, builds and signs a `tv: 1` handoff roster from the verified anchor (performing same-member
 *   `#494` failover `v -> v+1` first if this is a failover-capable secondary host device), persists `roster-pending-cas.json`
 *   BEFORE sending so a concurrent `runBridge` loop or retry can never sign a competing `v+1`, submits `{ memberId, roster,
 *   expectedPrevVersion }` atomically via `transfer-host`, clears `pendingCas` only after confirmed adoption or definite
 *   pre-commit 4xx refusal (`400`/`403`/`404`/`426`), and reuses an identical `pendingCas` on same-target retry.
 */
export async function transferHostOnAgent(
  agent: BrowserAgent,
  targetMemberId: string,
  options: { now?: () => number; status?: PersonStatus | RoomStatus } = {},
): Promise<{ rostered: false } | { rostered: true; roster: SignedRoster }> {
  let anchor: SignedRoster | undefined;
  try {
    anchor = agent.rosterHistory({ strict: true }).at(-1);
  } catch {
    throw new HostTransferError(409, ROSTER_HISTORY_UNREADABLE_MESSAGE, 'roster-history-unreadable');
  }
  const runnerTrust = readRunnerTrust(agent.dir);
  const status = options.status ?? readJson<PersonStatus | undefined>(join(agent.dir, PERSON_STATUS_FILE), undefined);

  if (!anchor) {
    const expectsRoster = Boolean(status?.relayUrl || status?.roster || runnerTrust?.trust?.host);
    if (expectsRoster) {
      throw new HostTransferError(409, 'No verified roster available for host transfer.', 'host-transfer-no-roster');
    }
    return { rostered: false };
  }

  if (admissionsPaused(anchor)) {
    throw new HostTransferError(409, ADMISSION_UPGRADING_MESSAGE, 'admission-roster-upgrading');
  }
  if (roomSyncPaused(runnerTrust?.trust) || agent.rosterHold()) {
    throw new HostTransferError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'host-transfer-unsent');
  }
  let pendingCas: SignedRoster | undefined;
  try {
    if (agent.rosterUnpublished().length > 0) {
      throw new HostTransferError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'host-transfer-unsent');
    }
    pendingCas = agent.rosterPendingCas();
  } catch (error) {
    if (error instanceof HostTransferError) throw error;
    throw new HostTransferError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'host-transfer-unsent');
  }

  // Reconcile any persisted pendingCas against `anchor` and `status.roster` before validating or reusing it.
  if (pendingCas) {
    if (pendingCas.body.version <= anchor.body.version) {
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      pendingCas = undefined;
    } else if (pendingCas.body.version === anchor.body.version + 1 && pendingCas.body.prev !== await hashRosterBody(anchor.body)) {
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      pendingCas = undefined;
    } else if (status?.roster && await rosterAnswerHolds(agent.roomId, status.roster, pendingCas)) {
      const confirmedStatus = status.roster as SignedRoster;
      const pendingHost = pendingCas.body.devices.find(d => d.id === pendingCas!.body.host);
      const wasForTarget = Boolean(
        pendingHost
        && pendingHost.memberId === targetMemberId
        && await pendingCasMatchesStep(pendingCas, anchor, pendingCas.body.host, { transfer: true }),
      );
      if (confirmedStatus.body.version > pendingCas.body.version) agent.recordVerifiedRoster(pendingCas);
      agent.recordVerifiedRoster(confirmedStatus, confirmedStatus.body.host);
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      pendingCas = undefined;
      anchor = confirmedStatus;
      if (wasForTarget) return { rostered: true, roster: confirmedStatus };
    }
  }

  let removals: LocalRemoval[];
  try {
    removals = readLocalRemovals(agent.dir);
  } catch {
    throw new HostTransferError(409, REMOVALS_UNREADABLE_REFUSAL, 'local-removals-unreadable');
  }

  const selfId = (await agent.ensureIdentity()).id;
  const now = options.now ?? Date.now;
  const liveDevices = status?.devices ?? runnerTrust?.devices;

  const isCurrentHost = anchor.body.host === selfId;
  const canFailover = !isCurrentHost
    && Boolean(canDeviceFailoverHost(anchor.body, selfId))
    && !!status
    && roomSupportsHostFailover(status as RoomStatus, selfId, { removedIds: new Set(removals.map(r => r.id)) });
  if (!isCurrentHost && !canFailover) {
    throw new HostTransferError(403, 'Only the current host device can sign a host transfer.', 'host-transfer-not-host');
  }

  const anchorHostMemberId = anchor.body.devices.find(d => d.id === anchor.body.host)?.memberId;
  if (anchorHostMemberId && targetMemberId === anchorHostMemberId) {
    throw new HostTransferError(409, 'That person is already the host.', 'host-transfer-target-missing');
  }

  // Pre-validate target eligibility before attempting any failover publish.
  if (!pickHostTransferTarget(anchor, targetMemberId, liveDevices)) {
    throw new HostTransferError(400, 'New host device must be an active non-delegated human device in the verified roster.', 'host-transfer-target-missing');
  }

  let current = anchor;
  if (!isCurrentHost) {
    const reusedFailover = await pendingCasMatchesStep(pendingCas, current, selfId, { transfer: false })
      ? pendingCas
      : undefined;
    if (pendingCas && !reusedFailover) {
      throw new HostTransferError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'host-transfer-unsent');
    }
    const failover = reusedFailover ?? await hostFailoverRoster(agent.roomId, current, selfId, now(), v => agent.sign(v));
    if (!reusedFailover) {
      agent.recordRosterPendingCas(failover);
      pendingCas = failover;
    }
    let failoverAnswer: RoomStatus | undefined;
    try {
      failoverAnswer = answerFields('roster-publish', { roster: failover }, await agent.command('roster-publish', { roster: failover })) as RoomStatus;
    } catch (error) {
      if (isDefinitePreCommitRefusal(error)) {
        try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      }
      throw new HostTransferError(409, 'The room service could not confirm host failover before transfer; refresh and try again.', 'host-transfer-unsent');
    }
    if (!await rosterAnswerHolds(agent.roomId, failoverAnswer?.roster, failover)) {
      throw new HostTransferError(409, 'The room service could not confirm host failover before transfer; refresh and try again.', 'host-transfer-unsent');
    }
    const confirmedFailover = (failoverAnswer?.roster as SignedRoster | undefined) ?? failover;
    if (confirmedFailover.body.version > failover.body.version) agent.recordVerifiedRoster(failover);
    agent.recordVerifiedRoster(confirmedFailover, confirmedFailover.body.host);
    try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
    pendingCas = undefined;
    current = confirmedFailover;
    if (current.body.host !== selfId) {
      throw new HostTransferError(403, 'Only the current host device can sign a host transfer.', 'host-transfer-not-host');
    }
  }

  let reusedTransfer: SignedRoster | undefined;
  if (pendingCas) {
    const pendingHost = pendingCas.body.devices.find(d => d.id === pendingCas!.body.host);
    if (
      pendingHost
      && pendingHost.memberId === targetMemberId
      && pendingHost.role === 'human'
      && !pendingHost.cert
      && await pendingCasMatchesStep(pendingCas, current, pendingCas.body.host, { transfer: true })
    ) {
      reusedTransfer = pendingCas;
    } else {
      throw new HostTransferError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'host-transfer-unsent');
    }
  }

  const targetDevice = reusedTransfer
    ? current.body.devices.find(d => d.id === reusedTransfer!.body.host)
    : pickHostTransferTarget(current, targetMemberId, liveDevices);
  if (!targetDevice || targetDevice.role !== 'human' || targetDevice.cert) {
    throw new HostTransferError(400, 'New host device must be an active non-delegated human device in the verified roster.', 'host-transfer-target-missing');
  }
  if (targetDevice.id === current.body.host) {
    throw new HostTransferError(409, 'That person is already the host.', 'host-transfer-target-missing');
  }

  const expectedPrevVersion = current.body.version;
  const roster = reusedTransfer ?? await hostTransferRoster(agent.roomId, current, targetDevice.id, now(), v => agent.sign(v));
  if (!reusedTransfer) {
    agent.recordRosterPendingCas(roster);
  }
  const sent = { memberId: targetMemberId, roster, expectedPrevVersion };
  let answer: RoomStatus | undefined;
  try {
    answer = answerFields('transfer-host', sent, await agent.command('transfer-host', sent)) as RoomStatus;
  } catch (error) {
    if (isStaleRosterError(error)) {
      // Keep `roster-pending-cas.json` until status settles so neither this caller nor `runBridge` can self-equivocate.
      throw new HostTransferError(409, 'The room roster changed before the host transfer could be published; refresh and try again.', 'host-transfer-unsent');
    }
    if (isDefinitePreCommitRefusal(error)) {
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
    }
    throw error;
  }
  if (!await rosterAnswerHolds(agent.roomId, answer?.roster, roster)) {
    throw new HostTransferError(502, 'The room service could not confirm the host transfer; refresh and try again.', 'host-transfer-unsent');
  }
  const confirmed = (answer?.roster as SignedRoster | undefined) ?? roster;
  if (confirmed.body.version > roster.body.version) agent.recordVerifiedRoster(roster);
  agent.recordVerifiedRoster(confirmed, confirmed.body.host);
  try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
  return { rostered: true, roster: confirmed };
}

export type SetAdminsErrorCode =
  | 'set-admins-no-roster'
  | 'set-admins-not-host'
  | 'set-admins-invalid-target'
  | 'set-admins-unsent'
  | 'admission-roster-upgrading'
  | 'roster-history-unreadable'
  | 'local-removals-unreadable';

export class SetAdminsError extends Error {
  constructor(readonly status: number, message: string, readonly code: SetAdminsErrorCode) {
    super(message);
  }
}

/**
 * Host-only atomic `set-admins` on a Desktop person device (`server/local-api.ts`), strictly CAS-first:
 * - If the room has no roster and does not use the relay, returns `{ rostered: false, adminIds }` so the caller may send
 *   a bare `set-admins`.
 * - If the room uses rosters, builds and signs a host-signed `setAdminsRoster` from the verified anchor (performing
 *   same-member failover `v -> v+1` first if this is a failover-capable secondary host device), persists
 *   `roster-pending-cas.json` BEFORE sending, submits `{ adminIds, roster, expectedPrevVersion }` atomically via
 *   `set-admins`, clears `pendingCas` only after confirmed adoption or definite pre-commit 4xx refusal, and reuses an
 *   identical `pendingCas` on retry after ambiguous 5xx/network failure.
 */
export async function setAdminsOnAgent(
  agent: BrowserAgent,
  adminIds: readonly string[],
  options: { now?: () => number; status?: PersonStatus | RoomStatus } = {},
): Promise<{ rostered: false; adminIds: string[] } | { rostered: true; roster: SignedRoster }> {
  const sorted = [...adminIds].sort();
  if (sorted.length > MAX_ROOM_ADMINS || new Set(sorted).size !== sorted.length || sorted.some(id => !id || typeof id !== 'string' || id.length > 128)) {
    throw new SetAdminsError(400, `Choose up to ${MAX_ROOM_ADMINS} unique active people to be room admins.`, 'set-admins-invalid-target');
  }
  let anchor: SignedRoster | undefined;
  try {
    anchor = agent.rosterHistory({ strict: true }).at(-1);
  } catch {
    throw new SetAdminsError(409, ROSTER_HISTORY_UNREADABLE_MESSAGE, 'roster-history-unreadable');
  }
  const runnerTrust = readRunnerTrust(agent.dir);
  const status = options.status ?? readJson<PersonStatus | undefined>(join(agent.dir, PERSON_STATUS_FILE), undefined);

  if (!anchor) {
    const expectsRoster = Boolean(status?.relayUrl || status?.roster || runnerTrust?.trust?.host);
    if (expectsRoster) {
      throw new SetAdminsError(409, 'No verified roster available to manage room admins.', 'set-admins-no-roster');
    }
    return { rostered: false, adminIds: sorted };
  }

  if (admissionsPaused(anchor)) {
    throw new SetAdminsError(409, ADMISSION_UPGRADING_MESSAGE, 'admission-roster-upgrading');
  }
  if (roomSyncPaused(runnerTrust?.trust) || agent.rosterHold()) {
    throw new SetAdminsError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'set-admins-unsent');
  }
  let pendingCas: SignedRoster | undefined;
  try {
    if (agent.rosterUnpublished().length > 0) {
      throw new SetAdminsError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'set-admins-unsent');
    }
    pendingCas = agent.rosterPendingCas();
  } catch (error) {
    if (error instanceof SetAdminsError) throw error;
    throw new SetAdminsError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'set-admins-unsent');
  }

  // Reconcile any persisted pendingCas against `anchor` and `status.roster` before validating or reusing it.
  if (pendingCas) {
    if (pendingCas.body.version <= anchor.body.version) {
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      pendingCas = undefined;
    } else if (pendingCas.body.version === anchor.body.version + 1 && pendingCas.body.prev !== await hashRosterBody(anchor.body)) {
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      pendingCas = undefined;
    } else if (status?.roster && await rosterAnswerHolds(agent.roomId, status.roster, pendingCas)) {
      const confirmedStatus = status.roster as SignedRoster;
      const wasForTarget = await pendingCasMatchesAdmins(pendingCas, anchor, sorted);
      if (confirmedStatus.body.version > pendingCas.body.version) agent.recordVerifiedRoster(pendingCas);
      agent.recordVerifiedRoster(confirmedStatus, confirmedStatus.body.host);
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      pendingCas = undefined;
      anchor = confirmedStatus;
      if (wasForTarget) return { rostered: true, roster: confirmedStatus };
    }
  }

  let removals: LocalRemoval[];
  try {
    removals = readLocalRemovals(agent.dir);
  } catch {
    throw new SetAdminsError(409, REMOVALS_UNREADABLE_REFUSAL, 'local-removals-unreadable');
  }

  const selfId = (await agent.ensureIdentity()).id;
  const now = options.now ?? Date.now;
  const removedIds = new Set(removals.map(r => r.id));

  const isCurrentHost = anchor.body.host === selfId;
  const canFailover = !isCurrentHost
    && Boolean(canDeviceFailoverHost(anchor.body, selfId))
    && !!status
    && roomSupportsHostFailover(status as RoomStatus, selfId, { removedIds });
  if (!isCurrentHost && !canFailover) {
    throw new SetAdminsError(403, 'Only the room host can manage room admins.', 'set-admins-not-host');
  }

  const validateTargets = (roster: SignedRoster) => {
    const hMember = rosterHostMember(roster);
    for (const adminId of sorted) {
      if (adminId === hMember) {
        throw new SetAdminsError(400, 'The room host cannot also be listed as an admin.', 'set-admins-invalid-target');
      }
      const eligibleInRoster = roster.body.devices.some(d => d.memberId === adminId && d.role === 'human' && !d.cert && !removedIds.has(d.id));
      if (!eligibleInRoster) {
        throw new SetAdminsError(400, 'Every room admin must have an active non-delegated human device in the verified roster.', 'set-admins-invalid-target');
      }
      if (status?.devices && !status.devices.some(d => d.memberId === adminId)) {
        throw new SetAdminsError(400, 'Every room admin must be an active member of this room.', 'set-admins-invalid-target');
      }
    }
  };
  validateTargets(anchor);

  if (canonicalJson(anchor.body.admins ?? []) === canonicalJson(sorted)) {
    return { rostered: true, roster: anchor };
  }

  let current = anchor;
  if (!isCurrentHost) {
    const reusedFailover = await pendingCasMatchesStep(pendingCas, current, selfId, { transfer: false })
      ? pendingCas
      : undefined;
    if (pendingCas && !reusedFailover) {
      throw new SetAdminsError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'set-admins-unsent');
    }
    const failover = reusedFailover ?? await hostFailoverRoster(agent.roomId, current, selfId, now(), v => agent.sign(v));
    if (!reusedFailover) {
      agent.recordRosterPendingCas(failover);
      pendingCas = failover;
    }
    let failoverAnswer: RoomStatus | undefined;
    try {
      failoverAnswer = answerFields('roster-publish', { roster: failover }, await agent.command('roster-publish', { roster: failover })) as RoomStatus;
    } catch (error) {
      if (isDefinitePreCommitRefusal(error)) {
        try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
      }
      throw new SetAdminsError(409, 'The room service could not confirm host failover before updating admins; refresh and try again.', 'set-admins-unsent');
    }
    if (!await rosterAnswerHolds(agent.roomId, failoverAnswer?.roster, failover)) {
      throw new SetAdminsError(409, 'The room service could not confirm host failover before updating admins; refresh and try again.', 'set-admins-unsent');
    }
    const confirmedFailover = (failoverAnswer?.roster as SignedRoster | undefined) ?? failover;
    if (confirmedFailover.body.version > failover.body.version) agent.recordVerifiedRoster(failover);
    agent.recordVerifiedRoster(confirmedFailover, confirmedFailover.body.host);
    try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
    pendingCas = undefined;
    current = confirmedFailover;
    if (current.body.host !== selfId) {
      throw new SetAdminsError(403, 'Only the room host can manage room admins.', 'set-admins-not-host');
    }
    validateTargets(current);
    if (canonicalJson(current.body.admins ?? []) === canonicalJson(sorted)) {
      return { rostered: true, roster: current };
    }
  }

  let reused: SignedRoster | undefined;
  if (pendingCas) {
    if (await pendingCasMatchesAdmins(pendingCas, current, sorted)) {
      reused = pendingCas;
    } else {
      throw new SetAdminsError(409, 'The room service has not taken the rosters this device signed; try again once it has.', 'set-admins-unsent');
    }
  }

  const expectedPrevVersion = current.body.version;
  const roster = reused ?? await setAdminsRoster(agent.roomId, current, sorted, now(), v => agent.sign(v));
  if (!reused) {
    agent.recordRosterPendingCas(roster);
  }
  const sent = { adminIds: sorted, roster, expectedPrevVersion };
  let answer: RoomStatus | undefined;
  try {
    answer = answerFields('set-admins', sent, await agent.command('set-admins', sent)) as RoomStatus;
  } catch (error) {
    if (isStaleRosterError(error)) {
      // Keep `roster-pending-cas.json` until status settles so neither this caller nor `runBridge` can self-equivocate.
      throw new SetAdminsError(409, 'The room roster changed before room admins could be updated; refresh and try again.', 'set-admins-unsent');
    }
    if (isDefinitePreCommitRefusal(error)) {
      try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
    }
    throw error;
  }
  if (!await rosterAnswerHolds(agent.roomId, answer?.roster, roster)) {
    throw new SetAdminsError(502, 'The room service could not confirm the room admin update; refresh and try again.', 'set-admins-unsent');
  }
  const confirmed = (answer?.roster as SignedRoster | undefined) ?? roster;
  if (confirmed.body.version > roster.body.version) agent.recordVerifiedRoster(roster);
  agent.recordVerifiedRoster(confirmed, confirmed.body.host);
  try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
  return { rostered: true, roster: confirmed };
}

/**
 * Drops the admissions in LOCAL_ADMISSIONS_FILE this device did not check the key of (not `bound`) when the host role
 * reaches this device's member (roster-check.ts hostArrival): on a `transfer` all of them, so nothing confirmed or
 * admitted by hand before is certified or listed as the host's word without a fresh look; when no roster was held
 * before (`unknown-before`), those recorded while no verified roster named this member the host (not `asHost`).
 * Admissions whose key this device checked stay.
 */
export function dropByHandAdmissions(dir: string, arrival: 'transfer' | 'unknown-before') {
  const list = readLocal(dir, LOCAL_ADMISSIONS_FILE), kept = keptOnHostArrival(list, arrival);
  if (kept.length !== list.length) replaceFile(join(dir, LOCAL_ADMISSIONS_FILE), JSON.stringify(kept));
}
/** The join requests whose device proved it holds `key` (join-proof.ts), as a browser finds them (BrowserPeers.proves). */
export async function requestsByLink(roomId: string, key: string, requests: readonly JoinRequest[] | undefined, verdicts = new Map<string, boolean>()): Promise<string[]> {
  const found: string[] = [];
  for (const r of requests ?? []) {
    if (!r.device?.joinProof) continue;
    const at = `${key}|${r.device.publicKey}|${r.device.joinProof}`;
    let ok = verdicts.get(at);
    if (ok === undefined) {
      ok = await verifyJoinProof(key, roomId, r.device.publicKey, r.device.joinProof);
      if (verdicts.size >= 256) verdicts.clear();
      verdicts.set(at, ok);
    }
    if (ok) found.push(r.id);
  }
  return found;
}
/**
 * In a person device's room folder, the secret of the room links its page makes (join-proof.ts): made the first time it
 * is needed, never sent to the room service. A join request that proves it came by one of this device's links.
 */
export const ROOM_LINK_KEY_FILE = 'room-link-key.json';
/** Replaces that secret (a roster newly removed a device): links shared before no longer prove a request came with them. */
export function newRoomLinkKey(dir: string): string {
  const key = newJoinKey();
  replaceFile(join(dir, ROOM_LINK_KEY_FILE), JSON.stringify({ key }));
  return key;
}
export function roomLinkKey(dir: string): string | undefined {
  try {
    const key = (JSON.parse(readFileSync(join(dir, ROOM_LINK_KEY_FILE), 'utf8')) as { key?: unknown } | null)?.key;
    if (typeof key === 'string' && JOIN_KEY.test(key)) return key;
  } catch (error) {
    // Only a missing file is made anew: one that cannot be read now may hold the secret links already carry.
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' && !(error instanceof SyntaxError)) return undefined;
  }
  const key = newJoinKey();
  try { replaceFile(join(dir, ROOM_LINK_KEY_FILE), JSON.stringify({ key })); return key; } catch { return undefined; }
}
/**
 * Drops the admissions the roster has dealt with (it lists the device under that key, or removed it since the
 * admission), and fills in a new member's id the first time the service lists the device as that member. Re-admitting a
 * removed device takes a new admission made after the removal.
 * An admission the roster took up also ends the removals this host recorded for that device before it (LOCAL_REMOVALS_FILE),
 * first: the admission was the newer evidence that kept them from applying (localRemovalsFor), and a removal decision is
 * applied once. Taken up means the roster knows the device under the admitted key, listed or kept waiting for a capability
 * (RosterBody.waiting), and names no removal of it since the admission: so a readmitted device that waits ends its
 * removal at once, and nothing rests on its admission record outliving the waiting (the 14 days and 32 records
 * recordLocal keeps). The roster is one this device verified, whose host lists or keeps waiting only devices it listed
 * before or admitted itself (buildNextHostRoster), never one the room service lists; and only an admission this device
 * recorded after the removal ends it. A removal recorded after the admission stays. Unreadable removals keep the
 * admission, so nothing ends.
 */
export function settleLocalAdmissions(dir: string, roster: SignedRoster, status: RoomStatus) {
  const listed = (a: LocalAdmission) => roster.body.devices.some(e => e.id === a.id && e.sign === a.publicKey);
  const known = (a: LocalAdmission) => rosterKnown(roster.body).some(e => e.id === a.id && e.sign === a.publicKey)
    && !roster.body.removed.some(r => r.id === a.id && r.at >= a.at);
  const takenUp = undoingRemovals(dir).filter(known);
  let removalsEnded = true;
  if (takenUp.length) {
    try {
      const removals = readLocalRemovals(dir);
      const left = removals.filter(r => !takenUp.some(a => a.id === r.id && a.at > r.at));
      if (left.length !== removals.length) replaceFile(join(dir, LOCAL_REMOVALS_FILE), JSON.stringify(left));
    } catch { removalsEnded = false; }
  }
  for (const file of [LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE]) {
    const list = readLocal(dir, file);
    let changed = false;
    const kept = list.flatMap(a => {
      if ((listed(a) && removalsEnded) || roster.body.removed.some(r => r.id === a.id && r.at >= a.at)) { changed = true; return []; }
      const dev = a.member.memberId === undefined ? status.devices?.find(d => d.id === a.id && d.publicKey === a.publicKey) : undefined;
      if (dev && bindingHolds(a.member, dev, status.members, roster)) { changed = true; return [{ ...a, member: { ...a.member, memberId: dev.memberId } }]; }
      return [a];
    });
    if (changed) { try { replaceFile(join(dir, file), JSON.stringify(kept)); } catch { /* Settled again next pass. */ } }
  }
}
/**
 * The member, role and operator a device this device admitted is listed under: those the service lists it under now,
 * when they match the admission (bindingHolds) and the roster has not removed the device since. Undefined otherwise.
 */
/** Drops every admission this device recorded for the devices a newly verified roster removes, whatever the times say. */
export function dropLocalAdmissionsFor(dir: string, ids: readonly string[]) {
  if (!ids.length) return;
  for (const file of [LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE]) {
    const list = readLocal(dir, file), kept = list.filter(a => !ids.includes(a.id));
    if (kept.length !== list.length) { try { replaceFile(join(dir, file), JSON.stringify(kept)); } catch { /* Dropped again at the next roster. */ } }
  }
}
export function localAdmissionBinding(dir: string, device: { id: string; publicKey: string; memberId: string }, status: RoomStatus, roster: SignedRoster | undefined): RosterBinding | undefined {
  const removedAt = roster?.body.removed.find(r => r.id === device.id)?.at;
  // After a removal the roster names, only an admission that may undo it (undoingRemovals) holds.
  const held = (removedAt === undefined ? [...readLocalAgents(dir), ...readLocalAdmissions(dir)] : undoingRemovals(dir)).some(a => a.id === device.id
    && a.publicKey === device.publicKey && (removedAt === undefined || a.at > removedAt) && bindingHolds(a.member, device, status.members, roster));
  return held ? serviceBinding(device, status) : undefined;
}
/**
 * Removals the host asked for from the app's page, as the devices they take out and when (recordLocalRemoval), written
 * by the local API before the room service answers: as the room's host, the runner's next rosters leave those devices
 * out and name them as revoked whatever the service does (localRemovalsFor). A newer admission from this device brings
 * one back.
 */
export const LOCAL_REMOVALS_FILE = 'removals.json';
/**
 * A room link its operator opened for an agent whose roster fell out of the history the room service keeps (`{ pin,
 * until, newHost? }`): the runner takes the room's current roster again only on it, once, before `until`
 * (BrowserAgent.reanchorPin), and drops it whether it was used or refused. Written only while the runner says it needs
 * a link (RELINK_FILE) and only for the host it holds the room under (by `reanchor` or by the person app's join), or,
 * while it says the host changed (HOST_CHANGED_FILE), for the new host its operator typed (`reanchor --new-host`).
 * REANCHOR_WAIT_MS is how long it counts.
 */
export const REANCHOR_FILE = 'reanchor.json';
export const REANCHOR_WAIT_MS = 10 * 60_000;
/**
 * Written by the runner while the service says it no longer keeps the rosters after the one it holds, and serves one the
 * same host signed (`{ version, offered, host }`): it needs a link from that host.
 */
export const RELINK_FILE = 'roster-relink.json';
/**
 * In an agent's own folder (beside `browser-agents/`), the host each of its rooms was last held under (`{ [roomId]:
 * host }`): kept when a room's folder is removed, so connecting to the same room again with a link that names another
 * host is refused unless its operator names that host (`connect --new-host`). Recorded as rosters are verified and at
 * each connect; the newest 256 rooms.
 */
export const ROOM_HOSTS_FILE = 'room-hosts.json';
/** ROOM_HOSTS_FILE is there but cannot be read or parsed: no host it remembers is known, so `connect` is refused. */
export class RoomHostsUnreadable extends Error {
  readonly code = 'ROOM_HOSTS_UNREADABLE';
  constructor(detail: string) {
    super(`This agent's ${ROOM_HOSTS_FILE}, the host each of its rooms was held under, cannot be read (${detail}): nothing was changed. Restore the file; or, after checking each room's host with the host directly, outside the room, delete it.`);
  }
}
/** The hosts ROOM_HOSTS_FILE remembers: none when the file is not there; there but unreadable, RoomHostsUnreadable. */
export function readRoomHosts(agentHome: string): Record<string, string> {
  let raw: unknown;
  try { raw = readJsonStrict<unknown>(join(agentHome, ROOM_HOSTS_FILE), {}); } catch (error) {
    throw new RoomHostsUnreadable(error instanceof Error ? error.message : String(error));
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RoomHostsUnreadable('it is not a record of rooms');
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string' && /^[0-9a-f]{32,64}$/.test(e[1])));
}
/**
 * Records `host` as the one `roomId` is held under in `agentHome` (ROOM_HOSTS_FILE). A longer form of the same host is
 * kept. Another host replaces the one remembered only with `replace` (a roster this agent verified, or its operator's
 * `connect --new-host`): a connect never does. An unreadable file is left as it is.
 */
export function rememberRoomHost(agentHome: string, roomId: string, host: string, options: { replace?: boolean } = {}) {
  if (!agentHome || !/^[0-9a-f]{32,64}$/.test(host)) return;
  let hosts: Record<string, string>;
  try { hosts = readRoomHosts(agentHome); } catch { return; }
  const was = hosts[roomId];
  if (was && (was === host || (was.startsWith(host) && was.length > host.length))) return;
  if (was && !host.startsWith(was) && !options.replace) return;
  delete hosts[roomId];
  hosts[roomId] = host;
  const kept = Object.entries(hosts).slice(-256);
  try { replaceFile(join(agentHome, ROOM_HOSTS_FILE), JSON.stringify(Object.fromEntries(kept))); } catch { /* Recorded again at the next roster. */ }
}
/**
 * Written by the runner while the service says it no longer keeps the rosters after the one it holds, and serves one
 * another host signed (`{ version, offered, anchored, served }`): a change of host it cannot check, taken only on its
 * operator's `reanchor --new-host`.
 */
export const HOST_CHANGED_FILE = 'roster-host-changed.json';
export type RelinkState = { kind: 'relink'; host: string; unreadable?: true } | { kind: 'hostChanged'; anchored: string; served: string };
/**
 * The runner's own record of why it needs a link, if it does. A record that is there but cannot be read or parsed is
 * not none: it holds as a relink whose host is unknown (`unreadable`), which no link can end (recordReanchorPin), only
 * a roster that verifies from the one kept (the runner then drops the record), or the operator restoring or deleting it.
 */
export function relinkState(dir: string): RelinkState | undefined {
  const read = (file: string): Record<string, unknown> | 'unreadable' | undefined => {
    try {
      const value = readJsonStrict<unknown>(join(dir, file), undefined);
      return value === undefined ? undefined : value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : 'unreadable';
    } catch { return 'unreadable'; }
  };
  const unreadable: RelinkState = { kind: 'relink', host: '', unreadable: true };
  const changed = read(HOST_CHANGED_FILE);
  if (changed === 'unreadable') return unreadable;
  if (changed) return typeof changed.anchored === 'string' && typeof changed.served === 'string' ? { kind: 'hostChanged', anchored: changed.anchored, served: changed.served } : unreadable;
  const relink = read(RELINK_FILE);
  if (relink === 'unreadable') return unreadable;
  if (relink) return typeof relink.host === 'string' && relink.host ? { kind: 'relink', host: relink.host } : unreadable;
  return undefined;
}
/**
 * Records a link's pin for a re-anchor, only where it may count (REANCHOR_FILE): the runner needs a link from the host it
 * holds the room under and the pin names that host, or (`newHost`, the operator's typed fingerprint) the runner reports
 * that the host changed and the pin names the new one. Anything else is refused, and nothing is recorded.
 */
export function recordReanchorPin(dir: string, pin: string, options: { newHost?: boolean; now?: number } = {}) {
  if (!HOST_PIN.test(pin) || /^0+$/.test(pin)) throw new Error("The room link carries no host pin (h=), so it cannot bring this room back. Ask the room's host for the link again.");
  const state = relinkState(dir);
  const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
  const fp = (id: string) => id.slice(0, 32);
  if (!state) throw new Error('This room does not need a link to come back: its device list is up to date, or the room service has not said it no longer keeps the lists in between. Nothing was recorded.');
  if (state.kind === 'relink' && state.unreadable) throw new Error(`This room's record of why it needs a link (${RELINK_FILE} or ${HOST_CHANGED_FILE}) cannot be read, so this device cannot tell which host a link must name: nothing was recorded. It is cleared only when this agent's runner (meshrooms-agent run) verifies a newer device list from the one this device holds, which removes the record; one-shot commands never clear it. Otherwise restore the file from a copy.`);
  if (state.kind === 'relink') {
    if (!same(pin, state.host)) throw new Error(`This room link names another host than the one this device holds the room under (${fp(state.host)}). A change of host is never taken from a room link; nothing was recorded.`);
  } else if (!options.newHost) {
    throw new Error(`The room service presents this room under another host than the one this device holds it under (${fp(state.anchored)}), and this device cannot tell whether the host really changed. Opening a link does not change the host. Ask the host directly, outside the room, for their host fingerprint: only if it differs from ${fp(state.anchored)} did the host change, and then its operator can take it with reanchor --link <link> --new-host <the fingerprint the host gave directly>. Nothing was recorded.`);
  } else if (!same(pin, state.served)) {
    throw new Error(`The new host's fingerprint given is not the host of the device list the room service presents; the fingerprint has to come from the host directly. Nothing was recorded.`);
  }
  replaceFile(join(dir, REANCHOR_FILE), JSON.stringify({ pin, until: (options.now ?? Date.now()) + REANCHOR_WAIT_MS, ...(options.newHost ? { newHost: true } : {}) }));
}
export const needsRelink = (dir: string) => existsSync(join(dir, RELINK_FILE)) || existsSync(join(dir, HOST_CHANGED_FILE));
/**
 * The removals the host recorded (LOCAL_REMOVALS_FILE). None when the file is not there; a file that is there but cannot
 * be read or parsed throws (RemovalsUnreadable): the runner then addresses nobody and signs no roster, and says why,
 * since a roster or a send without the host's removals would reach the devices it removed.
 */
export class RemovalsUnreadable extends Error {
  readonly code = 'REMOVALS_UNREADABLE';
  constructor(detail: string) {
    super(`This room's ${LOCAL_REMOVALS_FILE}, the removals its host recorded, cannot be read (${detail}): this device sends nothing and signs no device list until it can. Restore the file, or, after checking which devices the host removed, delete it and remove them again.`);
  }
}
export function readLocalRemovals(dir: string): LocalRemoval[] {
  const path = join(dir, LOCAL_REMOVALS_FILE);
  let text: string;
  try { text = whileBusy(() => readFileSync(path, 'utf8')); } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw new RemovalsUnreadable(error instanceof Error ? error.message : String(error));
  }
  let list: unknown;
  try { list = JSON.parse(text); } catch (error) { throw new RemovalsUnreadable(error instanceof Error ? error.message : String(error)); }
  if (!Array.isArray(list)) throw new RemovalsUnreadable('it is not a list');
  return list.filter(isLocalRemoval);
}
/**
 * Records a removal the host asks for (`{ memberId }`: the member's devices and the agents it operates; `{ deviceId }`:
 * that device) as the devices it takes out, resolved once, now, from what this host itself verified or admitted: the
 * newest roster it verified (`roster`, members and operators as the roster lists them) and the devices it admitted from
 * the app's page under a known member. Never from the room service's word: a service that names an honest device under
 * the removed member, or leaves one of the member's devices out of its list, changes nothing here.
 */
export function recordLocalRemoval(dir: string, self: string, payload: Record<string, unknown>, roster: SignedRoster | undefined, now = Date.now()) {
  const known = [
    // The roster's devices, those waiting for a capability included (RosterBody.waiting).
    ...(roster ? rosterKnown(roster.body) : []).map(e => ({ id: e.id, memberId: e.memberId, operatorId: e.operatorId })),
    ...[...readLocalAgents(dir), ...readLocalAdmissions(dir)].flatMap(a => a.member.memberId ? [{ id: a.id, memberId: a.member.memberId, operatorId: a.member.operatorId }] : []),
  ];
  // An admin (non-host) may never record local removals targeting the host member or any admin member/device.
  const isAdminOnly = !!roster && canDeviceAdminRoster(roster.body, self);
  const protectedMembers = isAdminOnly
    ? new Set([rosterHostMember(roster), ...(roster.body.admins ?? [])].filter((id): id is string => typeof id === 'string'))
    : undefined;
  const ids = new Set<string>();
  if (typeof payload.deviceId === 'string' && /^[0-9a-f]{64}$/.test(payload.deviceId)) ids.add(payload.deviceId);
  // A member removed whole: its devices, its agents', and (TrustedDevices) every device certified for it or by one of them.
  const member = typeof payload.memberId === 'string' && payload.memberId.length > 0 && payload.memberId.length <= 128 ? payload.memberId : undefined;
  if (member && protectedMembers?.has(member)) return;
  if (member) {
    const agents = new Set(known.filter(d => d.operatorId === member).map(d => d.memberId));
    for (const d of known) if (d.memberId === member || agents.has(d.memberId)) ids.add(d.id);
  }
  if (protectedMembers) {
    for (const id of [...ids]) {
      const target = known.find(d => d.id === id);
      if (target && protectedMembers.has(target.memberId)) ids.delete(id);
    }
  }
  ids.delete(self);
  if (!ids.size) return;
  // Read first: a record that cannot be read throws (RemovalsUnreadable) before anything changes.
  const kept = readLocalRemovals(dir).filter(r => !ids.has(r.id));
  // The admissions this host made of those devices before go with the removal, whatever their dates say (the browser's
  // noteRemoval drops its vouches alike): only one decided after it brings a device back (decidedAfterRemovals), so the
  // order of the host's decisions, not its clock, settles them. Dropped first, so a failure leaves the device out.
  for (const file of [LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE]) dropLocalRecordsOf(dir, file, ids);
  replaceFile(join(dir, LOCAL_REMOVALS_FILE), JSON.stringify([...kept, ...[...ids].map(id => ({ id, at: now, ...(member ? { member } : {}) }))].slice(-MAX_LOCAL_REMOVALS)));
}
/** The devices the removals this host asked for keep out: all of them but one this device admitted again after the removal. */
export function localRemovalsFor(dir: string, self: string): LocalRemoval[] {
  const removals = readLocalRemovals(dir);
  if (!removals.length) return [];
  const readmitted = undoingRemovals(dir);
  return removals.filter(r => r.id !== self && !readmitted.some(a => a.id === r.id && a.at > r.at));
}
/**
 * What a person's runner hosting or admin-publishing `roster` asked to remove (localRemovalsFor): out of the devices it
 * trusts at once (TrustedDevices), whether or not a roster naming the removal is signed yet (one may wait for the room
 * service). Throws RemovalsUnreadable when the record cannot be read.
 */
export function removedHere(agent: { person: boolean; dir: string }, roster: SignedRoster | undefined, self: string): Exclusions {
  return agent.person && !!roster && isEligibleRosterPublisher(roster.body, self) ? exclusionsOf(localRemovalsFor(agent.dir, self), self) : NO_EXCLUSIONS;
}
/** Kept in the room's folder by the device that made the room, before the room service answers: only it starts the room's first roster. */
export const ROOM_CREATED_FILE = 'created.json';
export function recordRoomCreated(dir: string, now = Date.now()) {
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, ROOM_CREATED_FILE), JSON.stringify({ at: now }));
}
export const roomCreatedHere = (dir: string) => existsSync(join(dir, ROOM_CREATED_FILE));
export function readAgentLinks(dir: string, now = Date.now()): LocalAgentLink[] {
  try {
    const list = JSON.parse(readFileSync(join(dir, AGENT_LINKS_FILE), 'utf8'));
    return Array.isArray(list) ? list.filter((l): l is LocalAgentLink => !!l && typeof l.key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(l.key)
      && typeof l.at === 'number' && now - l.at < AGENT_LINK_TTL_MS && (l.replaceMemberId === undefined || typeof l.replaceMemberId === 'string')
      && isKeptTicks(l)) : [];
  } catch { return []; }
}
/** Keeps an agent link's secret made from the app's page (see AGENT_LINKS_FILE); the newest 16 are kept. */
export function recordAgentLink(dir: string, link: { key: string; replaceMemberId?: string } & AdmissionTicks, now = Date.now()) {
  replaceFile(join(dir, AGENT_LINKS_FILE), JSON.stringify([...readAgentLinks(dir, now), { key: link.key, at: now, ...(link.replaceMemberId ? { replaceMemberId: link.replaceMemberId } : {}),
    ...keptTicks(link) }].slice(-16)));
}
function dropAgentLink(dir: string, key: string) {
  replaceFile(join(dir, AGENT_LINKS_FILE), JSON.stringify(readAgentLinks(dir).filter(l => l.key !== key)));
}
/**
 * The shares ticked at an admission this device made (LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE), by device until the
 * roster lists it (src/browser/roster-workspace.ts shareMembers): the host's next roster shares the workspace with its member.
 */
export const admissionShares = (dir: string): string[] =>
  [...readLocalAgents(dir), ...readLocalAdmissions(dir)].flatMap(a => a.workspace ? [DEVICE_SHARE + a.id] : []);
/** The same for the room's earlier history, which only the roster that adds the member gives it (src/browser/roster-newcomers.ts). */
export const admissionEarlierShares = (dir: string): string[] =>
  [...readLocalAgents(dir), ...readLocalAdmissions(dir)].flatMap(a => a.history ? [DEVICE_SHARE + a.id] : []);
/** Whether this device's own admissions (LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE) name `device` under its key. */
export function admittedHere(dir: string, device: { id: string; publicKey: string }): boolean {
  return [...readLocalAgents(dir), ...readLocalAdmissions(dir)].some(a => a.id === device.id && a.publicKey === device.publicKey);
}
/** A roster entry's member, role and operator. */
export type RosterBinding = Pick<RosterEntry, 'memberId' | 'role' | 'operatorId'>;
/** The member, role and operator the room service lists `device` under. */
export function serviceBinding(device: { memberId: string }, status: RoomStatus): RosterBinding {
  const member = status.members?.find(m => m.id === device.memberId);
  return { memberId: device.memberId, role: member?.role === 'agent' ? 'agent' : 'human', ...(member?.operatorId ? { operatorId: member.operatorId } : {}) };
}
/**
 * Written by a person device's runner whenever the room as it last heard it changes: the room service's status without
 * its signals and ICE servers (which carry TURN credentials), devices marked `online` instead of their sessions, the
 * devices it has an open channel to (`connected`), and the agents' activity those channels reported. The local API
 * serves it to the person's own page, which can't poll the room service itself: a second session would take this
 * device's presence over.
 */
export const PERSON_STATUS_FILE = 'status.json';
/**
 * Written by the local API when the person sets what new members can see (src/browser/roster-newcomers.ts) from the
 * desktop page (`{ mode, rosterVersion }`, writeWantedHistory; `{ on, … }` from a release before the three choices), and only on the roster's host device, or, before the room has a roster,
 * on the device that made the room here. This device's runner, as the roster host, signs it into the next roster
 * (buildNextHostRoster) when it builds on the roster version the file was written against (wantedHistory). A roster
 * this device signed without it (a pass already signing when it was asked) moves the file on to that roster, so the
 * next pass signs it; it goes once a roster carries it, and when another device hosts the roster, which ASK_DROPPED_FILE
 * then tells the page. The setting is the host-signed roster's, never the room service's copy.
 */
export const HISTORY_WANTED_FILE = 'history-wanted.json';
/** Written by a person device's runner once a device that has them handed it every message from before its member joined (`{ joined }`). */
export const EARLIER_FETCHED_FILE = 'history-earlier.json';
/** Whether this device can sign roster-backed operator asks (host device, failover-ready host device, or capability-gated admin). */
export function canSignRosterLocally(
  selfId: string,
  roster: SignedRoster,
  status?: PersonStatus | RoomStatus,
  runnerTrust?: RunnerTrust,
): boolean {
  if (roster.body.host === selfId) return true;
  if (canDeviceFailoverHost(roster.body, selfId)) {
    return status?.devices ? roomSupportsHostFailover(status as RoomStatus, selfId) : runnerTrust?.trust?.canFailoverHost === true;
  }
  if (canDeviceAdminRoster(roster.body, selfId)) {
    return status?.devices ? roomSupportsAdmins(status as RoomStatus, selfId) : runnerTrust?.trust?.canAdminRoster === true;
  }
  return false;
}
/** Whether the page on this device may set what new members can see: the roster's host/failover-host/eligible-admin, or the room's maker before any roster. */
export const mayWantHistory = (
  selfId: string,
  roster: SignedRoster | undefined,
  createdHere: boolean,
  status?: PersonStatus | RoomStatus,
  runnerTrust?: RunnerTrust,
) => roster ? canSignRosterLocally(selfId, roster, status, runnerTrust) : createdHere;
export function writeWantedHistory(dir: string, mode: NewcomerMode, roster: SignedRoster | undefined) {
  replaceFile(join(dir, HISTORY_WANTED_FILE), JSON.stringify({ mode, rosterVersion: roster?.body.version ?? 0 }));
  askedAgain(dir);
}
/**
 * Written by this device's runner when what the person asked for on its page (HISTORY_WANTED_FILE, WORKSPACE_SHARE_FILE)
 * was dropped unsigned because another device became the roster's host; the page says so (RoomStatus.trust.askDropped)
 * until the person asks again.
 */
export const ASK_DROPPED_FILE = 'ask-dropped.json';
const askedAgain = (dir: string) => { try { unlinkSync(join(dir, ASK_DROPPED_FILE)); } catch { /* None. */ } };
/** Drops a request file this device may no longer sign (another device hosts the roster), and notes that it did. */
const dropAsked = (dir: string, file: string) => {
  try { unlinkSync(file); } catch { return; }
  try { replaceFile(join(dir, ASK_DROPPED_FILE), JSON.stringify({ at: Date.now() })); } catch { /* The next drop notes it. */ }
};
/**
 * The setting the person last asked for, for the roster this device builds on (`anchor`), as its host: undefined when
 * there is none, or the roster carries it already (the file goes). A file written against an older roster of this
 * device's is moved on to `anchor` (the pass that signed it had already read the file); one this device may not act on
 * (`hosting` false: another device hosts the roster) is dropped, and the page told (ASK_DROPPED_FILE).
 */
export function wantedHistory(dir: string, anchor: SignedRoster | undefined, hosting: boolean): NewcomerMode | undefined {
  const file = join(dir, HISTORY_WANTED_FILE);
  if (!existsSync(file)) return undefined;
  if (!hosting) { dropAsked(dir, file); return undefined; }
  const wanted = readJson<{ mode?: unknown; on?: unknown; rosterVersion?: unknown }>(file, {}), mode = wantedMode(wanted);
  const version = anchor?.body.version ?? 0, at = wanted.rosterVersion;
  if (typeof at !== 'number' || mode === undefined || (at < version && newcomerMode(anchor) === mode)) {
    try { unlinkSync(file); } catch { /* Gone already. */ }
    return undefined;
  }
  // A runner still behind the roster the page saw waits for it.
  if (at > version) return undefined;
  if (at < version) replaceFile(file, JSON.stringify({ mode, rosterVersion: version }));
  return mode;
}
/** The setting HISTORY_WANTED_FILE asks for. */
const wantedMode = (wanted: { mode?: unknown; on?: unknown }): NewcomerMode | undefined =>
  isNewcomerMode(wanted.mode) ? wanted.mode : typeof wanted.on === 'boolean' ? (wanted.on ? 'since' : 'after') : undefined;
/**
 What the local API takes its decisions from (server/local-api.ts: what it records as admitted, and whose statement
 * counts): this device's member, the runner's own `trust`, and the join requests and devices that went with them, as
 * the runner last wrote PERSON_STATUS_FILE. Kept in a file of its own because a runner from before kept the room
 * service's status in PERSON_STATUS_FILE as it came, a `trust` the service sent included: a room upgraded from then
 * holds no RUNNER_TRUST_FILE until this runner writes one, and the local API records nothing from that status.
 */
export const RUNNER_TRUST_FILE = 'trust.json';
export type RunnerTrust = Pick<RoomStatus, 'memberId' | 'trust' | 'requests'> & { devices?: { id: string; publicKey: string; memberId: string }[] };
/** The part of a status the runner writes to RUNNER_TRUST_FILE. */
/** Errors made from a room service's refusal (BrowserAgent.command): by identity, so nothing else can claim to be one. */
const serviceRefusals = new WeakSet<object>();
/**
 * Whether `error` is the room service refusing a command. Its message is the service's, so the local API never reads a
 * code of its own into it (local-api.ts localErrorCode).
 */
export const roomServiceRefusal = (error: unknown) => !!error && typeof error === 'object' && serviceRefusals.has(error);
export function runnerTrustOf(shown: RoomStatus): RunnerTrust {
  return {
    ...(shown.memberId ? { memberId: shown.memberId } : {}),
    ...(shown.trust ? { trust: shown.trust } : {}),
    ...(shown.requests ? { requests: shown.requests } : {}),
    ...(shown.devices ? { devices: shown.devices.map(d => ({ id: d.id, publicKey: d.publicKey, memberId: d.memberId })) } : {}),
  };
}
/** The runner's last RUNNER_TRUST_FILE, or none (not written yet, or unreadable). */
export function readRunnerTrust(dir: string): RunnerTrust | undefined {
  const value = readJson<unknown>(join(dir, RUNNER_TRUST_FILE), undefined);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RunnerTrust : undefined;
}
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
/**
 * How often a pure activity-heartbeat tick (with no state/member/request change) refreshes `status.json`. The page
 * shows an agent whose last packet arrived over PACKET_STALE_MS (90 s) ago as not listening, and a packet can already
 * be ACTIVITY_RESEND_MS old when it is written, so this plus that plus a runner pass stays under 90 s.
 */
export const STATUS_HEARTBEAT_WRITE_MS = 30_000;
/** The status a person device's runner keeps for the local API (see PERSON_STATUS_FILE). */
export function personStatusOf(next: RoomStatus, connected: string[], activity: Record<string, ActivityRecord>): PersonStatus {
  const { signals: _, iceServers: __, devices, ...rest } = next;
  return { ...rest, ...(devices ? { devices: devices.map(({ session, ...d }) => ({ ...d, online: !!session })) } : {}), connected, activity };
}
/**
 * Semantic fingerprint of `PersonStatus` that strips volatile per-second `activity[id].heartbeat` timestamps so
 * `keepStatus` rewrites `status.json` immediately on real state/presence/request changes while throttling pure
 * heartbeat-only ticks to `STATUS_HEARTBEAT_WRITE_MS`.
 */
export function personStatusSemanticKey(status: PersonStatus): string {
  const activity = Object.fromEntries(
    Object.entries(status.activity).map(([id, rec]) => {
      const { heartbeat: _, receivedAt: __, ...stable } = rec;
      return [id, stable];
    }),
  );
  return JSON.stringify({ ...status, activity });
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
  rosterAnchorHost?: string;
  rosterHighest?: number;
  rosterMarked?: boolean;
  rosterHold?: Record<string, unknown>;
  rosterUnpublished?: SignedRoster[];
  rosterPendingCas?: SignedRoster;
  hostFailoverAdvertised?: string;
  roomAdminsAdvertised?: string;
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
/**
 * How long listenMessages keeps a parsed messages.json it has seen unchanged before reading it again anyway: a cheap guard
 * against a change its mark could miss (two writes of the same size within the clock's resolution).
 */
export const LISTEN_REREAD_MS = 30_000;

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
  /** This device's id, once it has a key: read from its key file, never creating one. */
  deviceId(): string | undefined {
    if (this.identity) return this.identity.id;
    if (this.stateless || !this.identityFile) return undefined;
    try { const id = JSON.parse(readFileSync(this.identityFile, 'utf8'))?.id; return typeof id === 'string' ? id : undefined; } catch { return undefined; }
  }
  /** Metadata of a file named by a stored (verified) message, by attachment id or hash. */
  /** The messages that still show their content: a deleted (retracted) one carries no text or files, whatever it held. */
  visibleMessages(): Stored[] { return this.messages().filter(m => !isRetracted(m)); }
  /**
   * The visible message that carries an attachment (by attachment id or hash) and its reference there; the first such
   * message when the same file was shared more than once. Listing, fetching, serving and the holder diagnostics all
   * resolve files here, so a file only deleted messages carried resolves to nothing, and they never disagree.
   *
   * A hash names its bytes whichever message carries it. An attachment id does not: its sender chose it, and it is
   * unique only inside one message, so another member can sign a message that reuses it for a different file.
   * `message` says which message is meant, and the entry returned is that message's own (its name, type and sender).
   * Without it, an id that different messages show differently (other bytes, or the same bytes under another name or
   * type) is refused (`ATTACHMENT_ID_AMBIGUOUS`), never resolved to whichever message happens to be stored first.
   *
   * A message id is not unique either: a member can sign a message under an id another member's message has, and the
   * copy that arrived first is the one the room shows under that id. So `message` is `<id>` or `<deviceId>:<id>`
   * (as a `listen` cursor is). The device form resolves inside exactly that copy. A bare id resolves only while it
   * cannot matter which copy is meant: one stored copy, or every stored copy showing that attachment alike (the same
   * bytes under the same name and type, and whatever else is reported of it). A copy that is deleted, one that lacks
   * the attachment, or one that shows it differently makes the bare id ambiguous: it is refused with the device form
   * of every copy, each marked with what it is, never resolved to the copy that is left.
   */
  attachmentReference(key: string, message?: string): { ref: AttachmentRef; body: MessageBody } | undefined {
    const ambiguous = (text: string) => Object.assign(new Error(text), { code: 'ATTACHMENT_ID_AMBIGUOUS' });
    // Alike in everything `attachment` reports, so the answer is the same whichever entry is meant.
    const reported = ({ id, name, type, size, sha256, width, height }: AttachmentRef) => JSON.stringify([id, name, type, size, sha256, width, height]);
    if (message === undefined) {
      const visible = this.visibleMessages();
      if (isSha256(key)) {
        for (const { packet: { body } } of visible) for (const ref of body.attachments || []) if (ref.sha256 === key) return { ref, body };
        return undefined;
      }
      const found = visible.flatMap(({ packet: { body } }) => (body.attachments || []).filter(ref => ref.id === key).map(ref => ({ ref, body })));
      // The same bytes under another name or type are another answer too: a message that reuses an id for the same
      // file does not get to rename it, or retype it, for whoever asks by that id.
      if (new Set(found.map(({ ref }) => reported(ref))).size <= 1) return found[0];
      // Each by its id, or by `<deviceId>:<id>` when another stored message has that id.
      const stored = this.messages(), shared = (id: string) => stored.filter(m => m.packet.body.id === id).length > 1;
      const forms = [...new Set(found.map(({ body }) => shared(body.id) ? messageKey(body.deviceId, body.id) : body.id))];
      throw ambiguous(`Attachment id ${key} names different files (or the same file under another name or type) in ${forms.length} messages (${forms.join(', ')}). `
        + (forms.some(form => form.includes(':')) ? 'Say which message you mean with --message, written as it is listed here.' : 'Say which message you mean with --message <message id>.'));
    }
    const at = message.indexOf(':'), deviceId = at < 0 ? undefined : message.slice(0, at), id = message.slice(at + 1);
    const copies = this.messages().filter(m => m.packet.body.id === id);
    const entry = (m: Stored | undefined) => {
      const ref = m && !isRetracted(m) ? (m.packet.body.attachments || []).find(ref => ref.id === key || ref.sha256 === key) : undefined;
      return ref && { ref, body: m!.packet.body };
    };
    if (deviceId !== undefined) return entry(copies.find(m => m.packet.body.deviceId === deviceId));
    if (copies.length <= 1) return entry(copies[0]);
    const entries = copies.map(entry);
    if (!entries.some(found => found)) return undefined;
    if (entries.every(found => found) && new Set(entries.map(found => reported(found!.ref))).size === 1) {
      const shown = canonicalMessageKeys(copies).get(id);
      return entries.find(found => messageKey(found!.body.deviceId, found!.body.id) === shown);
    }
    // Every copy is listed, a deleted one too: the one that is left is not thereby the one that was meant.
    const forms = copies.map((m, i) => `${messageKey(m.packet.body.deviceId, m.packet.body.id)}${isRetracted(m) ? ' (deleted)' : entries[i] ? '' : ' (without this attachment)'}`);
    throw ambiguous(`${copies.length} messages in this room have the id ${id}, and they do not all show attachment ${key} alike (the same file, name and type), so the id alone does not say which is meant. `
      + `Say which with --message <device id>:<message id>, the messageKey listen shows on each: ${forms.join(', ')}.`);
  }
  attachment(key: string): AttachmentRef | undefined { return this.attachmentReference(key)?.ref; }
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
      // Kept under this release's key level from the start (identity-keys.ts): no older release ever reads them.
      writeNewIdentity(file, created);
    }
    // Keys an older release kept at the top level are moved under this release's level before anything is signed.
    const raw = readIdentityKeys(file) as Partial<Identity> & { id: string; publicKey: string; privateJwk: JsonWebKey };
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
      upgraded = saveIdentityUpgrade(file, raw, upgraded) as Identity;
    }
    this.identity = upgraded;
    this.key = signKey;
    this.encKey = await importEncPrivateJwk(upgraded.encPrivateJwk, false);
    return this.identity;
  }
  /**
   * Room-scoped `{ enc, encVersion, encSig }` binding signed by this device's ECDSA key, with the device's capability
   * statement for that key (`cap`, see capability()): every request that shows the service this device's key shows both.
   */
  async encBinding(roomId = this.roomId): Promise<{ enc: string; encVersion: number; encSig: string; cap: DeviceCapability }> {
    const id = await this.ensureIdentity();
    const encSig = await signEncBinding(v => this.sign(v), {
      room: roomId,
      deviceId: id.id,
      enc: id.encPublicKey,
      encVersion: id.encVersion,
    });
    return { enc: id.encPublicKey, encVersion: id.encVersion, encSig, cap: await this.capability(roomId) };
  }
  private ownCap?: { key: string; cap: DeviceCapability };
  /**
   * This device's capability statement for the room and its current encryption key (src/browser/relay-crypto.ts,
   * DeviceCapability), signed once per key and kept for this run, so the roster does not change with every pass.
   */
  async capability(roomId = this.roomId): Promise<DeviceCapability> {
    const id = await this.ensureIdentity();
    const key = `${roomId}|${id.encPublicKey}|${id.encVersion}`;
    if (this.ownCap?.key === key) return this.ownCap.cap;
    const cap = await signDeviceCapability(v => this.sign(v), { room: roomId, deviceId: id.id, enc: id.encPublicKey, encVersion: id.encVersion, at: rosterSignedAt(Date.now()) });
    this.ownCap = { key, cap };
    return cap;
  }
  /** Whether the room service relays a capability statement of this device's for its current key at this release's level. */
  async capabilityShown(device: { enc?: string; encVersion?: number; cap?: unknown } | undefined, roomId = this.roomId): Promise<boolean> {
    const id = await this.ensureIdentity();
    if (!device || device.enc !== id.encPublicKey || device.encVersion !== id.encVersion || !device.cap) return false;
    if ((device.cap as DeviceCapability).level < DEVICE_CAPABILITY_LEVEL) return false;
    return verifyDeviceCapability(id.publicKey, { room: roomId, deviceId: id.id, enc: id.encPublicKey, encVersion: id.encVersion }, device.cap);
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
    // Kept before the service answers: only the device that asked to make the room starts its first roster.
    if (action === 'create' && !this.stateless && this.dir) recordRoomCreated(this.dir);
    // `keepalive: false` is Bun's switch for a new connection. Omitting it reuses the pool, which is what we want
    // until a pause or a timeout says the pooled socket may be dead.
    const fresh = Date.now() < this.freshLobbyUntil;
    let response: Response;
    try {
      response = await fetch(`${this.origin}/api/lobby`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Origin: this.origin, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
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
      // The service's own reason, never a code only this device (the runner or its local API) produces.
      const code = serviceErrorCode(result.code, LOCAL_API_CODES) ?? (response.status === 426 ? 'upgrade-required' : undefined);
      const fallback = response.status === 426
        ? 'This Meshrooms bridge is out of date. Upgrade with bun x @wormdb/meshrooms@latest.'
        : `Room service rejected ${action} (${response.status}).`;
      const refused = Object.assign(new Error(result.error || fallback), {
        status: response.status,
        ...(code ? { code } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
      serviceRefusals.add(refused);
      throw refused;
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
  madeDecisionOp(id: string, ops = this.decisionOps(), memberId = this.members().memberId) {
    // Its own member's, found by member and request id: another member's operation carrying the same id is not this
    // device's change. A request id names one change, so it is not matched per decision as the fold matches votes.
    return ops.some(p => p.body.id === id && p.body.memberId === memberId) || this.compactedDecisionIds().has(id);
  }
  decisionCursor(ops = this.decisionOps()) {
    const seq = this.mem ? this.mem.decisionSeq : readJson(this.path('decisions-cursor.json'), { seq: 0 }).seq;
    return Math.max(seq, ops.at(-1)?.seq ?? 0);
  }
  /** The room's decisions as every device folds them; people's votes count, agents' are advice. */
  decisions(ops = this.decisionOps()): Decision[] {
    const { ownerId, members, former } = this.members();
    return foldDecisions(ops.map(p => p.body), { ownerId, members, former, rules: decisionRulesOf(this.settings()) });
  }
  /** Verified reaction operations this device holds (only for messages it also holds). */
  reactionOps(): ReactionPacket[] { return this.mem ? this.mem.reactionOps : readJson(this.path('reactions.json'), []); }
  reactionChips() {
    const messages = this.messages();
    const live = new Set<string>(), retracted = new Set<string>();
    for (const m of messages) (isRetracted(m) ? retracted : live).add(m.packet.body.id);
    for (const id of live) retracted.delete(id);
    const ops = this.reactionOps();
    return foldReactions((retracted.size ? ops.filter(p => !retracted.has(p.body.messageId)) : ops).map(p => p.body));
  }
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
  /**
   * Bounded local history of verified host-signed rosters (oldest -> newest, up to 64 snapshots). `strict`: a file that
   * exists but cannot be read or parsed throws instead of reading as no history, so a restart fails closed.
   */
  rosterHistory(options: { strict?: boolean } = {}): SignedRoster[] {
    const raw = this.mem ? this.mem.rosterHistory : options.strict ? readJsonStrict<unknown>(this.path('roster-history.json'), []) : readJson<unknown[]>(this.path('roster-history.json'), []);
    if (!Array.isArray(raw)) { if (options.strict) throw new Error('Corrupt roster-history.json: expected a JSON array.'); return []; }
    const byVersion = new Map<number, SignedRoster>();
    for (const item of raw) {
      if (isSignedRosterShape(item, this.roomId)) byVersion.set(item.body.version, item);
    }
    return trimRosterHistoryPreservingHandoffs(
      [...byVersion.values()].sort((a, b) => a.body.version - b.body.version),
      MAX_ROSTER_HISTORY,
    );
  }
  /**
   * Records a newly verified SignedRoster snapshot into bounded local history (up to 64 versions).
   * Uses `readJsonStrict` so an unreadable or corrupt `roster-history.json` throws instead of being
   * silently replaced with a single-entry history.
   */
  recordVerifiedRoster(
    roster: SignedRoster,
    anchorHost?: string,
    priorityVersions?: ReadonlySet<number>,
  ): SignedRoster[] {
    if (anchorHost !== undefined) this.recordRosterAnchorHost(anchorHost, roster.body.version, roster.body.hv === 1);
    if (this.mem) {
      const next = appendRosterHistory(this.rosterHistory(), roster, MAX_ROSTER_HISTORY, priorityVersions);
      this.mem.rosterHistory = next;
      return next;
    }
    const filePath = this.path('roster-history.json');
    const raw = readJsonStrict<unknown>(filePath, []);
    if (!Array.isArray(raw)) {
      throw new Error('Corrupt roster-history.json: expected a JSON array.');
    }
    const valid = raw.filter((item): item is SignedRoster => isSignedRosterShape(item, this.roomId));
    const next = appendRosterHistory(valid, roster, MAX_ROSTER_HISTORY, priorityVersions);
    writeJson(filePath, next);
    return next;
  }
  /**
   * Starts the kept history again from one verified roster, over a history that could not be read (a pinned rejoin).
   * Never below the highest version this agent accepted (rosterHighWater): an older roster is not made the history.
   */
  replaceRosterHistory(roster: SignedRoster, anchorHost: string) {
    const floor = this.rosterHighWater() ?? 0;
    if (roster.body.version < floor) throw new Error(`roster version ${roster.body.version} is below version ${floor}, the highest this agent accepted`);
    this.recordRosterAnchorHost(anchorHost, roster.body.version, roster.body.hv === 1);
    if (this.mem) { this.mem.rosterHistory = [roster]; return; }
    writeJson(this.path('roster-history.json'), [roster]);
  }
  /**
   * The host the newest verified roster names (`roster-anchor.json`): a restart resumes the kept roster chain at it, a
   * host transfer's roster verifying only against the roster before it (roster-check.ts, resumeRosterAnchor).
   */
  rosterAnchorHost(): string | undefined {
    const raw = this.mem ? this.mem.rosterAnchorHost : readJson<{ host?: unknown }>(this.path('roster-anchor.json'), {})?.host;
    return typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw) ? raw : undefined;
  }
  /**
   * The highest roster version this agent ever accepted (`highest` in roster-anchor.json, beside the anchor host and apart
   * from the history), so that a history lost or no longer verifying never lowers the floor. Undefined when none was
   * kept; throws when roster-anchor.json is there but cannot be read, or holds a mark in another shape (fail closed).
   */
  rosterHighWater(): number | undefined {
    if (this.mem) return this.mem.rosterHighest;
    const raw = readJsonStrict<{ highest?: unknown } | undefined>(this.path('roster-anchor.json'), undefined);
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object') throw new Error('Corrupt roster-anchor.json: expected an object.');
    if (raw.highest === undefined) return undefined;
    if (typeof raw.highest !== 'number' || !Number.isSafeInteger(raw.highest) || raw.highest < 0) throw new Error('Corrupt roster-anchor.json: its highest roster version is not a version.');
    return raw.highest;
  }
  recordRosterAnchorHost(host: string, version?: number, marked = false) {
    if (!/^[0-9a-f]{64}$/.test(host)) return;
    let prior: number | undefined;
    try { prior = this.rosterHighWater(); } catch { prior = undefined; }
    const highest = Math.max(prior ?? 0, version ?? 0);
    // Once set, the mark stays (rosterMarked).
    const everMarked = marked || this.rosterMarked();
    if (this.mem) { this.mem.rosterAnchorHost = host; if (highest) this.mem.rosterHighest = highest; if (everMarked) this.mem.rosterMarked = true; return; }
    writeJson(this.path('roster-anchor.json'), { host, ...(highest ? { highest } : {}), ...(everMarked ? { marked: true } : {}) });
    if (!this.person) rememberRoomHost(this.agentHome, this.roomId, host, { replace: true });
  }
  /**
   * Whether this agent ever held a marked roster (one with a head) for the room: `marked` in roster-anchor.json, or (an
   * agent upgraded before it was kept) a marked roster in its history. Unreadable, it counts as yes. Once it has, a
   * re-anchor never takes a legacy roster (roster-check.ts reanchorRoster).
   */
  rosterMarked(): boolean {
    if (this.mem) return !!this.mem.rosterMarked || (this.mem.rosterHistory ?? []).some(r => r.body.hv === 1);
    let raw: { marked?: unknown } | undefined;
    try { raw = readJsonStrict<{ marked?: unknown } | undefined>(this.path('roster-anchor.json'), undefined); } catch { return true; }
    if (raw !== undefined && (!raw || typeof raw !== 'object' || raw.marked !== undefined)) return true;
    try { return this.rosterHistory({ strict: true }).some(r => r.body.hv === 1); } catch { return true; }
  }
  /**
   * A room link from the room's host opened for this agent by its operator (REANCHOR_FILE: the link's pin and until when
   * it counts), for a re-anchor: used once, and only before it expires. Undefined when there is none, or it is not one.
   */
  reanchorPin(now = Date.now()): { pin: string; newHost?: true } | undefined {
    const raw = this.mem ? undefined : readJson<{ pin?: unknown; until?: unknown; newHost?: unknown } | undefined>(this.path(REANCHOR_FILE), undefined);
    if (!raw || typeof raw.pin !== 'string' || !HOST_PIN.test(raw.pin) || typeof raw.until !== 'number' || raw.until < now) return undefined;
    return { pin: raw.pin, ...(raw.newHost === true ? { newHost: true as const } : {}) };
  }
  useReanchorPin() { if (!this.mem) rmSync(this.path(REANCHOR_FILE), { force: true }); }
  /**
   * The roster gossip's holds (`roster-hold.json`: a proven newer claim and who made it, a proven fork, a newer roster
   * dated ahead), so a restarted runner starts held as it stopped; runBridge takes them again against its resumed roster.
   */
  rosterHold(): unknown {
    return this.mem ? this.mem.rosterHold : readJson<unknown>(this.path('roster-hold.json'), undefined);
  }
  recordRosterHold(hold: Record<string, unknown> | undefined) {
    if (this.mem) { this.mem.rosterHold = hold; return; }
    if (hold) writeJson(this.path('roster-hold.json'), hold);
    else rmSync(this.path('roster-hold.json'), { force: true });
  }
  /**
   * The rosters this bridge signed as the room's host that the room service has not taken yet
   * (`roster-unpublished.json`): adopted when signed, kept before anything uses them, and delivered in order until the
   * service has them (runBridge). Throws when the file is there but cannot be read, or holds anything but rosters for
   * this room: a bridge that cannot tell which versions it signed signs nothing.
   */
  rosterUnpublished(): SignedRoster[] {
    const raw = this.mem ? this.mem.rosterUnpublished ?? [] : readJsonStrict<unknown>(this.path('roster-unpublished.json'), []);
    if (!Array.isArray(raw) || raw.some(item => !isSignedRosterShape(item, this.roomId))) throw new Error("Corrupt roster-unpublished.json: expected a list of this room's rosters.");
    return raw as SignedRoster[];
  }
  recordRosterUnpublished(queue: SignedRoster[]) {
    if (this.mem) { this.mem.rosterUnpublished = queue.length ? queue : undefined; return; }
    if (queue.length) writeJson(this.path('roster-unpublished.json'), queue);
    else rmSync(this.path('roster-unpublished.json'), { force: true });
  }
  /** Single persisted multi-device CAS roster candidate (`roster-pending-cas.json`), kept without adopting until server confirms. */
  rosterPendingCas(): SignedRoster | undefined {
    const raw = this.mem ? this.mem.rosterPendingCas : readJsonStrict<unknown>(this.path('roster-pending-cas.json'), undefined);
    if (raw === undefined) return undefined;
    if (!isSignedRosterShape(raw, this.roomId)) throw new Error("Corrupt roster-pending-cas.json: expected one of this room's rosters.");
    return raw as SignedRoster;
  }
  recordRosterPendingCas(roster: SignedRoster | undefined) {
    if (this.mem) { this.mem.rosterPendingCas = roster; return; }
    if (roster) writeJson(this.path('roster-pending-cas.json'), roster);
    else rmSync(this.path('roster-pending-cas.json'), { force: true });
  }
  /** Last encryption key (`enc|encVersion`) for which this room advertised `hostFailover: true`, avoiding per-command profile writes on legacy v2 servers. */
  hostFailoverAdvertised(): string | undefined {
    const raw = this.mem ? this.mem.hostFailoverAdvertised : readJson<unknown>(this.path('host-failover-advertised.json'), undefined);
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
  }
  recordHostFailoverAdvertised(capKey: string) {
    if (this.mem) { this.mem.hostFailoverAdvertised = capKey; return; }
    try { writeJson(this.path('host-failover-advertised.json'), capKey); } catch { /* best effort */ }
  }
  /** Last encryption key (`enc|encVersion`) for which this room advertised `roomAdmins: true`, avoiding per-command profile writes on legacy v2 servers. */
  roomAdminsAdvertised(): string | undefined {
    const raw = this.mem ? this.mem.roomAdminsAdvertised : readJson<unknown>(this.path('room-admins-advertised.json'), undefined);
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
  }
  recordRoomAdminsAdvertised(capKey: string) {
    if (this.mem) { this.mem.roomAdminsAdvertised = capKey; return; }
    try { writeJson(this.path('room-admins-advertised.json'), capKey); } catch { /* best effort */ }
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

  /**
   * The room as local-room shapes, so collab.ts rules apply unchanged. A runner can supply
   * its current transcript reader for a synchronous policy check. Only materialize that
   * history if the rule asks for it. Ordinary callers still get an eager snapshot.
   */
  view(readMessages?: () => Stored[], memo = false) {
    const { memberId, members } = this.members();
    const self = this.person ? 'human' as const : 'agent' as const;
    const participants: Participant[] = members.map(m => ({ id: m.id, name: m.name, role: m.id === memberId ? self : m.role ?? 'human',
      state: m.id === memberId ? 'local' : 'remote', detail: 'Browser room member', ...(m.operatorId ? { operatorId: m.operatorId } : {}) }));
    const ops = this.taskOps();
    const settings = this.settings();
    const room = { memberId, participants, floor: settings.floor, ...(settings.agentLoopGuard ? { agentLoopGuard: settings.agentLoopGuard } : {}), agentAssignmentsWake: !!settings.agentAssignmentsWake, historyForNewcomers: !!settings.historyForNewcomers, claims: settings.claims ?? [], tasks: boardTasks(ops), boardRevision: this.boardCursor(ops) };
    if (!readMessages) return { ...room, messages: this.viewMessages(this.messages(), participants) };
    let messages: Message[] | undefined;
    // Not for a stateless agent: its in-memory transcript can change without becoming a new array.
    const load = () => memo && !this.mem ? this.memoViewMessages(readMessages(), participants) : this.viewMessages(readMessages(), participants);
    return { ...room, get messages() { return messages ??= load(); } };
  }
  /**
   * messages.json as parsed, kept while the file stays the same (its size, modification time and file id), for the
   * read-only checks `listen` and the watcher repeat every half second (listenPlan, listenSnapshot, peekWork): a large
   * room's history is otherwise parsed again each time. Read again at least every LISTEN_REREAD_MS all the same. Only
   * for code that never changes what it is given; everything else calls messages(), which reads afresh.
   */
  listenMessages(): Stored[] {
    if (this.mem) return this.mem.messages;
    let mark = '';
    try { const found = statSync(this.path('messages.json')); mark = `${found.mtimeMs}:${found.size}:${found.ino}`; } catch { /* None yet. */ }
    const now = Date.now(), held = this.listenRead;
    if (held && held.mark === mark && now - held.at < LISTEN_REREAD_MS) return held.stored;
    // Marked before reading: a file replaced in between reads as the newer one, and the next check sees its mark and reads it again.
    const stored = this.messages();
    this.listenRead = { mark, at: now, stored };
    return stored;
  }
  private listenRead?: { mark: string; at: number; stored: Stored[] };
  /**
   * viewMessages for the same stored array (listenMessages hands back the one it holds) and the same members: what was
   * built last time. Building it for every message of a large room is most of what a listen check costs.
   */
  private memoViewMessages(stored: Stored[], participants: Participant[]): Message[] {
    const key = JSON.stringify([participants, this.earlierBefore()]), held = this.shownMemo;
    if (held && held.stored === stored && held.key === key) return held.messages;
    const messages = this.viewMessages(stored, participants);
    this.shownMemo = { stored, key, messages };
    return messages;
  }
  private shownMemo?: { stored: Stored[]; key: string; messages: Message[] };
  /**
   * When this agent joined, if the host shared the room's earlier history with it (src/browser/roster-newcomers.ts): what
   * it was handed from before then is there to be read, and wakes it for nothing (Message.beforeJoined, listenSnapshot).
   * Undefined for any other agent, by the newest roster this device verified. Its file is read again only when it changed.
   */
  earlierBefore(): number | undefined {
    let mark = '';
    if (!this.mem) try { const found = statSync(this.path('roster-history.json')); mark = `${found.mtimeMs}:${found.size}:${found.ino}`; } catch { return undefined; }
    if (this.earlierRead && !this.mem && this.earlierRead.mark === mark) return this.earlierRead.at;
    const roster = this.rosterHistory().at(-1), self = this.deviceId();
    const memberId = self ? roster?.body.devices.find(d => d.id === self)?.memberId : undefined;
    const at = memberId !== undefined && seesEarlier(roster, memberId) ? rosterJoinedAt(roster, memberId) : undefined;
    this.earlierRead = { mark, ...(at !== undefined ? { at } : {}) };
    return at;
  }
  private earlierRead?: { mark: string; at?: number };
  private viewMessages(stored: Stored[], participants: Participant[]): Message[] {
    const canonicalKeys = canonicalMessageKeys(stored);
    // An id more than one stored message has: each of them also carries its `<deviceId>:<id>` (messageKey), which names it alone.
    const copies = new Map<string, number>();
    for (const { packet: { body } } of stored) copies.set(body.id, (copies.get(body.id) ?? 0) + 1);
    const joined = this.earlierBefore();
    return stored.map(({ packet: { body }, retracted, replicated }) => {
      const author = participants.find(p => p.id === body.memberId);
      const text = retracted ? 'Message deleted' : shownText(body), mentions = mentionedIds(text, participants);
      // `kind` follows the declared type here; `attachment` re-checks it against the verified bytes.
      const attachments = body.attachments?.map(ref => ({ ...ref, kind: IMAGE_TYPES.includes(ref.type) ? 'image' as const : 'file' as const }));
      // A card is listed as data (its title, frame and file id), never as its HTML; one that fails its rules is absent.
      const card = retracted ? undefined : messageCard(body.card, body.attachments);
      const collidingCopy = canonicalKeys.get(body.id) !== messageKey(body.deviceId, body.id);
      return { id: body.id, authorId: body.memberId, author: author?.name ?? 'Former member', role: author?.role ?? 'human', text,
        time: safeIso(body.at), deviceId: body.deviceId, ...(collidingCopy ? { collidingCopy: true as const } : {}), ...(replicated && joined !== undefined && body.at < joined ? { beforeJoined: true as const } : {}), ...(copies.get(body.id)! > 1 ? { messageKey: messageKey(body.deviceId, body.id) } : {}), ...(retracted ? { deleted: true } : {}), ...(body.replyTo ? { replyTo: body.replyTo } : {}), ...(body.threadId ? { threadId: body.threadId } : {}), ...(body.surface ? { surface: body.surface } : {}), ...(body.topicTag ? { topicTag: body.topicTag } : {}), ...(mentions.length ? { mentions } : {}), ...(attachments ? { attachments } : {}), ...(card ? { card } : {}) };
    });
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

/**
 * What is announced for an agent whose live session was handed work and then ended (its process is gone since
 * `goneAt`; agent-live.ts, markSessionGone): no longer working, but idle since its last check-in. Every peer then shows
 * it as not listening once that check-in is old enough (IDLE_STALE_MS), with no change to what a packet may hold. A
 * watcher that keeps the agent's heartbeat fresh shows it idle from `goneAt`, which is right: it will be woken.
 * The agent's own record stays as its commands wrote it, so a session that turns out to live shows as working again.
 */
export function endedActivity(activity: Activity | undefined, goneAt: number | undefined): Activity | undefined {
  if (!activity || goneAt === undefined || activity.state !== 'working') return activity;
  return { state: 'idle', since: Math.min(activity.heartbeat, goneAt), heartbeat: activity.heartbeat };
}

type Channel = { readonly readyState: string; send(data: string): void };
/**
 * Announces the agent's activity to every open channel when it changes and again every 30 seconds, so a browser can
 * tell a quiet agent from a silent bridge, and once to each channel as it opens. Call `tick` about once a second.
 * `sessionGone` says when the agent's live session was found ended, if it was (see endedActivity).
 */
export function activityAnnouncer(agent: BrowserAgent, channels: () => (Channel | undefined)[], now = () => Date.now(), sessionGone: () => number | undefined = () => undefined) {
  let announced = '', announcedAt = 0;
  const current = () => { const packet = activityPacket(agent.roomId, endedActivity(agent.activity(), sessionGone()), now()); return packet && { packet, text: JSON.stringify(packet) }; };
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

/**
 * Resolves a reply or claim target ID across colliding copies: prefers an open-floor broadcast copy that wakes `memberId`
 * (claims aside), then any open-floor broadcast copy, then the canonical first-seen copy.
 */
function resolveClaimTarget(view: Parameters<typeof wakes>[0], id: string, memberId: string | undefined): Message | undefined {
  const copies = view.messages.filter(m => m.id === id);
  return (memberId
    ? copies.find(m => needsClaim(view, m) && wakes({ ...view, claims: [] }, m, memberId))
    : undefined)
    ?? copies.find(m => needsClaim(view, m))
    ?? resolveMessageById(copies, id);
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
export function outboxProblem(agent: BrowserAgent, memberId: string, item: unknown, readMessages?: () => Stored[]): string | undefined {
  const id = (value: unknown) => typeof value === 'string' && UUID.test(value);
  const it = item as Record<string, any>;
  if (!it || typeof it !== 'object' || !id(it.id)) return 'its id is not a UUID';
  if (it.replyTo !== undefined && !id(it.replyTo)) return 'its reply target is not a UUID';
  // A person's own device: the floor is for agents, and a person's vote counts rather than advises. Claims aside: the
  // runner settles those with the room service before it signs a reply (see settleClaim), since the claims this device
  // last heard may already be out of date.
  const speaks = (replyTo: unknown, text?: string) => agent.person || mayAgentSpeak(agent.view(readMessages), memberId, replyTo as string | undefined, text, true);
  if (it.type === 'decision') {
    if (!isDecisionId(it.decisionId)) return 'its decision id is not valid';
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
      return isSteward(current, memberId, ownerId, members) ? undefined : 'only who opened a decision, its operator, or the host can close it';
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
    const matches = (readMessages ? readMessages() : agent.messages()).filter(m => m.packet.body.id === it.messageId);
    return matches.length && !matches.some(m => m.packet.body.memberId === memberId) ? 'only its author can delete a message' : undefined;
  }
  if (it.type === 'claim') {
    if (agent.person) return 'only agents claim messages';
    if (!id(it.messageId)) return 'its message id is not a UUID';
    if (it.release !== undefined && it.release !== true) return 'it is neither a claim nor a release';
    const view = agent.view(readMessages);
    const target = resolveClaimTarget(view, it.messageId, memberId);
    if (!target || !needsClaim(view, target)) return 'it is not a message that went to every agent';
    return it.release || wakes({ ...view, claims: [] }, target, memberId) ? undefined : 'the message does not wake the agent';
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
 * Whether a room service answer says the room is closed: 410 with the room-closed code, as the browser reads it
 * (src/browser/source.ts). Any other 410 is an ordinary failed answer, retried: it never stops the runner for good.
 */
export const roomClosedAnswer = (error: unknown) => (error as { status?: unknown } | undefined)?.status === 410 && (error as { code?: unknown }).code === ROOM_CLOSED;
/**
 * No proof of life from the runner for this long means it stopped or hangs. One pass can legitimately take a status
 * request that times out (10 s) plus some signalling, so this is well above that.
 */
export const RUNNER_STALE_MS = 30_000;
/** How often a file the runner saves every pass is written though unchanged (runBridge `keep`). */
export const KEPT_REFRESH_MS = 30_000;
/** The same for settings.json, whose `checkedAt` `doctor` reads as live only within 30 s (agent-cli `floorLive`). */
export const SETTINGS_REFRESH_MS = 5_000;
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
/** How often the runner's background ticker updates runner-alive.json and checks session/activity state. */
export const RUNNER_HEARTBEAT_MS = 1_000;
/** After this long without a new proof of life, a proof naming a process that no longer exists is not worth waiting out. */
export const RUNNER_GONE_MS = 5_000;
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
  if (at >= floor && staleAge > LISTEN_TIMING.runnerGoneMs && processGone(proof?.pid)) return 'stopped';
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
  onRetracted?: (ids: string[]) => void, signer?: (deviceId: unknown, at: unknown) => { publicKey: string; memberId: string } | undefined) {
  const readLog = () => readJsonStrict<RetractPacket[]>(join(agent.dir, 'retractions.json'), []);
  const readMessages = () => readJsonStrict<Stored[]>(join(agent.dir, 'messages.json'), []);
  const apply = (log = readLog()) => {
    if (!log.length) return;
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
    const { log, added } = addRetractions(readLog(), incoming, readMessages(), undefined, supersedes);
    if (added.length) writeJson(join(agent.dir, 'retractions.json'), log);
    apply(log);
  };
  return {
    apply, add,
    /** Keep those signed by a device of their author that may still sign (see signerOf), whichever device relayed them. */
    async accept(packets: unknown[]) {
      const log = readLog(), accepted: RetractPacket[] = [], seen = new Set<string>(), room = status();
      const known = new Map(log.map(p => [retractTargetKey(p.body), p]));
      for (const packet of packets as RetractPacket[]) {
        const b = packet?.body;
        if (!validRetractBody(b, agent.roomId) || typeof packet.signature !== 'string') continue;
        const prev = known.get(retractTargetKey(b));
        if (!supersedes(prev, packet)) continue;
        const raw = JSON.stringify(b);
        if (seen.has(raw)) continue;
        // The roster's signer when the runner holds one (roster-signer.ts rosterSigner), never the service's word then.
        const author = signer ? signer(b.deviceId, b.at) : signerOf(room, b.deviceId, b.at);
        if (!author || author.memberId !== b.memberId || !await agent.verify(author.publicKey, b, packet.signature)) continue;
        seen.add(raw);
        accepted.push({ body: b, signature: packet.signature });
      }
      if (accepted.length) add(accepted);
      else if (log.length) apply(log);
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
/** How often the runner asks whether the session that was handed work still runs (one signal 0 to its process). */
export const SESSION_PROBE_MS = 5_000;
/**
 * A werift connection with the room's ICE servers and no others. From 0.29, werift adds Google's public STUN server when
 * a configuration has no STUN server. A browser never does that, and it would tell a third party where this agent runs.
 */
export const newPeerConnection = (config: { iceServers: { urls: string; username?: string; credential?: string }[]; iceTransportPolicy?: 'all' | 'relay' }) => {
  const { RTCPeerConnection } = webRtc();
  return new RTCPeerConnection({ ...config, iceUseDefaultStunServer: false });
};

// Most commands, watchers and rooms with no direct peers never need the WebRTC stack.
// The literal path lets Bun keep it in the standalone bundle without initializing it at startup.
function webRtc(): typeof import('./bridge-webrtc') {
  return require('./bridge-webrtc');
}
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
    /** How long a direct-first (STUN-only) peer attempt waits before escalating to TURN (default DIRECT_FALLBACK_MS). */
    directFallbackMs?: number;
    /** How long a new connection's hellos have to check out (PEER_HELLO_TIMEOUT_MS); tests shorten it. */
    helloTimeoutMs?: number;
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
    /**
     * A turn to open the VFS runtime, for runners that share one process (hosted by the daemon): opening a large room
     * store decrypts every entry, and one thread opening many at once makes each take as long as all of them. Returns
     * the release when this runner may open now; undefined while another opens, and the next pass asks again (the
     * pass's vfs step doesn't wait for it, so a wait for a turn is never taken for a step that never finishes).
     */
    vfsOpenTurn?: () => (() => void) | undefined;
    /**
     * Whether this runner connects in memory to the runners of this process that share its room (browser/local-peer.ts),
     * instead of over WebRTC: the daemon turns it on for the runners it hosts. Off by default: a runner process of its
     * own has no other runner to reach, and tests that run two runners in one process test WebRTC between them.
     */
    localPeers?: boolean;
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
    /**
     * Asked every SESSION_PROBE_MS: when the live session that was handed work was found gone (agent-live.ts,
     * markSessionGone), or undefined. The agent is then announced as idle since its last check-in, not as working.
     */
    sessionGone?: () => number | undefined;
    /** How long the host's device leaves a due decision to its asker's (default HOST_CLOSES_AFTER_MS, decision-closer.ts). */
    hostClosesAfterMs?: number;
    /** How long a continuous "not admitted" answer is tolerated before the runner exits (default DENIED_EXIT_MS). */
    deniedExitMs?: number;
    /** Optional override for Curator role lease renewal interval (defaults to `ROLE_LEASE_TTL_MS * ROLE_LEASE_RENEW_RATIO`). */
    roleLeaseRenewMs?: number;
    /** Optional override for how often unchanged settings.json is refreshed on disk (default SETTINGS_REFRESH_MS). */
    settingsRefreshMs?: number;
    /** Optional override for how often `sessionGone` is probed (default SESSION_PROBE_MS). */
    sessionProbeMs?: number;
    /** Optional override for how long a new peer offer polls each pass (default CONNECTING_POLL_MS). */
    connectingPollMs?: number;
    /** Optional override for the runner's heartbeat ticker interval (default RUNNER_HEARTBEAT_MS). */
    heartbeatMs?: number;
  } = {}) {
  const deadlines: PassDeadlines = { ...PASS_DEADLINES, ...options.deadlines }, pause = options.pause ?? ((ms: number) => Bun.sleep(ms));
  const now = options.now ?? (() => Date.now()), gatherMs = options.gatherMs ?? 1500;
  const settingsRefreshMs = options.settingsRefreshMs ?? SETTINGS_REFRESH_MS;
  const sessionProbeMs = options.sessionProbeMs ?? SESSION_PROBE_MS;
  const connectingPollMs = options.connectingPollMs ?? CONNECTING_POLL_MS;
  const heartbeatMs = options.heartbeatMs ?? RUNNER_HEARTBEAT_MS;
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
  const directFallbackMs = Math.max(0, options.directFallbackMs ?? DIRECT_FALLBACK_MS);
  let iceServers: RTCIceServer[] = []; let iceKey = '[]';
  /** Devices where a direct-first (STUN-only) attempt did not open in time and TURN should be included. */
  const turnNeededDevices = new Set<string>();
  /** True once STUN itself is observed unreachable (701), so subsequent peers include TURN immediately. */
  let stunUnreachable = false;
  /** Last ICE gather outcome per remote device and overall, surfaced in `runner-alive.json` and `status --room`. */
  const lastGatherByDevice = new Map<string, NonNullable<DeviceChannelStatus['lastGather']>>();
  let lastGather: LastGatherSummary | undefined;
  /** Transition-tracked ICE/TURN log state so failures, changes, and recoveries each log clearly without spam. */
  let lastRelayOutcome: 'unknown' | 'ok' | 'none' = 'unknown';
  let lastTurnErrorKey = '';
  let lastGatheringErrorKey = '';
  /**
   * The newest verified roster, only if every device it lists shows a capability at the required level (rosterUsable);
   * `rosterAnchor` is the newest verified roster either way, the chain the next one is checked against. A roster from a
   * host on an older release anchors the chain and the host pin, and this bridge trusts nobody by it.
   */
  let verifiedRoster: SignedRoster | undefined;
  let rosterAnchor: SignedRoster | undefined;
  /** Highest version of a HOST-SIGNED roster this loop verified. Never raised from envelope metadata. */
  let highestRosterVersion = 0;
  /** Entries whose signatures checked out in a roster catch-up, and the version a catch-up last tried to reach. */
  const rosterEntryChecks = new Map<string, string | undefined>();
  let rosterCatchUp: { version: number; at: number } | undefined;
  /**
   * A roster history this bridge kept but cannot use (unreadable, or a chain that no longer verifies): it stays anchored
   * (trusting nobody the service lists) and does not publish a first roster of its own from the service's device list.
   */
  let lostAnchor = false;
  /**
   * The floor cannot be known: the highest version this bridge accepted (rosterHighWater) is unreadable while no kept
   * roster verifies. Every roster is refused, pin or not, so an older roster the same host signed is never taken again;
   * joining again from a new link in a fresh agent folder is the way back.
   */
  let floorLost = false;
  // Relay envelopes already processed (sender + id): persisted so a restart cannot be replayed, with a memory-only record for file chunks and activity.
  const relaySeenFile = join(agent.dir, 'relay-seen.json');
  const relaySeen = RelayReplayGuard.from(readJson<unknown>(relaySeenFile, undefined));
  const relaySeenVolatile = new RelayReplayGuard(8192, 4096);
  const relayInflight = new Set<string>();
  let pinnedHost: string | undefined = options.hostPin ?? agent.hostPin ?? (() => {
    try { return (JSON.parse(readFileSync(join(agent.dir, 'room.json'), 'utf8')) as { hostPin?: string }).hostPin; } catch { return undefined; }
  })();
  /**
   * The devices this bridge trusts (roster-trust.ts): the verified roster's and those certified against it. Once there
   * is a verified roster, or a host pin waiting for one, a device the service lists but this bridge does not trust gets
   * no peer, no relay delivery, no document and no key.
   */
  let trust = new TrustedDevices(undefined, [], !!pinnedHost);
  const deviceKeyChecks = new Map<string, boolean>();
  const delegationVerdicts = new Map<string, string | true>();
  const memberCertLimiter = new MemberCertLimiter({ now });
  const prunedRemovedIds = new Set<string>();
  const trustNotices = new Set<string>();
  /** This bridge hosts the room and ignored a served roster under another key (StatusTrust.ignoredRoster). */
  let ignoredAsHost = false;
  /** Logs a trust problem once (device ids shortened, never keys). */
  const trustNotice = (key: string, message: string) => {
    if (trustNotices.has(key)) return;
    if (trustNotices.size >= 256) trustNotices.clear();
    trustNotices.add(key);
    log(message);
  };
  /** The body hash of each roster this bridge verified, so what it signs names one roster's version and hash together. */
  const rosterHashes = new WeakMap<SignedRoster, string>();
  const rosterHashOf = async (roster: SignedRoster) => {
    let hash = rosterHashes.get(roster);
    if (!hash) { hash = await hashRosterBody(roster.body); rosterHashes.set(roster, hash); }
    return hash;
  };
  /**
   * Roster gossip (src/browser/peers.ts rosterBehind and rosterFork): a device the roster lists holds a newer roster,
   * caught up to from the room service only, or another one under this bridge's version. Either holds the room.
   */
  let rosterBehind: { claim: RosterClaim; from: string; at: number; running?: boolean; failed?: string } | undefined;
  let rosterTransfersCache: TimedRosterTransfer[] = [];
  const peerRosterChainClient = new PeerRosterChainClient(agent.roomId);
  const peerRosterChainLimiter = new PeerRosterChainLimiter(now);
  let rosterFork: { version: number; from: string } | undefined;
  /** A roster that verifies but is dated past this computer's clock (syncRosterAndRelay): held until one is accepted. */
  let rosterAhead: number | undefined;
  /** Keeps the holds above in the room folder as they change (BrowserAgent.rosterHold): a restart starts held as it stopped. */
  const saveHold = () => {
    const behind = rosterBehind;
    const hold = {
      ...(behind ? { behind: { claim: behind.claim, from: behind.from, ...(behind.failed ? { failed: behind.failed } : {}) } } : {}),
      ...(rosterFork ? { fork: rosterFork } : {}), ...(rosterAhead ? { ahead: rosterAhead } : {}),
    };
    try { agent.recordRosterHold(Object.keys(hold).length ? hold : undefined); } catch (error) {
      log(`roster hold write skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** The service's first roster does not list this bridge: it trusts nobody until the host's roster lists it. */
  let rosterUnlisted = false;
  /**
   * The rosters this bridge signed as the room's host that the room service has not taken yet (BrowserAgent
   * rosterUnpublished): adopted when signed, kept before anything uses them, delivered in order until the service has
   * them. `unpublishedTries` counts deliveries the service refused in a row; `unpublishedLost`, a record that cannot be
   * read, after which this bridge signs nothing (it could not tell which versions it signed).
   */
  let unpublished: SignedRoster[] = [];
  let unpublishedTries = 0;
  let unpublishedLost = false;
  let pendingCas: SignedRoster | undefined;
  let pendingCasLost = false;
  let pendingCasStaleAt = 0;
  let failoverWait: { version: number; since: number } | undefined;
  let hostFailoverAskedFor: string | undefined;
  let roomAdminsAskedFor: string | undefined;
  // The newest roster this bridge verified for the room is where verification resumes after a restart: nothing older,
  // and nothing else under the same version, is taken from the room service again.
  {
    // Read strictly: a history that exists but cannot be read is not taken as none (that would leave the bridge unpinned).
    let history: SignedRoster[] = [], unreadable = false;
    try { history = agent.rosterHistory({ strict: true }); } catch (error) {
      unreadable = true;
      log(`saved roster history unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The rosters this bridge signed as host that the service has not taken yet were adopted when signed: they resume
    // with the kept history, whether or not it was written after them.
    try { unpublished = agent.rosterUnpublished(); } catch (error) {
      unpublishedLost = true;
      log(`saved unsent rosters unreadable, so this bridge signs no roster: ${error instanceof Error ? error.message : String(error)}`);
    }
    try { pendingCas = agent.rosterPendingCas(); } catch (error) {
      pendingCasLost = true;
      log(`saved pending CAS roster unreadable, so this bridge signs no multi-device roster: ${error instanceof Error ? error.message : String(error)}`);
    }
    const unkept = unpublished.filter(step => !history.some(r => r.body.version === step.body.version));
    if (unkept.length) history = [...history, ...unkept].sort((a, b) => a.body.version - b.body.version);
    // A host transfer's roster verifies only with the roster before it: the kept chain is walked (roster-check.ts).
    const anchorHost = agent.rosterAnchorHost();
    let mark: number | undefined, markUnreadable = false;
    try { mark = agent.rosterHighWater(); } catch (error) {
      markUnreadable = true;
      log(`saved roster floor unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const resumed = await resumeRosterAnchor({ roomId: agent.roomId, history, anchorHost, linkPin: pinnedHost });
    // Whether or not the chain still verifies, no roster older than the newest kept one, or than the highest one this
    // bridge ever accepted (the mark, kept apart from the history), is taken again.
    highestRosterVersion = Math.max(highestRosterVersion, resumed.highest, mark ?? 0);
    if (resumed.roster && resumed.host) {
      rosterAnchor = resumed.roster;
      verifiedRoster = rosterUsable(resumed.roster) ? resumed.roster : undefined;
      pinnedHost = resumed.host;
      trust = new TrustedDevices(verifiedRoster, [], true);
      if (!verifiedRoster) trustNotice(`roster-nocap:${resumed.roster.body.version}`, `roster ${resumed.roster.body.version} lists devices without a capability statement (a host on an older release): trusting no device until the host updates`);
      // What it resumed at from the unsent record goes into the kept history now.
      for (const step of unkept) {
        if (step.body.version > resumed.roster.body.version) break;
        try { agent.recordVerifiedRoster(step, step.body.version === resumed.roster.body.version ? resumed.host : undefined); } catch (error) {
          log(`roster history write skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (anchorHost || unreadable || history.length) {
      // Fails closed: with the host this bridge last verified (anchorHost) it stays pinned to it and trusts nobody the
      // service lists until a roster from that host verifies; with no history it could read, it trusts nobody either.
      if (history.length) log(`saved roster ignored: ${resumed.reason ?? 'it does not verify'}`);
      if (anchorHost) pinnedHost = anchorHost;
      trust = new TrustedDevices(undefined, [], true);
      lostAnchor = true;
      // With neither the host it last verified nor a link's pin, nothing tells the room's roster from one the service
      // made up: every roster is refused until the room is joined again with a link from its host (a pinned link).
      if (!pinnedHost) log(LOST_ANCHOR_NOTICE);
    }
    // Without the floor, an older roster the same host signed would pass: every roster is refused while no verified
    // roster anchors the chain (one that does is itself the floor).
    if (markUnreadable && !rosterAnchor) { floorLost = true; trust = new TrustedDevices(undefined, [], true); lostAnchor = true; log(FLOOR_LOST_NOTICE); }
    if (rosterAnchor) {
      await rosterHashOf(rosterAnchor);
      rosterTransfersCache = await extractRosterTransfers(rosterAnchor, [...agent.rosterHistory(), ...unpublished]);
      // The holds kept (saveHold), taken again against the roster resumed, before anything is sent: a newer claim from a
      // device it lists whose head its host signed, a fork under its own version, a newer roster dated ahead.
      const kept = agent.rosterHold() as Record<string, any> | undefined, { version, devices } = rosterAnchor.body;
      const listed = (id: unknown) => devices.some(d => d.id === id);
      if (kept && typeof kept === 'object') {
        const behind = kept.behind;
        if (behind && listed(behind.from) && isRosterClaim(behind.claim) && behind.claim.v > version && await proveClaim(agent.roomId, rosterAnchor, behind.claim, new Map())) {
          rosterBehind = { claim: behind.claim, from: behind.from, at: 0, ...(typeof behind.failed === 'string' ? { failed: behind.failed } : {}) };
        }
        if (kept.fork?.version === version && listed(kept.fork.from)) rosterFork = { version, from: kept.fork.from };
        if (Number.isSafeInteger(kept.ahead) && kept.ahead > version) rosterAhead = kept.ahead;
      }
    }
  }
  let relayClient: RelayClient | undefined;
  const relaySent = new Map<string, number>();
  let lastEncPublishAt = 0;
  let lastRosterPublishAt = 0;
  const retiredUfrags = new Map<string, Set<string>>();
  let pollBackoff = 0;
  let serial: Promise<unknown> = Promise.resolve();
  const transaction = <T>(work: () => Promise<T>) => { const next = serial.then(work); serial = next.catch(() => {}); return next; };
  const messagesFile = join(agent.dir, 'messages.json');
  const transcript = runnerHistory(messagesFile, identity.id, () => readJsonStrict<Stored[]>(messagesFile, []), now);
  const readMessages = transcript.read;
  /**
   * What serving needs beyond the room service's word (history-sync.ts, ServeOptions): this device's id, so a verified
   * roster says which member it is, and whether the room has had a roster though none is verified now (a kept roster, a
   * host pin, or a message signed against one), in which case members-only messages go to no other device.
   */
  /** The viewer `from` computes for this device when it serves it (src/browser/state-boundary.ts, receiveViewer). */
  const receiveViewerFrom = (from: string) => receiveViewer(identity.id, from, status, verifiedRoster, serveOptions());
  const serveOptions = (): ServeOptions => {
    if (verifiedRoster) return { selfDeviceId: identity.id, rosterRule: rosterServeRule };
    // Read strictly: a kept history that cannot be read counts as a roster held, never as none.
    let kept = 0;
    try { kept = agent.rosterHistory({ strict: true }).length; } catch { kept = 1; }
    return { selfDeviceId: identity.id, rosterRequired: !!pinnedHost || kept > 0 || rosterSeen(readMessages()) };
  };
  /** What this device signs on a room state operation it authors (src/browser/state-boundary.ts, stateAudience). */
  const opAudience = () => stateAudience(status, verifiedRoster);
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
  const historyBodyScans = new Map<string, BodyHashScan>();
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
  /**
   * Set as the runner ends (retireAll). Work it gave up on can still finish afterwards (a step that never finished keeps
   * running): what such work opens then is closed at once, not kept. A runner process ended there anyway; a runner the
   * daemon hosts shares the daemon's process, and an open room store would hold the folder's VFS lock (it names the
   * daemon's pid, alive) from every runner after it, or a relay client would serve a device that has a runner again.
   */
  let ended = false;
  /** While this runner runs, the runners of this process that share its room connect to it in memory (localPeers). */
  const unregisterLocal = options.localPeers ? registerLocalRunner(agent.roomId, identity.id, session, () => !ended) : () => {};
  /** Stops a person device's VFS_CHANGED_FILE marks (set while its runtime is open). */
  let unwatchVfsChanges: (() => void) | undefined;
  let vfsOpenFailures = 0;
  let vfsNextOpenAttemptAt = 0;
  let vfsOpenError: string | undefined;
  const vfsRelayBudget = options.vfsRelayBudget ?? new VfsRelayBudget({ now });
  const vfsSyncTracker = options.vfsSyncTracker ?? new VfsSyncTracker({ now });
  const vfsKeyTurnPacer = new VfsKeyTurnPacer({ now });
  let vfsKeyTurnPacerEngine: VfsRoomEngine | undefined;
  let vfsKeyTurnTimer: ReturnType<typeof setTimeout> | undefined;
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
  const save = (messages: Stored[]) => {
    writeJson(messagesFile, messages);
    transcript.saved(messages);
  };
  /** Own messages a current device has not confirmed; the window never evicts them. */
  const awaiting = (m: Stored) => awaitingDelivery(m, identity.id, status?.devices && new Set(status.devices.filter(d => trust.admits(d.id)).map(d => d.id)));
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
  /** Append verified operations at the next cursors (replacing any superseded higher-hash copy); a large board is compacted like a browser's, without moving the cursor. */
  const storeOps = (ops: StoredOp[], added: TaskPacket[], under: { boundaryFrom?: number } = {}) => {
    const { admitted } = selectTaskOps(ops, added, under);
    if (!admitted.length) return;
    let seq = readBoardCursor(ops);
    const taken = new Set(admitted.map(p => taskOpKey(p.body)));
    // Each member keeps their oldest MAX_LIVE_TASKS_PER_MEMBER live tasks over everything held, as browsers do (capLiveTasks).
    let next: StoredOp[] = capLiveTasks([...ops.filter(p => !taken.has(taskOpKey(p.body))), ...admitted.map(p => ({ ...p, seq: ++seq }))], under);
    if (next.length > COMPACT_AT) { writeJson(join(agent.dir, 'board.json'), { seq }); next = compactBoard(next); }
    writeJson(join(agent.dir, 'tasks.json'), next);
  };
  /** Keep task operations signed by a current or former device of their author; one per (deviceId, id) chosen by lowest signed-body hash. */
  const acceptOps = async (packets: unknown[], from: string) => {
    const ops = readTaskOps();
    const known = new Map<string, TaskPacket>(ops.map(p => [taskOpKey(p.body), p]));
    const added: TaskPacket[] = [];
    for (const packet of packets as TaskPacket[]) {
      const b = packet?.body;
      if (!validTaskBody(b, agent.roomId) || typeof packet.signature !== 'string') continue;
      const k = taskOpKey(b), prev = known.get(k);
      if (!prev && known.size >= MAX_TASK_OPS) continue;
      if (!supersedes(prev, packet)) continue;
      // The roster's signer (a device it removed signs what it dated before; see roster-signer.ts rosterSigner).
      const author = signerFor(b.deviceId, b.at, false);
      if (!author || author.memberId !== b.memberId || !await agent.verify(author.publicKey, b, packet.signature)) continue;
      const clean = { body: b, signature: packet.signature };
      known.set(k, clean);
      added.push(clean);
    }
    // Revisions stay within MAX_REVISION_JUMP of pre-batch held state; storeOps applies the live-task cap.
    // This device's own member's join time: an agent's own, never its operator's (src/browser/audience.ts, boundaryFrom).
    const under = { boundaryFrom: boundaryFrom(verifiedRoster, selfMemberId()) };
    // Only what a correct peer serves this device (src/browser/state-boundary.ts, receiveTasks).
    const chosen = chooseByKey([], added, p => taskOpKey(p.body)).next;
    const { admitted } = selectTaskOps(ops, receiveTasks(receiveViewerFrom(from), chosen), under);
    if (admitted.length) storeOps(ops, admitted, under);
  };
  const storeDecisionOps = (added: DecisionPacket[]) => {
    const ops = readDecisionOps(); let seq = readDecisionCursor(ops);
    const incoming: StoredDecisionOp[] = added.map(p => ({ ...p, seq: ++seq }));
    const { admitted, next: selected } = selectDecisionOps(ops, incoming);
    if (!admitted.length) return;
    let next: StoredDecisionOp[] = selected;
    if (next.length > COMPACT_DECISIONS_AT) { writeJson(join(agent.dir, 'decisions-cursor.json'), { seq }); next = compactDecisionLog(agent, next, status?.memberId); }
    writeJson(join(agent.dir, 'decisions.json'), next);
  };
  // A log that filled up before compaction existed (or before this agent upgraded) is compacted before anything is refused.
  try { compactStoredDecisions(agent, agent.members().memberId); } catch (error) { log(`decisions: ${error instanceof Error ? error.message : String(error)}`); }
  /** Keep decision and vote operations signed by a (current or former) device of their author; duplicates are ignored. */
  /** Decision operations held back until their decision is visible here (src/browser/state-boundary.ts, receiveDecisions). */
  let decisionsHeldBack: HeldBack<DecisionPacket> = [];
  const acceptDecisionOps = async (packets: unknown[], from: string) => {
    const ops = compactStoredDecisions(agent, status?.memberId);
    const added = await admitDecisionPackets(ops.map(p => p.body), packets, agent.roomId, async (b, signature) => {
      const author = signerFor(b.deviceId, b.at, false);
      return !!author && author.memberId === b.memberId && await agent.verify(author.publicKey, b, signature);
    }, decisionsHeldBack.map(h => h.op.body));
    const senderMember = (verifiedRoster ? verifiedRoster.body.devices.find(d => d.id === from) : status?.devices?.find(d => d.id === from))?.memberId ?? from;
    const received = receiveDecisions(receiveViewerFrom(from), ops, added, decisionsHeldBack, senderMember);
    decisionsHeldBack = received.heldBack;
    if (received.keep.length) storeDecisionOps(received.keep);
  };
  const shareDecisionOp = async (unstamped: DecisionBody | VoteBody) => {
    if (authorHeld()) throw new Error('This device is checking the room’s device list; nothing is signed until it can.');
    const body = { ...unstamped, ...opAudience() };
    // This device's own changes obey the same per-member share as everyone's, or peers would drop them.
    const held = compactStoredDecisions(agent, status?.memberId);
    if (held.length >= MAX_DECISION_OPS) throw new Error('This room has reached its limit of decision changes.');
    if (!admissible(held.map(p => p.body), [body]).length) throw new Error('This agent has reached its share of decision changes in this room.');
    const packet = { body, signature: await agent.sign(body) };
    storeDecisionOps([packet]);
    broadcast(packet);
  };
  const decisionCloser = new DecisionCloser(options.hostClosesAfterMs);
  /**
   * Close this member's own decisions once they are due (wake on consensus follows) and, for the room's host, other
   * people's whose asker's device hasn't closed them (decision-closer.ts).
   */
  const closeDueDecisions = () => transaction(async () => {
    if (!status?.memberId || authorHeld()) return;
    // Whose decisions it closes, and as whom: the member the verified roster gives this device (selfMemberId), as on the browser.
    const self = selfMemberId()!;
    const devices = status.devices ?? [], online = !!relayClient?.isConnected();
    const reachable = devices.filter(d => (hasLiveWebRtc(d.id) && peers.get(d.id)?.channel?.readyState === 'open') || (online && !!d.session)).map(d => d.id);
    const ownerId = agent.members().ownerId; // As the fold reads it, so this device accepts the close it makes.
    for (const d of decisionCloser.take(agent.decisions(), { deviceId: identity.id, memberId: self, ...(ownerId ? { ownerId } : {}), devices, reachable }, Date.now()))
      await shareDecisionOp(reviseDecision({ roomId: agent.roomId, deviceId: identity.id, memberId: self }, d, { close: true }));
  });
  /** Verified reactions whose message has not arrived yet; retried when that message is stored. */
  let pendingReactions: ReactionPacket[] = [];
  const retractedOnlySet = (messages = readMessages()): Set<string> => {
    const live = new Set<string>(), retracted = new Set<string>();
    for (const m of messages) (isRetracted(m) ? retracted : live).add(m.packet.body.id);
    for (const id of live) retracted.delete(id);
    return retracted;
  };
  /** Persist ready reaction ops; refuse past the cap after compaction instead of truncating live keys. */
  const writeReactionList = (list: ReactionPacket[], isRetractedOnly?: (messageId: string) => boolean) => {
    const retractedFn = isRetractedOnly ?? (() => {
      const set = retractedOnlySet();
      return (id: string) => set.has(id);
    })();
    // Each member keeps their newest MAX_REACTION_KEYS_PER_MEMBER live reactions over everything held, as browsers do.
    let next = capReactions(list, undefined, retractedFn);
    if (next.length > COMPACT_REACTIONS_AT) next = compactReactions(next, undefined, retractedFn);
    if (next.length > MAX_REACTION_OPS) return false;
    writeJson(join(agent.dir, 'reactions.json'), next);
    return true;
  };
  const storeReactionOps = (ops: ReactionPacket[], added: ReactionPacket[]) => {
    if (!added.length) return true;
    return writeReactionList([...ops, ...added]);
  };
  const parkPendingReaction = (op: ReactionPacket) => {
    if (!mayHoldPending(pendingReactions, op)) {
      const memberCount = pendingReactions.filter(p => p.body.memberId === op.body.memberId).length;
      const dropIndex = memberCount >= MAX_PENDING_PER_MEMBER
        ? pendingReactions.findIndex(p => p.body.memberId === op.body.memberId)
        : pendingReactions.length >= MAX_PENDING_REACTIONS ? 0 : -1;
      if (dropIndex >= 0) pendingReactions.splice(dropIndex, 1);
    }
    if (mayHoldPending(pendingReactions, op)) pendingReactions.push(op);
  };
  /** Keep verified reactions for held messages (live or retracted stubs, keeping retracted ones hidden); unknown messages stay pending until stored. */
  const addReactionOps = (incoming: ReactionPacket[]) => {
    const messages = readMessages();
    const held = new Set(messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
    const retractedIds = retractedOnlySet(messages);
    const isRetractedOnly = (id: string) => retractedIds.has(id);
    const ops = readReactionOps();
    const merged = mergeReactionOps(ops, pendingReactions, incoming, id => held.has(id), isRetractedOnly);
    if (merged.readyChanged && !writeReactionList(merged.nextReady, isRetractedOnly)) return false;
    pendingReactions = merged.remainingPending;
    for (const op of merged.toPark) parkPendingReaction(op);
    return true;
  };
  const flushPendingReactions = (messageId: string) => {
    const due = pendingReactions.filter(op => op.body.messageId === messageId);
    if (!due.length) return;
    pendingReactions = pendingReactions.filter(op => op.body.messageId !== messageId);
    // A parked reaction names no message author: it lands only as one on a held message may (src/browser/state-boundary.ts, landsOn).
    const self = receiveViewerFrom(''), messages = readMessages();
    const landing = due.filter(op => landsOn(self, messages, messageId, op.body));
    if (!addReactionOps(landing)) pendingReactions.push(...landing);
  };
  /** Keep reaction operations signed by a current or former device of their author; one per (deviceId, id) chosen by lowest signed-body hash. */
  const acceptReactions = async (packets: unknown[]) => {
    const accepted: ReactionPacket[] = [];
    const known = new Map([...readReactionOps(), ...pendingReactions].map(p => [opKey(p.body), p]));
    for (const packet of packets as ReactionPacket[]) {
      const b = packet?.body;
      if (!validReactionBody(b, agent.roomId) || typeof packet.signature !== 'string') continue;
      const k = opKey(b);
      if (!supersedes(known.get(k), packet)) continue;
      const author = signerFor(b.deviceId, b.at, false);
      if (!author || author.memberId !== b.memberId || !await agent.verify(author.publicKey, b, packet.signature)) continue;
      const clean = { body: b, signature: packet.signature };
      known.set(k, clean);
      accepted.push(clean);
    }
    if (accepted.length) addReactionOps(chooseByKey([], accepted, p => opKey(p.body)).next);
  };
  // Members' roles for topic curation come from the anchor, a legacy roster included (it lists them); no device is trusted by it.
  const curationContext = () => curationRoomContextFrom(rosterAnchor, status ?? agent.members());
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
  const acceptTopicCuration = async (packets: unknown, fromRelay: boolean, from: string) => {
    const held = readTopicCurationOps();
    const accepted = await verifyIncomingCurationOps(
      agent.roomId,
      packets,
      held,
      (devId, at) => signerFor(devId, at, fromRelay),
      (pub, body, sig) => agent.verify(pub, body, sig),
    );
    // Only what a correct peer serves this device (src/browser/state-boundary.ts, receiveCuration).
    const kept = receiveCuration(receiveViewerFrom(from), accepted, readMessages());
    if (kept.length) storeTopicCurationOps(kept);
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
    if (next.length !== held.length || next.some((p, i) => p !== held[i] && JSON.stringify(p.body) !== JSON.stringify(held[i]?.body))) {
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
        keepRules(rules);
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
  const referenced = transcript.references;
  const fileWantLimiter = new FileWantLimiter();
  let transfersDirty = true;
  /**
   * The host's own removals take effect at once (removedHere): the local API records one (recordLocalRemoval) in its own
   * process, and every turn of this runner that addresses anyone (relayRecipients, hasLiveWebRtc, the outbox) reads the
   * record's stamp first. A new one takes the devices out of its trust, its relay recipients and what waits in the relay
   * client, and closes any connection to them, before anything else goes out: nothing queued or sent after the removal
   * was recorded reaches them, whether or not a roster naming it is signed yet (refreshTrust then does the same).
   */
  let removalsStamp: string | undefined, removalsCheckedThisTurn = false;
  /**
   * The host's removals record cannot be read (RemovalsUnreadable): until it can, this runner holds as for a stale roster
   * (rosterHeld: it sends nothing and takes nothing new) and signs no roster, since either could reach a device it removed.
   */
  let removalsUnreadable: string | undefined;
  const removalsHere = (roster: SignedRoster | undefined): Exclusions | undefined => {
    try {
      const removed = removedHere(agent, roster, identity.id);
      if (removalsUnreadable !== undefined) { removalsUnreadable = undefined; log(`${LOCAL_REMOVALS_FILE} can be read again: this bridge sends again`); }
      return removed;
    } catch (error) {
      if (!(error instanceof RemovalsUnreadable)) throw error;
      if (removalsUnreadable !== error.message) log(error.message);
      removalsUnreadable = error.message;
      return undefined;
    }
  };
  let closeRemoved: (id: string) => void = () => {};
  const applyRemovalsNow = () => {
    if (!agent.person || removalsCheckedThisTurn) return;
    removalsCheckedThisTurn = true;
    setImmediate(() => { removalsCheckedThisTurn = false; });
    let stamp = '';
    try { const at = statSync(join(agent.dir, LOCAL_REMOVALS_FILE)); stamp = `${at.mtimeMs}:${at.size}`; } catch { /* None recorded. */ }
    if (stamp === removalsStamp) return;
    // On the roster the trust was worked out from (a roster this host/admin just signed may not have reached it yet).
    const roster = trust.roster;
    if (!roster || !isEligibleRosterPublisher(roster.body, identity.id)) return;
    removalsStamp = stamp;
    const removed = removalsHere(roster);
    if (!removed?.ids.size) return;
    const before = trust;
    trust = new TrustedDevices(roster, before.delegated, before.pinned, removed);
    // The devices removed, and every one that drops out with them (certified by one, or for a member removed whole).
    const gone = new Set([...removed.ids, ...before.entries.filter(e => !trust.has(e.id)).map(e => e.id)]);
    relayClient?.withdraw?.(gone);
    for (const id of gone) closeRemoved(id);
  };
  const hasLiveWebRtc = (id: string) => {
    applyRemovalsNow();
    const p = peers.get(id);
    return !!p && isLiveOpenPeer(p.pc.connectionState, p.pc.iceConnectionState, p.channel?.readyState);
  };
  /** The rosters kept before the verified one (roster-signer.ts rosterSigner), read once per verified roster. */
  // Read strictly: kept rosters that cannot be read are `undefined`, never none (a former device they knew would take its
  // key from the room service's record).
  let keptFor: SignedRoster | undefined, keptRosters: SignedRoster[] | undefined = [];
  const rostersKept = () => {
    if (keptFor !== verifiedRoster) {
      keptFor = verifiedRoster;
      try { keptRosters = agent.rosterHistory({ strict: true }); } catch { keptRosters = undefined; }
    }
    return keptRosters;
  };
  const signerFor = (deviceId: unknown, at: unknown, fromRelay: boolean, expectedMemberId?: unknown): { publicKey: string; memberId: string } | undefined => {
    // With a verified roster, over WebRTC as over the relay: the key and member the roster (and the rosters kept before
    // it) give, never the room service's device records, prior members or former devices. While the kept rosters cannot
    // be read, a device the roster removed signs nothing (no former-device record of the service's counts).
    if (verifiedRoster) {
      const kept = rostersKept();
      return rosterSigner({ trust, roster: verifiedRoster, history: kept ?? [], formerDevices: kept ? status?.formerDevices : [], deviceId, at, expectedMemberId });
    }
    // A host pin waiting for its roster (or lost rosters) trusts no signer yet; a room without an anchor has only the service's word.
    if (fromRelay || trust.anchored) return undefined;
    return signerOf(status, deviceId, at, expectedMemberId);
  };
  /** The member this bridge signs as: the one the verified roster gives its device, whatever the room service says. */
  const selfMemberId = (): string | undefined => status?.memberId ? trust.get(identity.id)?.memberId ?? status.memberId : undefined;
  /**
   * Whether the verified roster is too old to use (roster-trust.ts ROSTER_STALE_MS): its host has not renewed it, because
   * the host's device has been offline that long or because the room service withholds the newer one, which could remove
   * a device. A roster this bridge hosts never is: it renews it itself.
   */
  const rosterStale = (): boolean => !!rosterAnchor && rosterAnchor.body.host !== identity.id && now() - rosterAnchor.body.at > ROSTER_STALE_MS;
  /**
   * The room service says it no longer keeps the rosters between the one this bridge holds and the one it serves, which
   * verifies on its own (judgePastHistory): this bridge needs a link from its host (`relink`), or the served roster names
   * another host (`hostChanged`). Either holds the bridge as an unverifiable newer roster does, hard (the served roster
   * may remove a device it would still reach); kept in RELINK_FILE / HOST_CHANGED_FILE across restarts, and ended by any
   * roster this bridge takes (adoptRoster): a chain that verifies from the kept roster, or a re-anchor.
   */
  let pastHistory: 'relink' | 'hostChanged' | undefined = !agent.stateless && agent.dir ? relinkState(agent.dir)?.kind : undefined;
  /**
   * Whether this bridge holds everything for the room (src/browser/peers.ts rosterHeld): stale, behind a roster another
   * device claims, forked, or offered a newer roster dated past this computer's clock (rosterAhead). Held, it sends nothing on any transport, opens no connection, grants no document key and
   * takes nothing new from other devices. The roster's host never is.
   */
  const rosterHeld = (): boolean => (!!rosterAnchor && (
    (rosterAnchor.body.host !== identity.id && rosterStale())
    || !!rosterBehind || !!rosterFork || !!rosterAhead
  )) || removalsUnreadable !== undefined || pastHistory !== undefined;
  /**
   * Whether this bridge authors nothing now (src/browser/peers.ts authorHeld): held, or its kept rosters lost with none
   * verified since. What it would sign could follow a device list the host already replaced: its outbox waits, unsigned.
   * One case is not: the roster's own host held only because its removals cannot be read. Its roster is its own, so it
   * signs as on the roster base, and nothing leaves while it is held. Past the service's history, behind a proven
   * failover/handoff claim, forked, or ahead, it signs nothing.
   */
  const authorHeld = (): boolean => (rosterHeld() && !(
    rosterAnchor?.body.host === identity.id
    && pastHistory === undefined
    && !rosterBehind && !rosterFork && !rosterAhead
  )) || (lostAnchor && !verifiedRoster);
  /**
   * Every channel to another device sends only while the room is not held (rosterHeld), whatever sends on it (messages,
   * tasks, reactions, decisions, retractions, documents, operator packets, activity): held, a send throws, so what is
   * queued waits and the rest is sent again by its own retry or the next sync.
   */
  const gated = (channel: RTCDataChannel): RTCDataChannel => {
    const send = channel.send.bind(channel);
    channel.send = ((data: never) => { if (rosterHeld()) throw new Error('held: the room roster is being checked'); send(data); }) as RTCDataChannel['send'];
    return channel;
  };
  /** The hold that also closes connections: stale, forked, or behind with a catch-up that failed. */
  const rosterHeldHard = (): boolean => rosterHeld() && (
    (rosterAnchor?.body.host !== identity.id && rosterStale())
    || !!rosterFork || !!rosterBehind?.failed || pastHistory !== undefined
  );
  /** The version, body hash, head and recent transfer statements of `roster`, for the relay envelopes this bridge signs. */
  const rosterStamp = (roster: SignedRoster): { rosterVersion: number; rosterHash?: string; rosterHead?: string; rosterTransfers?: RosterTransfer[] } => {
    const hash = rosterHashes.get(roster);
    const transfers = roster === rosterAnchor ? activeRosterTransfers(rosterTransfersCache, now()) : undefined;
    return {
      rosterVersion: roster.body.version,
      ...(hash ? { rosterHash: hash, rosterHead: roster.head, ...(transfers && roster.head ? { rosterTransfers: transfers } : {}) } : {}),
    };
  };
  const rosterClaim = async (): Promise<RosterClaim> => {
    if (!rosterAnchor) return NO_ROSTER_CLAIM;
    const transfers = activeRosterTransfers(rosterTransfersCache, now());
    return { v: rosterAnchor.body.version, h: await rosterHashOf(rosterAnchor), s: rosterAnchor.head ?? '', ...(transfers ? { t: transfers } : {}) };
  };
  /** A hard hold closes every connection at once. */
  const holdChanged = () => { if (rosterHeldHard()) for (const [id, peer] of [...peers]) void retire(id, peer); };
  /**
   * What a roster device's signed claim says about this bridge's roster (src/browser/roster-gossip.ts noteClaim): only a
   * claim whose head the host of this bridge's roster made holds anything. An unproven newer claim sends the bridge to
   * the room service once per claiming device every ROSTER_UNPROVEN_CATCH_UP_MS, holding nothing.
   */
  const noteClaim = async (from: string, claim: unknown) => {
    const roster = rosterAnchor;
    if (!roster || from === identity.id || !roster.body.devices.some(d => d.id === from)) return;
    const hash = rosterHashes.get(roster);
    if (!hash) return;
    const verdict = judgeClaim({ v: roster.body.version, h: hash }, claim);
    // The last claim each listed device made is kept, to be judged again under every roster this bridge adopts
    // (settleClaims): one unproven now may prove under the host a handoff brings.
    if (verdict !== undefined) heardClaims.set(from, claim as RosterClaim);
    if (verdict !== 'behind' && verdict !== 'fork') return;
    const proven = await proveClaim(agent.roomId, roster, claim as RosterClaim, claimProofs);
    if (rosterAnchor !== roster) return;
    if (!proven) {
      if (verdict === 'behind') await unprovenCatchUp(from, claim as RosterClaim);
      return;
    }
    if (verdict === 'behind') {
      const { v } = claim as RosterClaim;
      if (!rosterBehind || rosterBehind.claim.v < v) { rosterBehind = { claim: claim as RosterClaim, from, at: 0 }; saveHold(); }
      void catchUpToClaim();
    } else if (!rosterFork) {
      rosterFork = { version: roster.body.version, from };
      trustNotice(`roster-claim-fork:${roster.body.version}:${from}`, `device ${from.slice(0, 8)} holds another room roster under version ${roster.body.version} than this bridge: two rosters were signed under one version; this bridge sends nothing and takes nothing new until a newer roster verifies`);
      holdChanged();
      saveHold();
    }
  };
  const claimProofs = new Map<string, boolean>();
  const unprovenTries = new Map<string, number>();
  /**
   * The last roster claim heard from each device the verified roster lists (noteClaim), judged again on each adoption
   * (settleClaims). In memory only: devices send their claim again on every hello and relay envelope.
   */
  const heardClaims = new Map<string, RosterClaim>();
  /**
   * Every device this bridge trusted under a roster it held (a certificate's included): a removal the room service reports
   * for one is a change the host signs (buildNextHostRoster), one for an id never trusted here is not.
   */
  const trustedBefore = new Set<string>();
  /** The member and role each of those devices was trusted under: what a removal of one no roster lists names (removedMemberOf). */
  const trustedMembers = new Map<string, { memberId: string; role: 'human' | 'agent' }>();
  /** The one catch-up an unproven newer claim earns: from the room service, adopted only if it verifies. */
  const unprovenCatchUp = async (from: string, claim: RosterClaim) => {
    const last = unprovenTries.get(from), anchor = rosterAnchor;
    if (!anchor || (last !== undefined && now() - last < ROSTER_UNPROVEN_CATCH_UP_MS)) return;
    if (unprovenTries.size >= 256) unprovenTries.clear();
    unprovenTries.set(from, now());
    const caught = await catchUpToRoster({ roomId: agent.roomId, anchor, anchorHost: pinnedHost ?? anchor.body.host, target: claim, entryChecks: rosterEntryChecks,
      fetch: async since => answerFields('roster-chain', { since }, await agent.command('roster-chain', { since })), now: now() }).catch(() => undefined);
    if (!caught?.reached || !caught.host || rosterAnchor !== anchor) return;
    await adoptRoster(anchor, {
      roster: caught.reached,
      host: caught.host,
      ...(caught.before ? { before: caught.before } : {}),
      ...(caught.handoffs ? { handoffs: caught.handoffs } : {}),
    });
    if (status) await refreshTrust(status);
  };
  const waitForPeerRawSend = async (peerId: string): Promise<((text: string) => void) | undefined> => {
    const getSend = () => {
      const peer = peers.get(peerId);
      if (!peer || !peer.bound || peer.channel?.readyState !== 'open') return undefined;
      return peer.rawSend;
    };
    const immediate = getSend();
    if (immediate) return immediate;
    const peer = peers.get(peerId);
    if (!peer || peer.bound || !peer.hello) return undefined;
    return new Promise(resolve => {
      const timer = setTimeout(() => { cleanup(); resolve(getSend()); }, PEER_ROSTER_CHAIN_BIND_WAIT_MS);
      const onBound = () => { cleanup(); resolve(getSend()); };
      const cleanup = () => {
        clearTimeout(timer);
        if (peer.onBound) peer.onBound = peer.onBound.filter(fn => fn !== onBound);
      };
      (peer.onBound ??= []).push(onBound);
    });
  };
  /** Catches up to a claimed roster from the room service first, then from the claiming peer over its peer channel (#423). */
  const catchUpToClaim = async () => {
    const behind = rosterBehind, anchor = rosterAnchor;
    if (!behind || behind.running || !anchor) return;
    if (behind.failed && now() - behind.at < ROSTER_CATCH_UP_RETRY_MS) return;
    behind.running = true;
    let caught: { reached?: SignedRoster; host?: string; before?: SignedRoster; handoffs?: SignedRoster[]; reason?: string };
    try {
      caught = await catchUpToRoster({ roomId: agent.roomId, anchor, anchorHost: pinnedHost ?? anchor.body.host, target: behind.claim, entryChecks: rosterEntryChecks,
        fetch: async since => answerFields('roster-chain', { since }, await agent.command('roster-chain', { since })), now: now() });
      if (!caught.reached && rosterBehind === behind && rosterAnchor === anchor) {
        const sendRaw = await waitForPeerRawSend(behind.from);
        if (sendRaw && rosterBehind === behind && rosterAnchor === anchor) {
          const peerCaught = await catchUpToRoster({
            roomId: agent.roomId, anchor, anchorHost: pinnedHost ?? anchor.body.host, target: behind.claim, entryChecks: rosterEntryChecks,
            maxAnswers: PEER_ROSTER_CHAIN_MAX_ANSWERS, now: now(),
            fetch: since => {
              const peer = peers.get(behind.from);
              if (!peer || !peer.bound || peer.channel?.readyState !== 'open' || !peer.rawSend) {
                return Promise.reject(new Error('peer channel closed'));
              }
              return peerRosterChainClient.request(behind.from, since, peer.rawSend);
            },
          }).catch(() => undefined);
          if (peerCaught?.reached && peerCaught.host) caught = peerCaught;
        }
      }
    } catch (error) {
      caught = { reason: error instanceof Error ? error.message : String(error) };
    } finally {
      behind.running = false;
      behind.at = now();
    }
    if (rosterBehind !== behind || rosterAnchor !== anchor) return;
    if (caught.reached && caught.host) {
      await adoptRoster(anchor, {
        roster: caught.reached,
        host: caught.host,
        ...(caught.before ? { before: caught.before } : {}),
        ...(caught.handoffs ? { handoffs: caught.handoffs } : {}),
      });
      if (status) await refreshTrust(status);
      return;
    }
    behind.failed = caught.reason ?? 'the room service did not send the rosters in between';
    trustNotice(`roster-claim-behind:${anchor.body.version}:${behind.claim.v}:${behind.failed}`, `device ${behind.from.slice(0, 8)} holds room roster version ${behind.claim.v}, newer than this bridge's version ${anchor.body.version}, and ${behind.failed}; until they verify, this bridge sends nothing and takes nothing new`);
    holdChanged();
    saveHold();
  };
  /**
   * What a newly adopted roster settles of the gossip (src/browser/roster-gossip.ts settleClaims), then the last claim
   * heard from each device it lists judged again under it (rejudgeClaims). Whether a hold was set.
   */
  const settleClaims = async (roster: SignedRoster): Promise<boolean> => {
    const behind = rosterBehind;
    if (behind) {
      if (!roster.body.devices.some(d => d.id === behind.from) || roster.body.version > behind.claim.v) rosterBehind = undefined;
      // A claim still ahead holds only if it proves under the host of this roster: one a former host signed past its
      // handoff does not. Cleared only if it is still the hold read: a newer claim proven meanwhile stays.
      else if (roster.body.version < behind.claim.v) {
        if (!await proveClaim(agent.roomId, roster, behind.claim, claimProofs) && rosterBehind === behind) rosterBehind = undefined;
      } else if (roster.body.version === behind.claim.v) {
        rosterBehind = undefined;
        if (await rosterHashOf(roster) !== behind.claim.h && !rosterFork) {
          rosterFork = { version: roster.body.version, from: behind.from };
          trustNotice(`roster-claim-fork:${roster.body.version}:${behind.from}`, `device ${behind.from.slice(0, 8)} holds another room roster under version ${roster.body.version} than this bridge: two rosters were signed under one version; this bridge sends nothing and takes nothing new until a newer roster verifies`);
        }
      }
    }
    const fork = rosterFork;
    if (fork && (roster.body.version > fork.version || !roster.body.devices.some(d => d.id === fork.from))) rosterFork = undefined;
    return rejudgeClaims(roster);
  };
  /**
   * The last claim heard from each device `roster` lists, judged again under it (src/browser/roster-gossip.ts
   * rejudgeClaims): a newer one that proves under its host holds the bridge, one under its version with another hash is
   * a fork. Claims of devices the roster no longer lists are dropped. Whether a hold was set.
   */
  const rejudgeClaims = async (roster: SignedRoster): Promise<boolean> => {
    for (const from of [...heardClaims.keys()]) if (!roster.body.devices.some(d => d.id === from)) heardClaims.delete(from);
    if (!heardClaims.size) return false;
    const own = { v: roster.body.version, h: await rosterHashOf(roster) };
    let held = false;
    for (const [from, claim] of [...heardClaims]) {
      const verdict = judgeClaim(own, claim);
      if (verdict !== 'behind' && verdict !== 'fork') continue;
      if (!await proveClaim(agent.roomId, roster, claim, claimProofs)) continue;
      if (verifiedRoster !== roster) return held;
      if (verdict === 'behind') {
        if (!rosterBehind || rosterBehind.claim.v < claim.v) { rosterBehind = { claim, from, at: 0 }; held = true; }
      } else if (!rosterFork) {
        rosterFork = { version: roster.body.version, from };
        trustNotice(`roster-claim-fork:${roster.body.version}:${from}`, `device ${from.slice(0, 8)} holds another room roster under version ${roster.body.version} than this bridge: two rosters were signed under one version; this bridge sends nothing and takes nothing new until a newer roster verifies`);
        held = true;
      }
    }
    return held;
  };
  /** None while the room is held (rosterHeld): what would go to them waits (the outbox resends messages once it ends). */
  const relayRecipients = (targetIds?: readonly string[]): RosterEntry[] => {
    applyRemovalsNow();
    if (!verifiedRoster || rosterHeld()) return [];
    const filter = targetIds ? new Set(targetIds) : undefined;
    return trust.entries.filter(entry =>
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
  /**
   * Whether this bridge has never held a roster for this room: no anchor, no host pin, none lost, no first roster refused
   * for not listing it (a room created before rosters whose creator holds no mark, a new room before its first roster,
   * or a bridge that came without a host pin, until it verifies the first roster served). Its workspace then works as
   * before rosters, with no boundary; a bridge that has ever been anchored never falls back to this. "Holds a roster" is
   * the one the document host role uses (`rosterAnchor`, a roster from before capabilities included), so the room
   * service's ownerId names the document host only where this is true or the workspace is closed anyway.
   */
  const unanchored = (): boolean => !rosterAnchor && !pinnedHost && !lostAnchor && !floorLost && !rosterUnlisted;
  /**
   * The roster the workspace is judged by: the verified one, or in the upgrade wait the older roster held when it records
   * no member joins (open to the devices it does not remove, as before; the document host role is that roster's too).
   */
  const workspaceRoster = (): SignedRoster | undefined => verifiedRoster ?? (rosterAnchor && !rosterAnchor.body.memberJoins ? rosterAnchor : undefined);
  /**
   * Whether this bridge has the room's workspace (documents, files, folder tree, canvas) by the roster it verified (in
   * the upgrade wait, the older roster it holds, which records no member joins: open, as before), and is not held (src/browser/roster-workspace.ts), or holds no roster ever (unanchored): without it, it sends, serves and
   * takes nothing of it.
   */
  const workspaceSelf = (): boolean => !rosterHeld() && workspaceGate(workspaceRoster(), !unanchored(), identity.id);
  /**
   * Whether `deviceId` has the workspace by this bridge's verified roster: it is sent and served nothing of it otherwise.
   * With no roster ever held here, every device, as before rosters (unanchored).
   */
  const workspacePeer = (deviceId: string): boolean => !rosterHeld()
    // In the upgrade wait, only a device the older roster lists.
    && (!!verifiedRoster || !rosterAnchor || rosterAnchor.body.devices.some(d => d.id === deviceId))
    && workspaceGate(workspaceRoster(), !unanchored(), deviceId, trust.get(deviceId)?.memberId);
  /** Sends a VFS packet over the E2E relay with `VfsRelayBudget` pacing and ZERO `hold`/`wake` flags. */
  const sendVfsViaRelay = (packet: VfsPacket, targetIds?: readonly string[], bypassQueue = false): boolean => {
    if (!relayClient || !verifiedRoster || !workspaceSelf()) return false;
    const recipients = relayRecipients(targetIds).filter(e => workspacePeer(e.id));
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
      ...rosterStamp(verifiedRoster),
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
      && trust.has(peerId)
      && status?.devices?.some(d => d.id === peerId && d.session)
    );
  };
  const sendVfsPacketsToPeer = (peerId: string, packets: readonly VfsPacket[], peer?: Peer): boolean => {
    if (!packets.length || !workspaceSelf() || !workspacePeer(peerId)) return false;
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
    if (relayClient?.isConnected() && trust.has(peerId)) {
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
    if (!packets.length || !workspaceSelf()) return false;
    // Only devices that have the workspace, on every transport.
    targetIds = (targetIds ?? [...new Set([...peers.keys(), ...trust.entries.map(e => e.id)])]).filter(id => workspacePeer(id));
    const filter = new Set(targetIds);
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
        ...rosterStamp(verifiedRoster),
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
    get bufferedAmount() { return relayClient?.currentFileBufferedBytes ?? 0; },
    send(data: string) {
      try { sendViaRelay(JSON.parse(data), 'file', [targetId]); } catch { /* Ignore unparseable data. */ }
    },
  }) as unknown as RTCDataChannel;
  const transfers = new FileTransfers({
    roomId: agent.roomId,
    store: agent.files,
    relayPeer: id => Boolean(relayClient?.isConnected() && verifiedRoster && trust.has(id)),
    referenced: (sha, peer) => {
      if (!peer) return referenced().get(sha);
      // Attachments follow message visibility: serve only when referenced by a message `peer` is authorized to see.
      const options = serveOptions();
      for (const m of readMessages()) {
        if (!mayServeMessage(m, peer, status, selfMemberId(), verifiedRoster, options)) continue;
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
      if (relayClient?.isConnected() && trust.has(id)) return relayFileChannel(id);
      return undefined;
    },
    changed: () => { transfersDirty = true; },
    peers: () => {
      const set = new Set<string>();
      for (const [id, p] of peers) {
        if ((p.fileChannel?.readyState === 'open' || p.channel?.readyState === 'open') && status?.devices?.some(d => d.id === id)) set.add(id);
      }
      if (relayClient?.isConnected() && verifiedRoster) {
        for (const entry of trust.entries) {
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
    pruneTopicCuration();
  }, (deviceId, at) => signerFor(deviceId, at, false));
  // A runner that stopped between saving the log and the messages is finished here.
  if (!agent.stateless && agent.dir) {
    try { retractions.apply(); } catch (error) { log(`retractions: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /** `attachment` asks for a file by writing wants/<sha256>; the bridge fetches only what an agent asked for or sent. */
  let wanted = new Set<string>();
  const fetchWanted = () => {
    if (agent.stateless || !agent.dir) return;
    const requests = readdirSync(join(agent.dir, 'wants'));
    const refs = requests.length ? referenced() : undefined;
    wanted = new Set(requests.filter(sha => refs?.has(sha)));
    transfers.keep(sha => wanted.has(sha));
    if (refs) for (const sha of wanted) transfers.want(refs.get(sha)!);
    if (!transfersDirty) return;
    transfersDirty = false;
    writeJson(join(agent.dir, 'transfers.json'), Object.fromEntries([...wanted].map(sha => [sha, transfers.state(sha)]).filter(([, state]) => state)));
  };
  /** Keep the files of the newest messages up to the room cap, as browsers do; recent files are left for `send` and `attachment`. */
  const prune = () => {
    if (agent.stateless || !agent.dir) return;
    const files = readdirSync(join(agent.dir, 'files'));
    if (files.length) {
      let held: Stored[];
      try { held = readMessages(); } catch (error) { log(`prune: ${error instanceof Error ? error.message : String(error)}`); return; }
      const keep = retainedFiles(held.map(m => m.packet.body.attachments), undefined, undefined, held.map(m => m.packet.body.memberId));
      for (const name of files) {
        const path = join(agent.dir, 'files', name);
        try { if (!keep.has(name) && !wanted.has(name) && Date.now() - statSync(path).mtimeMs > FILE_GRACE_MS) unlinkSync(path); } catch { /* Raced with another prune or a write. */ }
      }
    }
    try { pruneTopicCuration(); } catch (error) { log(`prune topic curation: ${error instanceof Error ? error.message : String(error)}`); }
    try {
      const store = agent.operatorRequestStore(now());
      if (store.prune(now())) agent.saveOperatorRequestStore(store, now());
    } catch (error) { log(`prune operator requests: ${error instanceof Error ? error.message : String(error)}`); }
  };

  // Whether the agent's live session ended is looked at every few seconds, and what was found is announced until the next look.
  let sessionGoneAt: number | undefined, sessionProbedAt = -Infinity;
  const probeSession = (t: number) => {
    if (!options.sessionGone || t - sessionProbedAt < sessionProbeMs) return;
    sessionProbedAt = t;
    try { sessionGoneAt = options.sessionGone(); } catch (error) { log(`session check: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const activity = activityAnnouncer(agent, () => [...peers.values()].map(p => p.channel), undefined, () => sessionGoneAt);
  /** A person device's view of its agents: their latest activity per device with an open channel (see PERSON_STATUS_FILE). */
  const heard = new Map<string, ActivityRecord>();
  let shownStatus = '', shownStatusSemantic = '', lastStatusWriteAt = 0, shownTrust = '';
  /** Rewrites the person's status file immediately on semantic changes and at most every STATUS_HEARTBEAT_WRITE_MS on pure heartbeat ticks. */
  const keepStatus = (next: RoomStatus, own?: RoomStatus['trust']) => {
    if (agent.stateless || !agent.dir) return;
    const open = [...peers].filter(([id, p]) => p.channel?.readyState === 'open' && next.devices?.some(d => d.id === id)).map(([id]) => id);
    // What this device trusts is its own to say, never the room service's (a `trust` the service sent is dropped): why
    // the room is not trusted when the kept rosters were lost, or that the roster is stale and sends are held. The
    // desktop app's page and `meshrooms` show it (RoomStatus.trust), and that this bridge waits for the host to list it.
    const { trust: _service, ...plain } = next;
    const trusted: RoomStatus = lostAnchor && !verifiedRoster
      ? { ...plain, trust: { unconfirmed: (next.devices ?? []).filter(d => d.id !== identity.id).map(d => d.id), waiting: true, lost: true } }
      : rosterHeld() && rosterFork ? { ...plain, trust: { unconfirmed: [], lost: true } }
      : rosterStale() ? { ...plain, trust: { unconfirmed: [], stale: true } }
      : rosterHeld() && rosterBehind?.failed ? { ...plain, trust: { unconfirmed: [], behind: true } }
      // What this runner checked itself for the page (withTrust: pageTrust), only while nothing is held: a held room's
      // page speaks for no member and is told of no host, link or checked request, so nothing is recorded from it.
      : own && !rosterHeld() ? { ...plain, trust: own }
      : trust.anchored && !trust.has(identity.id) ? { ...plain, trust: { unconfirmed: [], waiting: true } } : plain;
    // A member's page shows history for newcomers as the verified roster sets it, whatever the room service reports.
    const history = historyForNewcomers(verifiedRoster);
    // What the person asked for on this page that the host's roster does not carry yet, or that was dropped unsigned.
    // And whether this device, and which members, have the room's documents and canvas (src/browser/roster-workspace.ts)
    // and its earlier history (src/browser/roster-newcomers.ts, history-earlier.ts).
    const newcomers = newcomersView(verifiedRoster), earlier = agent.person ? earlierNow() : undefined, handovers = agent.person ? handoversNow() : [];
    const asked = { ...(agent.person ? askedOf(agent.dir) : {}), ...workspaceView(verifiedRoster, identity.id), ...(newcomers ? { newcomers } : {}), ...(earlier ? { earlier } : {}), ...(handovers.length ? { handovers } : {}) };
    const withAsked: RoomStatus = Object.keys(asked).length ? { ...trusted, trust: { unconfirmed: [], ...trusted.trust, ...asked } } : trusted;
    const shown: RoomStatus = next.memberId ? { ...withAsked, historyForNewcomers: history, settings: { ...DEFAULT_ROOM_SETTINGS, ...next.settings, historyForNewcomers: history, newcomers: newcomerMode(verifiedRoster) } } : withAsked;
    // Away longer than the room service keeps the room's device lists: it waits for a room link from the host (reanchor).
    const relinkNow = !agent.stateless && agent.dir ? relinkState(agent.dir) : undefined;
    const told: RoomStatus = relinkNow?.kind === 'relink' ? { ...shown, trust: { ...(shown.trust ?? { unconfirmed: [] }), relink: true } }
      : relinkNow?.kind === 'hostChanged' ? { ...shown, trust: { ...(shown.trust ?? { unconfirmed: [] }), hostChanged: { anchored: relinkNow.anchored, served: relinkNow.served } } } : shown;
    // Held for any reason (rosterHeld): said too, so a step taken from this record (adding an agent) refuses meanwhile.
    const heldNow: RoomStatus = rosterHeld() ? { ...told, trust: { ...(told.trust ?? { unconfirmed: [] }), held: true } } : told;
    // What the local API decides from, first: it never waits for a heartbeat (RUNNER_TRUST_FILE). Held is in it too.
    const trustText = JSON.stringify(runnerTrustOf(heldNow));
    if (trustText !== shownTrust) {
      try { replaceFile(join(agent.dir, RUNNER_TRUST_FILE), trustText); shownTrust = trustText; } catch { /* Written again next pass. */ }
    }
    // Judged on the roster the past history was judged against (rosterAnchor), the upgrade wait's legacy one included.
    const noted: RoomStatus = ignoredAsHost && rosterAnchor?.body.host === identity.id ? { ...heldNow, trust: { ...(heldNow.trust ?? { unconfirmed: [] }), ignoredRoster: true } } : heldNow;
    const snapshot = personStatusOf(noted, open, Object.fromEntries([...heard].filter(([id]) => open.includes(id))));
    const semantic = personStatusSemanticKey(snapshot);
    const nowMs = Date.now();
    if (semantic === shownStatusSemantic && nowMs - lastStatusWriteAt < STATUS_HEARTBEAT_WRITE_MS) return;
    const text = JSON.stringify(snapshot);
    if (text === shownStatus) { shownStatusSemantic = semantic; return; }
    try {
      replaceFile(join(agent.dir, PERSON_STATUS_FILE), text);
      shownStatus = text;
      shownStatusSemantic = semantic;
      lastStatusWriteAt = nowMs;
    } catch { /* Written again next pass. */ }
  };
  /**
   * `loopAt`: when the loop last came round, which is what says the runner still works. `polledAt`: when the room service
   * last answered. `failingSince`/`failure`: it hasn't since then, and why (see RUNNER_ALIVE).
   */
  const startedAt = Date.now();
  let companionCodeForgotten = false;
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
      const channels: DeviceChannelStatus[] = (status?.devices ?? [])
        .filter(d => d.id !== identity.id)
        .map(d => {
          const peer = peers.get(d.id);
          const state: DeviceChannelStatus['state'] = hasLiveWebRtc(d.id) ? 'open' : peer ? 'connecting' : 'none';
          const gather = lastGatherByDevice.get(d.id);
          return {
            deviceId: d.id,
            memberId: d.memberId,
            online: !!d.session,
            state,
            ...(peer?.pc.iceConnectionState ? { iceConnectionState: peer.pc.iceConnectionState } : {}),
            ...(peer?.inProcess ? { inProcess: true as const } : {}),
            ...(gather ? { lastGather: gather } : {}),
          };
        });
      writeJson(join(agent.dir, RUNNER_ALIVE), { pid: process.pid, at: Date.now(), startedAt, loopAt, ...(loopPausedAt ? { loopPausedAt } : {}), vfsEnabled, ...(vfsEnabled ? { vfs: true } : {}), canvas: vfsEnabled && canvasEnabled, ...(polledAt ? { polledAt } : {}),
        ...(failingSince ? { failingSince, failure, ...(failureStatus !== undefined ? { failureStatus } : {}) } : {}),
        ...(upgradeRequired ? { upgradeRequired: true } : {}), ...(syncedAt ? { syncedAt } : {}),
        ...(removedSince ? { removedSince } : {}),
        ...(channels.length ? { channels } : {}),
        ...(lastGather ? { lastGather } : {}),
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
  let forceStatusPoll = false;
  let onHostPause: ((pausedMs: number) => void) | undefined;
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
      forceStatusPoll = true;
      pollBackoff = 0;
      if (t >= relayDeniedUntil) {
        lastStallRelayReconnectAt = t;
        relayClient?.reconnect();
      }
      log(`host clock jumped ${Math.round(paused / 1000)} s; not counting it as stuck time`);
      onHostPause?.(paused);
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
    probeSession(t);
    activity.tick();
  }, heartbeatMs);

  const flush = () => {
    if (rosterHeld()) return;
    applyRemovalsNow();
    const relayReady = relayClient?.isConnected() && verifiedRoster;
    if (!relayReady && !peers.size) return;
    const messages = transcript.pending();
    const at = Date.now();
    // WebRTC-first: send directly on live open WebRTC DataChannels.
    flushOutbox(messages, identity.id, peers, log, at);
    // Relay fallback: only for verified-roster targets that do NOT have a live WebRTC channel.
    if (relayReady) {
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
    if (rosterHeld()) return; // Held (gated): it reaches them with the next state exchange.
    const text = JSON.stringify(packet);
    for (const [id, peer] of peers) if (hasLiveWebRtc(id) && peer.channel?.readyState === 'open') {
      try { peer.channel.send(text); } catch (error) { log(`send to ${id.slice(0, 8)} failed: ${(error as Error).message}`); }
    }
    sendViaRelay(packet, 'primary');
  };
  /** The operator's human devices (but this one): with an anchor, those the trusted set lists under the operator only. */
  const operatorDeviceIdsFor = (operatorId: string): string[] => {
    if (trust.anchored) return trust.entries.filter(e => e.id !== identity.id && e.memberId === operatorId && e.role === 'human').map(e => e.id);
    const ids = new Set<string>();
    for (const dev of status?.devices ?? []) {
      if (dev.id === identity.id || dev.memberId !== operatorId) continue;
      const member = status?.members?.find(m => m.id === dev.memberId);
      if ((member?.role ?? 'human') === 'human') ids.add(dev.id);
    }
    return [...ids];
  };
  /**
   * The member, key, role and operator of the device `deviceId`: with an anchor, its trusted entry only, over WebRTC as
   * over the relay (a channel proves which device sent a packet, never which member it belongs to); the room service's
   * records only in a room without one, and never for a packet that came over the relay.
   */
  const resolvePeerOperatorRole = (
    deviceId: string,
    fromRelay: boolean,
  ): { id: string; publicKey: string; memberId: string; role: 'human' | 'agent'; operatorId?: string } | undefined => {
    if (trust.anchored) {
      const entry = trust.get(deviceId);
      return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId, role: entry.role, ...(entry.operatorId ? { operatorId: entry.operatorId } : {}) } : undefined;
    }
    if (fromRelay) return undefined;
    const dev = status?.devices?.find(d => d.id === deviceId);
    if (!dev) return undefined;
    const member = status?.members?.find(m => m.id === dev.memberId);
    const role: 'human' | 'agent' = member?.role === 'agent' ? 'agent' : 'human';
    return { id: dev.id, publicKey: dev.publicKey, memberId: dev.memberId, role, ...(member?.operatorId ? { operatorId: member.operatorId } : {}) };
  };
  /** This bridge's own member, role and operator: its trusted entry's with an anchor, never the service's word then. */
  const selfOperatorView = (): { memberId: string; role: 'human' | 'agent'; operatorId?: string } | undefined => {
    if (trust.anchored) {
      const entry = trust.get(identity.id);
      return entry ? { memberId: entry.memberId, role: agent.person ? 'human' : entry.role, ...(entry.operatorId ? { operatorId: entry.operatorId } : {}) } : undefined;
    }
    const memberId = status?.memberId;
    if (!memberId) return undefined;
    const member = status?.members?.find(m => m.id === memberId);
    return { memberId, role: agent.person ? 'human' : member?.role === 'agent' ? 'agent' : 'human', ...(member?.operatorId ? { operatorId: member.operatorId } : {}) };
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
        const selfWakeable = !!trust.get(identity.id)?.wakeable;
        const anyRecipientWakeable = recipients.some(r => r.wakeable === true);
        const hold = selfWakeable || anyRecipientWakeable ? (true as const) : undefined;
        const wake = opts?.wake?.filter(id => recipients.some(r => r.id === id && r.wakeable === true));
        try {
          const id = relayClient.enqueuePacket(packet, {
            ...rosterStamp(verifiedRoster),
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
  /**
   * The board, decisions, reactions, retractions and topic curation `peerId` may be handed, as sync envelopes: only what
   * the newcomer boundary allows (src/browser/state-boundary.ts, stateFor), decided from the verified roster.
   */
  const stateChunksFor = (peerId: string) => stateChunks(agent.roomId, {
    messages: readMessages(),
    tasks: agent.taskOps().map(({ body, signature }) => ({ body, signature })),
    decisions: agent.decisionOps().map(({ body, signature }) => ({ body, signature })),
    reactions: agent.reactionOps(),
    retractions: agent.retractOps(),
    curation: agent.topicCurationOps(),
  }, peerId, status, status?.memberId, verifiedRoster, serveOptions(), topicCurationSyncChunks);
  /** This agent's board, decisions, reactions and retractions it may hand `peerId`, paced onto the peer's channel. */
  const sendState = (peerId: string, peer: Peer) => {
    if (!peer.queue) return;
    const chunks = stateChunksFor(peerId);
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
    if (relayClient?.isConnected() && trust.has(peerId)) {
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
  const resetBodyHashScan = (peerId: string) => {
    historyBodyScans.set(peerId, { offset: historyBodyScans.get(peerId)?.offset ?? 0 });
  };
  const sendHistoryHaveTo = (peerId: string, cursor: HistoryCursor | undefined, peer: Peer | undefined, expectReply: boolean, timeouts = 0): boolean => {
    let scan = historyBodyScans.get(peerId);
    if (!scan) { scan = { offset: 0 }; historyBodyScans.set(peerId, scan); }
    const have = buildHistoryHave(agent.roomId, readMessages(), { ...(cursor ? { cursor } : {}), scan });
    const replyGuaranteed = !!cursor || !!have.moreHashes;
    const wantReply = expectReply || replyGuaranteed;
    const active = peer ?? peers.get(peerId);
    const isWebRtc = !!(active?.queue && hasLiveWebRtc(peerId) && active.channel?.readyState === 'open');
    const sent = sendHistoryPackets(peerId, [have], active);
    if (!sent) {
      if (isWebRtc) scheduleHistoryRetry(peerId, 1_500);
      return false;
    }
    if (!isWebRtc) relayHistorySynced.set(peerId, now());
    if (!wantReply && (historyRounds.get(peerId) ?? 0) > 0) historyInFlight.delete(peerId);
    else historyInFlight.set(peerId, { sentAt: now(), expectReply: wantReply, timeouts });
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
    for (const entry of trust.entries) {
      if (entry.id === identity.id || hasLiveWebRtc(entry.id)) continue;
      if (!status?.devices?.some(d => d.id === entry.id && d.session)) {
        relayHistorySynced.delete(entry.id);
        continue;
      }
      if (historyRetryAt.has(entry.id)) continue;
      const lastSent = relayHistorySynced.get(entry.id);
      if (lastSent !== undefined && at - lastSent < RELAY_HISTORY_RETRY_MS) continue;
      historyRounds.set(entry.id, 0);
      if (!historyCursors.has(entry.id)) resetBodyHashScan(entry.id);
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
    const { entries, more, nextCursor } = selectHistoryEntries(readMessages(), have, peerId, status, selfMemberId(), undefined, verifiedRoster, undefined, serveOptions());
    if (!entries.length) {
      if (have.cursor || have.moreHashes) sendHistoryPackets(peerId, [{ kind: 'history', roomId: agent.roomId, entries: [], done: true }], peer);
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
    const held = new Map(messages.map(m => [messageKey(m.packet.body.deviceId, m.packet.body.id), m]));
    const conflicted = new Set<string>();
    const baseMaxSeq = maxSeqByDevice(messages);
    const batchAnchor = new Map<string, number>();
    const accepted: Stored[] = [];
    let droppedByQuota = false;
    for (const entry of packet.entries) {
      const b = entry?.body;
      if (!b || b.kind !== 'message' || b.roomId !== agent.roomId || typeof b.id !== 'string' || !UUID.test(b.id) || typeof b.deviceId !== 'string') continue;
      const key = messageKey(b.deviceId, b.id), prev = held.get(key);
      if (prev && (isRetracted(prev) || prev.conflict || conflicted.has(key) || JSON.stringify(prev.packet.body) === JSON.stringify(b))) continue;
      if (typeof entry.signature !== 'string') continue;
      if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > MAX_TIME) continue;
      if (b.replyTo !== undefined && (typeof b.replyTo !== 'string' || !UUID.test(b.replyTo))) continue;
      if (b.attachments !== undefined && !validAttachments(b.attachments)) continue;
      if (!validHistoryFields(b)) continue;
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
      const arrived = retractions.arriving({ packet: { body: b, signature: entry.signature }, targets: [], receipts: [], receivedAt: Date.now(), replicated: true });
      if (prev) {
        if (isRetracted(arrived)) continue;
        conflicted.add(key);
      } else {
        held.set(key, arrived);
      }
      if (typeof b.seq === 'number' && !baseMaxSeq.has(b.deviceId) && !batchAnchor.has(b.deviceId)) batchAnchor.set(b.deviceId, b.seq);
      accepted.push(arrived);
    }
    let windowUnchanged = false;
    if (accepted.length) {
      const { messages: merged, added, conflicted: hadConflict } = mergeHistoryMessages(messages, accepted);
      if (added.length || hadConflict) {
        const scan = historyBodyScans.get(fromPeerId);
        if (scan) {
          scan.checked ??= new Set();
          for (const m of added) scan.checked.add(entryDigest(m.packet.body.deviceId, m.packet.body.id));
        }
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
      const rounds = (historyRounds.get(fromPeerId) ?? 0) + 1;
      if (stepBodyHashScan(historyBodyScans.get(fromPeerId)) && rounds <= MAX_HISTORY_ROUNDS) {
        historyRounds.set(fromPeerId, rounds);
        sendHistoryHaveTo(fromPeerId, undefined, peer, false, 0);
      } else {
        historyInFlight.delete(fromPeerId);
        earlierHandedOver(fromPeerId);
      }
    } else if (!droppedByQuota && !historyRoundDropped.has(fromPeerId) && packet.entries.length > 0 && historyInFlight.has(fromPeerId)) {
      historyInFlight.set(fromPeerId, { sentAt: now(), expectReply: true, timeouts: 0 });
    }
  };
  /** The handover of earlier messages this device got whole (src/browser/history-earlier.ts), kept in EARLIER_FETCHED_FILE. */
  let earlierFetched = agent.stateless || !agent.dir ? undefined : readJson<{ at?: number }>(join(agent.dir, EARLIER_FETCHED_FILE), {}).at;
  const earlierHandedOver = (peerId: string) => {
    const at = earlierGiver(verifiedRoster, identity.id, peerId);
    if (at === undefined || at === earlierFetched) return;
    earlierFetched = at;
    if (!agent.stateless && agent.dir) { try { replaceFile(join(agent.dir, EARLIER_FETCHED_FILE), JSON.stringify({ at })); } catch { /* Said again after the next restart. */ } }
  };
  /** Where the messages from before this device's member joined stand, for the person's page. */
  const earlierNow = () => {
    if (!verifiedRoster) return undefined;
    const messages = readMessages();
    return earlierState({
      roster: verifiedRoster, deviceId: identity.id, messages, gapsByDevice: analyzeHistory(messages).gapsByDevice,
      ...(typeof earlierFetched === 'number' ? { fetched: earlierFetched } : {}),
      busy: historyCursors.size > 0 || historyRetryAt.size > 0 || [...historyInFlight.values()].some(p => p.expectReply && p.timeouts < 2),
    });
  };
  /** When the room went to another person (src/browser/roster-hosts.ts), for the person's page: read again with each new roster. */
  let handoversRead: { by: string; list: HostHandover[] } | undefined;
  const handoversNow = (): HostHandover[] => {
    if (!verifiedRoster) return [];
    if (handoversRead?.by !== verifiedRoster.signature) {
      handoversRead = { by: verifiedRoster.signature, list: hostHandovers(agent.rosterHistory(), verifiedRoster, verifiedRoster.body.devices.find(d => d.id === identity.id)?.memberId) };
    }
    return handoversRead.list;
  };
  /**
   * `adopted` adds members the host let in with the room's earlier history, which `before` did not
   * (src/browser/roster-newcomers.ts), as the browser's exchangeEarlier: this device asks everyone it reaches again when
   * its own member is among them, and hands the others' devices what it holds, with a page that has them ask for the
   * messages (nothing in it, more to come). Whichever side takes the roster last starts the exchange.
   */
  const exchangeEarlier = (before: SignedRoster, adopted: SignedRoster) => {
    const given = newlyShared(before, adopted);
    if (!given.size || rosterHeld()) return;
    const others = adopted.body.devices.filter(d => d.id !== identity.id);
    if (given.has(adopted.body.devices.find(d => d.id === identity.id)?.memberId ?? '')) {
      historyCursors.clear();
      for (const d of others) if (peers.has(d.id) || status?.devices?.some(s => s.id === d.id && s.session)) requestSync(d.id);
      return;
    }
    for (const { id, memberId } of others) {
      if (!given.has(memberId)) continue;
      const peer = peers.get(id);
      if (peer?.queue && hasLiveWebRtc(id)) sendState(id, peer);
      else if (relayClient?.isConnected() && trust.has(id)) for (const chunk of stateChunksFor(id)) sendViaRelay(chunk, 'primary', [id]);
      else continue;
      sendHistoryPackets(id, [{ kind: 'history', roomId: agent.roomId, entries: [], more: true }], peer);
    }
  };
  const resyncDue = (peerId: string, peer: Peer) => { if (peer.queue && peer.resync.due(peer.queue)) sendState(peerId, peer); };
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
        const active = trust.get(deviceId);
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
        const removed = verifiedRoster.body.removed.find(r => r.id === deviceId);
        // Kept rosters that cannot be read: no service record counts (rostersKept).
        const kept = rostersKept();
        const record = formerSigner({ roster: verifiedRoster, history: kept ?? [], formerDevices: kept ? status?.formerDevices : [], deviceId });
        const former = record && deviceIdMatchesPublicKey(record.id, record.publicKey) ? record : undefined;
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
        // A device the service lists, lists as former, or the roster keeps waiting, but this bridge does not trust,
        // signs nothing here.
        return undefined;
      }
      if (fromRelay || trust.anchored) return undefined;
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
    const have = await vfsEngine.buildHave({ peerId, cursor });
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
    for (const entry of trust.entries) {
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
      for (const entry of trust.entries) {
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
      return trust.has(peerId);
    }
    if (fromRelay || trust.anchored) return false;
    return !!status?.devices?.some(d => d.id === peerId);
  };
  const sendVfsKeyProbe = async (peerId: string): Promise<boolean> => {
    if (!vfsEngine) return false;
    const have = await vfsEngine.buildHave({ peerId });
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
    const hasMissingEpochs =
      typeof vfsEngine.keyring.missingEpochs === 'function' && vfsEngine.keyring.missingEpochs(1).length > 0;
    const at = now();
    const humans = trust.entries
      .filter(d => d.role === 'human' && d.id !== identity.id && canDeliverVfsToPeer(d.id))
      .sort((a, b) => (a.id === verifiedRoster!.body.host ? -1 : b.id === verifiedRoster!.body.host ? 1 : 0));
    const limit = opts?.maxTargets ?? humans.length;
    let probed = 0;
    for (const human of humans) {
      if (probed >= limit) break;
      const st = vfsKeyProbeBackoff.get(human.id);
      if (st) {
        if (!hasMissingEpochs && activeEpoch >= 1 && st.confirmedAtEpoch !== undefined && st.confirmedAtEpoch >= activeEpoch) continue;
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
      for (const entry of trust.entries) {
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
      const hasMissingEpochs =
        typeof vfsEngine.keyring.missingEpochs === 'function' && vfsEngine.keyring.missingEpochs(1).length > 0;
      if (vfsEngine.keyring.activeEpoch === 0 || vfsEngine.keyring.activeEpoch < highestObserved || hasMissingEpochs) {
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
        && trust.get(peerId)?.role === 'human'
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
    // If an admitted human peer holds epochs whose broadcast wraps do not cover `peerId`
    // (newcomer admitted after bootstrap, upgraded encVersion, explicit historical `missingEpochs`,
    // or human who received keys via grant), mint (or reuse cached) multi-packet delegated key grants on demand.
    const canMintGrants = agent.person || vfsEngine.selfRole === 'human';
    const roster = verifiedRoster;
    if (
      vfsEngine.keyring
      && canMintGrants
      && roster
      && !rosterHeld()
      && (have.latestEpoch < vfsEngine.keyring.activeEpoch || (have.missingEpochs?.length ?? 0) > 0)
    ) {
      const activeEpoch = vfsEngine.keyring.activeEpoch;
      const heldEpochs = typeof vfsEngine.keyring.listEpochs === 'function'
        ? vfsEngine.keyring.listEpochs()
        : [activeEpoch];
      const target = trust.get(peerId);
      const plan = planDelegatedHaveGrant({
        have,
        heldEpochs,
        activeEpoch,
        getEpochHost: ep => typeof vfsEngine!.keyring.getRecord === 'function'
          ? vfsEngine!.keyring.getRecord(ep)?.header.body.hostDeviceId
          : undefined,
        roster,
        selfId: identity.id,
        isCurrentRosterHost: agent.person && roster.body.host === identity.id,
        target,
        targetAuthorized: !!target && workspacePeer(target.id) && workspaceSelf(),
        keyPackets,
      });
      if (target && plan) {
        const targetEncVersion = target.encVersion ?? 1;
        const cacheKey = `${target.id}:${targetEncVersion}:${roster.body.version}:${plan.epochs.join(',')}`;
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
              epochs: plan.epochs,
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
          outbound.push(...(grants.length > 1 ? [...grants].reverse() : grants));
          grantedEpochs = new Set(plan.epochs);
          grantCostUnits = Math.min(16, grants.length * 2 + Math.ceil(plan.epochs.length / 4));
          if (plan.coversActiveTip && vfsEngine.keyring.needsKeyGrant(target.id, targetEncVersion, activeEpoch)) {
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
    } else if (opsPages.length === 0 && !noMissingVfsEpochs()) {
      requestVfsKeyGrant({ maxTargets: 1 });
    }
  };
  const handoffBackfillTracker = new HandoffBackfillTracker();

  const vfsKeyContext = async (
    packet: VfsPacket,
  ): Promise<({ roster: SignedRoster } & VerifiedHostChain & { incomplete?: boolean; readyToContinue?: boolean }) | undefined> => {
    const roster = verifiedRoster;
    if (!roster || !vfsEngine?.keyring) return undefined;
    const readHistory = () => [...(rostersKept() ?? []), ...unpublished];
    const resolved = await handoffBackfillTracker.resolveForKeyPacket({
      roomId: agent.roomId,
      roster,
      readHistory,
      packet,
      keyring: {
        selfDeviceId: vfsEngine.keyring.selfDeviceId ?? identity.id,
        selfEncVersion: vfsEngine.keyring.selfEncVersion ?? 1,
        activeEpoch: vfsEngine.keyring.activeEpoch,
        highestSeenRosterVersion: vfsEngine.keyring.highestSeenRosterVersion ?? 0,
        hostPin: vfsEngine.keyring.hostPin,
        listEpochs: () => typeof vfsEngine!.keyring.listEpochs === 'function' ? vfsEngine!.keyring.listEpochs() : [],
        getRecord: ep => typeof vfsEngine!.keyring.getRecord === 'function' ? vfsEngine!.keyring.getRecord(ep) : undefined,
      },
      entryChecks: rosterEntryChecks,
      now: now(),
      retryMs: ROSTER_CATCH_UP_RETRY_MS,
      fetch: async (since, include) => {
        const payload = include ? { since, include: true } : { since };
        return answerFields('roster-chain', payload, await agent.command('roster-chain', payload));
      },
      persist: async (steps, priorityVersions) => {
        try {
          for (const step of steps) agent.recordVerifiedRoster(step, undefined, priorityVersions);
          keptFor = undefined;
        } catch (error) {
          log(`roster handoff history write skipped: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
      },
    });
    const fresh = verifiedRoster;
    if (!fresh) return undefined;
    if (fresh !== roster) {
      return { roster: fresh, ...verifiedPriorHosts({ roster: fresh, history: readHistory() }) };
    }
    return resolved;
  };

  const noMissingVfsEpochs = (): boolean =>
    !vfsEngine || typeof vfsEngine.keyring.missingEpochs !== 'function' || vfsEngine.keyring.missingEpochs(1).length === 0;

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
      let readyToContinue = false;
      try {
        const ctx = await vfsKeyContext(packet);
        if (!vfsEngine || !ctx) return true;
        readyToContinue = !!ctx.readyToContinue;
        const res = await vfsEngine.acceptKeyEpoch(packet, ctx);
        if (res.installed) {
          if (vfsEngine.keyring.activeEpoch > prevEpoch || noMissingVfsEpochs()) {
            vfsKeyProbeBackoff.clear();
            await syncVfsNow();
          } else {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer);
          }
        } else if (readyToContinue) {
          vfsSyncTracker.resetPeer(id);
          relayVfsPausedRetryAt.delete(id);
          relayVfsPauseCount.delete(id);
          await sendVfsHave(id, peer, undefined, true);
        } else if (packet.header.body.epoch > vfsEngine.keyring.activeEpoch) {
          requestVfsKeyGrant({ resetBackoff: true });
        }
      } catch (err) {
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) {
          if (readyToContinue && vfsEngine) {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer, undefined, true);
          }
          return true;
        }
        throw err;
      }
      return true;
    }
    if (isVfsKeyWrapPacket(packet, agent.roomId)) {
      if (!allowed(memberId, 'vfs-key', id)) return true;
      if (!verifiedRoster) return true;
      const prevEpoch = vfsEngine.keyring.activeEpoch;
      let readyToContinue = false;
      try {
        const ctx = await vfsKeyContext(packet);
        if (!vfsEngine || !ctx) return true;
        readyToContinue = !!ctx.readyToContinue;
        const res = await vfsEngine.acceptKeyWrap(packet, ctx);
        if (res.installed) {
          if (vfsEngine.keyring.activeEpoch > prevEpoch || noMissingVfsEpochs()) {
            vfsKeyProbeBackoff.clear();
            await syncVfsNow();
          } else {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer);
          }
        } else if (readyToContinue) {
          vfsSyncTracker.resetPeer(id);
          relayVfsPausedRetryAt.delete(id);
          relayVfsPauseCount.delete(id);
          await sendVfsHave(id, peer, undefined, true);
        } else if (packet.chunk.body.epoch > vfsEngine.keyring.activeEpoch) {
          requestVfsKeyGrant({ resetBackoff: true });
        }
      } catch (err) {
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) {
          if (readyToContinue && vfsEngine) {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer, undefined, true);
          }
          return true;
        }
        throw err;
      }
      return true;
    }
    if (isVfsKeyGrantPacket(packet, agent.roomId)) {
      if (!allowed(memberId, 'vfs-key', id)) return true;
      if (!verifiedRoster) return true;
      const prevEpoch = vfsEngine.keyring.activeEpoch;
      let readyToContinue = false;
      try {
        const ctx = await vfsKeyContext(packet);
        if (!vfsEngine || !ctx) return true;
        readyToContinue = !!ctx.readyToContinue;
        const installed = await vfsEngine.acceptKeyGrant(packet, ctx);
        if (installed.length > 0) {
          if (vfsEngine.keyring.activeEpoch > prevEpoch || noMissingVfsEpochs()) {
            vfsKeyProbeBackoff.clear();
            await syncVfsNow();
          } else {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer);
          }
        } else if (readyToContinue) {
          vfsSyncTracker.resetPeer(id);
          relayVfsPausedRetryAt.delete(id);
          relayVfsPauseCount.delete(id);
          await sendVfsHave(id, peer, undefined, true);
        }
      } catch (err) {
        if (err instanceof VfsError || err instanceof VfsUnauthorizedError) {
          if (readyToContinue && vfsEngine) {
            vfsSyncTracker.resetPeer(id);
            relayVfsPausedRetryAt.delete(id);
            relayVfsPauseCount.delete(id);
            await sendVfsHave(id, peer, undefined, true);
          }
          return true;
        }
        throw err;
      }
      return true;
    }
    return true;
  };
  /** When this device last asked each peer for room state it was not handed before (catchUpState). */
  const stateCatchUps = new Map<string, number>();
  /**
   * Asks `id`, at most every RESYNC_INTERVAL_MS, for the room state it may now hand this device: a change arrived to a
   * decision this device does not hold from its start (one from before it joined, touched since).
   */
  const catchUpState = (id: string) => {
    const at = now(), last = stateCatchUps.get(id) ?? -Infinity;
    if (at - last < RESYNC_INTERVAL_MS) return;
    if (stateCatchUps.size >= 512) stateCatchUps.clear();
    stateCatchUps.set(id, at);
    requestSync(id);
  };
  const requestSync = (id: string) => {
    const peer = peers.get(id);
    const channel = peer?.channel;
    const request: SyncRequest = { kind: SYNC_REQUEST, roomId: agent.roomId };
    if (channel?.readyState === 'open') {
      try { channel.send(JSON.stringify(request)); } catch { /* Asked again after the next drop, or exchanged on reconnect. */ }
    } else if (relayClient?.isConnected() && trust.has(id)) {
      sendViaRelay(request, 'primary', [id]);
    }
    if (vfsEngine) {
      vfsSyncTracker.resetPeer(id);
      relayVfsPausedRetryAt.delete(id);
      relayVfsPauseCount.delete(id);
      void sendVfsHave(id, peer, undefined, true).catch(() => {});
    }
    if (historyRetryAt.has(id)) return;
    if (!historyCursors.has(id)) {
      stepBodyHashScan(historyBodyScans.get(id));
      historyRounds.set(id, 0);
    }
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
      channelState: (peer.channel ?? peer.helloChannel)?.readyState,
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
        ? trust.has(id)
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
      const authorized = fromRelay ? trust.has(id) : peers.get(id) === peer;
      if (agent.person && authorized && validActivityPacket(packet, agent.roomId)) heard.set(id, receiveActivity(packet));
      if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
      return;
    }
    // Cheap and never queued: answered from the loop, at most once per interval (WebRTC or verified-roster relay).
    if (isSyncRequest(packet, agent.roomId)) {
      if (!fromRelay && peer && peers.get(id) === peer && status?.devices?.some(d => d.id === id)) { peer.resync.request(); resyncDue(id, peer); }
      else if (fromRelay && trust.has(id)) {
        let limiter = relayResync.get(id);
        if (!limiter) { limiter = new Resync(); relayResync.set(id, limiter); if (relayResync.size > 512) relayResync.delete(relayResync.keys().next().value!); }
        limiter.request();
        if (limiter.due({ pending: 0 } as SendQueue)) {
          limiter.sent();
          for (const chunk of stateChunksFor(id)) sendViaRelay(chunk, 'primary', [id]);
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
    // The workspace only between devices that both have it by the verified roster (src/browser/roster-workspace.ts):
    // before that roster is verified, or while held, a frame waits; a device without it takes and serves nothing of it.
    if (isCanvasPacketKind(packetKind) || isVfsPacketKind(packetKind)) {
      if ((rosterAnchor && !verifiedRoster) || rosterHeld()) return;
      if (!workspaceSelf() || !workspacePeer(id)) {
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
    }
    // Canvas wire packets bypass `gate` (chat backlog) so canvas traffic never stalls chat (`01` §6.2).
    if (canvasEnabled && isCanvasPacketKind(packetKind)) {
      if (!status?.memberId) {
        if (relayMeta?.cursor !== undefined) relayClient?.ackCursor(relayMeta.cursor);
        return;
      }
      const devEntry = fromRelay
        ? (() => {
            const entry = trust.get(id);
            return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId } : undefined;
          })()
        : (peer && peers.get(id) === peer ? packetSender(trust, status.devices, id) : undefined);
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
        // Round 10 (E6): the page leaves out what this device would refuse itself, judged as it judges what it takes.
        return cvEngine.handleHave(packet, vfsSignerLookup(fromRelay)).then(opsPage => {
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
        ? trust.has(id)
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
            const entry = trust.get(id);
            return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId } : undefined;
          })()
        : packetSender(trust, status?.devices, id);
      if (!device) return false;
      if (isVfsPacketKind(packetKind)) return acceptVfsPacket(id, device.memberId, packet, fromRelay, peer);
      if (isOperatorRequestPacketKind(packetKind)) {
        const self = selfOperatorView();
        if (!self) return true;
        const { memberId: myMemberId, role: selfRole, operatorId: selfOperatorId } = self;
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
      if (sync?.kind === 'board') { if (sync.roomId === agent.roomId && Array.isArray(sync.ops) && sync.ops.length <= 500) await acceptOps(sync.ops, id); return true; }
      if ((packet?.body as { kind?: string })?.kind === 'task') {
        const b = packet.body as { deviceId?: string; id?: string };
        if (b?.deviceId !== id) return false;
        const held = typeof b.id === 'string' ? readTaskOps().find(p => taskOpKey(p.body) === `${b.deviceId}:${b.id}`) : undefined;
        if (supersedes(held, packet) && allowed(device.memberId, 'task', id)) await acceptOps([packet], id);
        return true;
      }
      const decisions = packet as unknown as DecisionSync;
      if (decisions?.kind === 'decisions') { if (decisions.roomId === agent.roomId && Array.isArray(decisions.ops) && decisions.ops.length <= 500) await acceptDecisionOps(decisions.ops, id); return true; }
      if (['decision', 'vote'].includes((packet?.body as { kind?: string })?.kind ?? '')) {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        if (!fresh([...readDecisionOps(), ...decisionsHeldBack.map(h => h.op)], packet) || allowed(device.memberId, 'decision', id)) {
          await acceptDecisionOps([packet], id);
          // A change to a decision this device was not handed yet (one from before it joined, touched now): its author
          // holds the whole decision, and serves it now that it is visible here (src/browser/state-boundary.ts).
          if (lacksStart(readDecisionOps(), packet.body as unknown as { createdBy: string; decisionId: string })) catchUpState(id);
        }
        return true;
      }
      const reactions = packet as unknown as { kind?: string; roomId?: string; ops?: unknown };
      if (reactions?.kind === 'reactions') { if (reactions.roomId === agent.roomId && Array.isArray(reactions.ops) && reactions.ops.length <= 500) await acceptReactions(reactions.ops); return true; }
      if ((packet?.body as { kind?: string })?.kind === 'reaction') {
        const b = packet.body as { deviceId?: string; id?: string };
        if (b?.deviceId !== id) return false;
        const held = typeof b.id === 'string' ? [...readReactionOps(), ...pendingReactions].find(p => opKey(p.body) === `${b.deviceId}:${b.id}`) : undefined;
        if (supersedes(held, packet) && allowed(device.memberId, 'reaction', id)) await acceptReactions([packet]);
        return true;
      }
      const retracted = packet as unknown as RetractionSync;
      if (retracted?.kind === 'retractions') { if (retracted.roomId === agent.roomId && Array.isArray(retracted.ops) && retracted.ops.length <= 500) await retractions.accept(retracted.ops); return true; }
      if ((packet?.body as { kind?: string })?.kind === 'retract') {
        const b = packet.body as { deviceId?: string; memberId?: string; target?: string; targetDeviceId?: string };
        if (b?.deviceId !== id) return false;
        const held = typeof b.memberId === 'string' && typeof b.target === 'string' && (b.targetDeviceId === undefined || typeof b.targetDeviceId === 'string')
          ? readRetractOps().find(p => retractTargetKey(p.body) === retractTargetKey(b as RetractBody))
          : undefined;
        if (supersedes(held, packet) && allowed(device.memberId, 'retract', id)) await retractions.accept([packet]);
        return true;
      }
      const curation = packet as unknown as TopicCurationSync;
      if (curation?.kind === 'topic-curation') { if (curation.roomId === agent.roomId && Array.isArray(curation.ops) && curation.ops.length <= 500) await acceptTopicCuration(curation.ops, fromRelay, id); return true; }
      const bodyKind = (packet?.body as { kind?: string })?.kind;
      if (bodyKind === 'topic-assign' || bodyKind === 'topic-merge' || bodyKind === 'topic-undo') {
        if ((packet?.body as { deviceId?: string })?.deviceId !== id) return false;
        const heldCuration = readTopicCurationOps();
        const opBody = packet.body as TopicCurationOpBody;
        const existing = heldCuration.find(p => p.body.memberId === opBody.memberId && p.body.id === opBody.id);
        if (supersedes(existing, packet) && allowed(device.memberId, 'curation', id)) await acceptTopicCuration([packet], fromRelay, id);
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
        if (!validHistoryFields(b)) return false;
        if (!validMessageWork(b)) return false;
        const messages = readMessages(); const existing = messages.find(m => m.packet.body.deviceId === b.deviceId && m.packet.body.id === b.id);
        // A stub no longer matches the original its sender may still be retrying, and it only needs confirming.
        if (existing && !isRetracted(existing) && JSON.stringify(existing.packet.body) !== JSON.stringify(b)) {
          if (!existing.conflict) save(messages.map(m => m === existing ? { ...m, conflict: { body: b, signature: packet.signature } } : m));
          return false;
        }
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
    const sender = trust.get(envelope.from);
    // From a device that isn't in the roster: it can never be read, so its inbox copy is acknowledged. Not while held (as the
    // browser): the roster this bridge has not caught up to yet may list it, and its message must not be lost.
    if (!sender) { if (envCursor !== undefined && !rosterHeld()) relayClient?.ackCursor(envCursor); return; }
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
    // The roster the sender holds, under its signature (roster gossip); held, the envelope stays in the inbox, unacknowledged.
    if (typeof envelope.rh === 'string') {
      await noteClaim(envelope.from, { v: envelope.roster, h: envelope.rh, s: envelope.rs ?? '', ...(envelope.rt ? { t: envelope.rt } : {}) });
    }
    if (rosterHeld()) return;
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
  /**
   * Until the connection's hellos check out (src/browser/peer-hello.ts), the primary channel carries only the hello and
   * what arrives on the files channel waits for it; nothing reaches handlePacket.
   */
  const attachMessageHandler = (peer: Peer, id: string, channel: RTCDataChannel, primary: boolean) => {
    channel.onMessage?.subscribe(raw => {
      const text = raw.toString();
      if (!peer.bound && primary) { peer.hello?.receive(text); return; }
      const deliver = () => {
        // While held behind a peer's proven claim, ONLY `roster-chain-steps` from that peer crosses the hold gate (#423).
        if (rosterBehind?.from === id && text.length <= PEER_ROSTER_CHAIN_MAX_PACKET_CHARS && text.includes('"roster-chain-steps"')) {
          let maybeSteps: { kind?: unknown } | undefined;
          try { maybeSteps = JSON.parse(text); } catch { return; }
          if (maybeSteps?.kind === 'roster-chain-steps') {
            peerRosterChainClient.receive(id, maybeSteps);
            return;
          }
        }
        if (text.length > MAX_DATA_PACKET_CHARS || rosterHeld()) return;
        let packet: Packet; try { packet = JSON.parse(text); } catch { return; }
        if ((packet as { kind?: unknown })?.kind === 'roster-chain-want') {
          if (text.length <= PEER_ROSTER_CHAIN_MAX_WANT_CHARS && verifiedRoster && trust.has(id)
            && isRosterChainWant(packet, agent.roomId) && peerRosterChainLimiter.take(id)) {
            void buildPeerRosterChain([...agent.rosterHistory(), ...unpublished], agent.roomId, packet.since).then(({ steps, complete }) => {
              if (rosterHeld() || channel.readyState !== 'open') return;
              try {
                channel.send(JSON.stringify({ kind: 'roster-chain-steps', roomId: agent.roomId, id: packet.id, since: packet.since, steps, complete }));
              } catch { /* Channel closed or held meanwhile. */ }
            }).catch(() => {});
          }
          return;
        }
        handlePacket(id, packet, false, peer, channel);
      };
      if (peer.bound) deliver();
      else peer.hello?.hold(() => { if (peers.get(id) === peer) deliver(); });
    });
  };
  /** Sends canvas packets ONLY to Canvas-capable peers (except `canvas-live-hello`), never setting `hold` or `wake`. */
  const sendCanvasPackets = (packets: readonly CanvasWirePacket[], targetIds?: readonly string[]): boolean => {
    if (!canvasEnabled || packets.length === 0 || !workspaceSelf()) return false;
    assertCanvasRelaySafeOptions(VFS_RELAY_SEND_OPTS);
    let sentAny = false;
    // Only devices that have the workspace (src/browser/roster-workspace.ts).
    const targets = new Set((targetIds ?? [...peers.keys(), ...trust.entries.map(e => e.id)]).filter(id => workspacePeer(id)));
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
        const relayTargetIds = trust.entries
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
                ...rosterStamp(verifiedRoster),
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
          ...rosterStamp(verifiedRoster),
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
      for (const entry of trust.entries) {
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
  /** The primary channel carries the connection's hello first; it becomes `peer.channel` only once that binds. */
  const connectChannel = (peer: Peer, id: string, channel: RTCDataChannel) => {
    const hello = peer.hello;
    if (!hello || peer.bindPrimary) { try { channel.close?.(); } catch { /* Already closed. */ } return; }
    peer.bindPrimary = () => channelVerified(peer, id, channel);
    peer.helloChannel = channel;
    const start = () => { if (peers.get(id) === peer) hello.start(text => channel.send(text)); };
    channel.stateChanged?.subscribe(state => {
      if (state === 'open') start();
      else if (state === 'closed' && !peer.bound) hello.close();
    });
    if (channel.readyState === 'open') start();
    attachMessageHandler(peer, id, channel, true);
  };
  /** The primary channel once both devices' hellos checked out: from here on it carries everything. */
  const channelVerified = (peer: Peer, id: string, channel: RTCDataChannel) => {
    peer.rawSend = channel.send.bind(channel);
    peer.channel = gated(channel);
    // Full state goes out once per channel, whichever of the open event or an already-open channel comes first.
    let stateSent = false;
    const opened = () => {
      if (stateSent || peers.get(id) !== peer) return;
      stateSent = true;
      historyRounds.set(id, 0);
      historyCursors.delete(id);
      resetBodyHashScan(id);
      historyRoundDropped.delete(id);
      historyRetryAt.delete(id);
      historyInFlight.delete(id);
      healthOf(peer);
      syncedAt ??= Date.now();
      log(`channel open to ${id.slice(0, 8)}${peer.inProcess ? ' (in this process)' : ''}`);
      sendState(id, peer);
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
          if (relayClient?.isConnected() && trust.has(id)) transfers.resetChannel(id);
          else transfers.closed(id);
          heard.delete(id); historyInFlight.delete(id); historyRetryAt.delete(id);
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
  };
  /**
   * Dedicated `'files'` channel isolating bulk chunks from chat/sync; also accepts non-file traffic from older answerers.
   * It shares the primary channel's DTLS association, so the primary's hello covers it: it becomes `peer.fileChannel`
   * once that binds, and what arrives on it before then waits for the hello.
   */
  const connectFileChannel = (peer: Peer, id: string, channel: RTCDataChannel) => {
    if (peer.bindFiles) { try { channel.close?.(); } catch { /* Already closed. */ } return; }
    try { channel.bufferedAmountLowThreshold = LOW_WATER; } catch { /* Read-only in some mocks. */ }
    let didOpen = false;
    const opened = () => {
      if (didOpen || peers.get(id) !== peer || !peer.bound || channel.readyState !== 'open') return;
      didOpen = true;
      peer.fileChannel = gated(channel);
      transfers.opened(id);
    };
    peer.bindFiles = opened;
    channel.stateChanged?.subscribe(state => {
      if (state === 'closed') {
        if (peers.get(id) === peer && peer.fileChannel === channel) {
          peer.fileChannel = undefined;
          if (peer.channel?.readyState === 'open') {
            transfers.resetChannel(id);
            transfers.opened(id);
          } else if (relayClient?.isConnected() && trust.has(id)) {
            transfers.resetChannel(id);
          } else {
            transfers.closed(id);
          }
        }
        return;
      }
      if (state === 'open') opened();
    });
    if (channel.readyState === 'open') opened();
    attachMessageHandler(peer, id, channel, false);
  };
  const hasTurnServers = (servers: RTCIceServer[]) => expandIceServers(servers).some(s => isTurnUrl(s.urls));
  const hasStunServers = (servers: RTCIceServer[]) => expandIceServers(servers).some(s => isStunUrl(s.urls));
  const needsTurnFor = (deviceId: string, remoteSdp?: string) => {
    if (relayOnly() || stunUnreachable || turnNeededDevices.has(deviceId)) return true;
    if (!hasStunServers(iceServers)) return true;
    if (remoteSdp && /\btyp relay\b/.test(remoteSdp) && !/\btyp (?:host|srflx)\b/.test(remoteSdp)) return true;
    return false;
  };
  const makePeer = (device: BrowserDevice & { session?: string }, remoteSdp?: string) => {
    // werift takes one URL per entry: expand each server so TURN udp/tcp/tls all stay available.
    // When both STUN and TURN are configured (and we aren't relay-only), try direct-first without allocating a TURN
    // slot until direct fails or exceeds directFallbackMs — saving room TURN quota when UDP works.
    const expanded = expandIceServers(iceServers);
    const useTurn = needsTurnFor(device.id, remoteSdp);
    const peerServers = useTurn ? expanded : expanded.filter(s => !isTurnUrl(s.urls));
    // A device whose runner runs in this process (or a local offer from one): connected in memory, not over WebRTC.
    const local = options.localPeers ? localPeerConnectionFor({ room: agent.roomId, device: device.id, session: device.session, remoteSdp }) : undefined;
    const pc = local ? local as unknown as RTCPeerConnection : makePc({ iceServers: peerServers, ...policy() });
    const peer: Peer = {
      pc, session: device.session!, started: now(), iceKey,
      ...(local ? { inProcess: true as const } : {}),
      directOnly: !local && !useTurn && hasTurnServers(iceServers),
      gatherErrors: [],
      sent: new Map(), resync: new Resync(),
    };
    const recordGatherError = (entry: IceGatherError) => {
      if (peer.gatherErrors.length < 16) peer.gatherErrors.push(entry);
      const existing = lastGatherByDevice.get(device.id);
      if (existing) {
        const updated = { ...existing, errors: peer.gatherErrors.slice(0, 8) };
        lastGatherByDevice.set(device.id, updated);
        if (lastGather?.deviceId === device.id) lastGather = { deviceId: device.id, ...updated };
      }
    };
    (pc as unknown as { onIceCandidateError?: { subscribe?: (cb: (ev: { url?: string; errorCode?: number; errorText?: string }) => void) => void } })
      .onIceCandidateError?.subscribe?.(ev => {
        if (peers.get(device.id) !== peer) return;
        const url = sanitizeIceUrl(ev?.url);
        const errorCode = typeof ev?.errorCode === 'number' ? ev.errorCode : undefined;
        const errorText = String(ev?.errorText ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 127);
        recordGatherError({ ...(url ? { url } : {}), ...(errorCode !== undefined ? { errorCode } : {}), errorText });
        if (url && isStunUrl(url) && errorCode === 701) stunUnreachable = true;
        const errKey = `${url ?? ''}:${errorCode ?? ''}`;
        if (errKey !== lastTurnErrorKey) {
          lastTurnErrorKey = errKey;
          log(`ICE candidate error for ${device.id.slice(0, 8)}${url ? ` on ${url}` : ''}: ${errorCode !== undefined ? `${errorCode} ` : ''}${errorText || 'unknown error'}`);
        }
      });
    (pc as unknown as { onIceGatheringError?: { subscribe?: (cb: (ev: { reason?: string; errorText?: string }) => void) => void } })
      .onIceGatheringError?.subscribe?.(ev => {
        if (peers.get(device.id) !== peer) return;
        const reason = typeof ev?.reason === 'string' ? ev.reason : undefined;
        const errorText = String(ev?.errorText ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 127);
        recordGatherError({ ...(reason ? { reason } : {}), errorText });
        const errKey = `${reason ?? ''}:${errorText}`;
        if (errKey !== lastGatheringErrorKey) {
          lastGatheringErrorKey = errKey;
          log(`ICE gathering error for ${device.id.slice(0, 8)}: ${reason ? `${reason}${errorText ? ` (${errorText})` : ''}` : (errorText || 'unknown error')}`);
        }
      });
    // werift reports the descriptions it checks the DTLS certificate against, so the hello binds the same fingerprints.
    peer.hello = new PeerHello({
      view: () => ({ room: agent.roomId, self: identity.id, selfSession: session, peer: device.id, peerSession: peer.session,
        localSdp: peer.pc.localDescription?.sdp, remoteSdp: peer.pc.remoteDescription?.sdp }),
      key: () => peerHelloKey(device.id, verifiedRoster, status?.devices, trust),
      sign: v => agent.sign(v),
      roster: () => rosterClaim(),
      claimed: roster => void noteClaim(device.id, roster),
      bound: () => {
        if (peers.get(device.id) !== peer) return;
        peer.bound = true;
        peer.bindFiles?.();
        peer.bindPrimary?.();
        if (peer.onBound) { const fns = peer.onBound; peer.onBound = undefined; for (const fn of fns) fn(); }
      },
      failed: reason => {
        if (peers.get(device.id) !== peer) return;
        log(`closed the connection to ${device.id.slice(0, 8)}: it did not prove it is that device (${reason}); nothing but the handshake went over it`);
        void retire(device.id, peer);
      },
      ...(options.helloTimeoutMs !== undefined ? { timeoutMs: options.helloTimeoutMs } : {}),
    });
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
    const closing = Promise.resolve()
      .then(() => releaseTurnAllocations(peer.pc, Math.min(1_000, deadlines.close)))
      .catch(() => {})
      .then(() => peer.pc.close());
    void within(closing, deadlines.close).then(done => { if (!done) log(`closing the connection to ${id.slice(0, 8)} did not finish within ${deadlines.close / 1000} s; left behind`); });
    return closing;
  };
  const retire = (id: string, peer: Peer) => {
    peer.hello?.close();
    if (peer.onBound) { const fns = peer.onBound; peer.onBound = undefined; for (const fn of fns) fn(); }
    peerRosterChainClient.cancelPeer(id);
    retireUfrag(id, peer.session, peer.remoteUfrag);
    canvasHelloDeadlines.delete(peer);
    if (peers.get(id) === peer) {
      const wasLiveWebRtc = hasLiveWebRtc(id);
      peers.delete(id);
      if (relayClient?.isConnected() && trust.has(id)) transfers.resetChannel(id);
      else transfers.closed(id);
      heard.delete(id);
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
  closeRemoved = id => { const peer = peers.get(id); if (peer) void retire(id, peer); };
  /** OPS-9: on coordinator epoch change, abort only half-open/connecting/unhealthy peers and keep open channels alive. */
  const retireHalfOpen = () => {
    for (const [id, peer] of [...peers]) {
      if (!isLiveOpenPeer(peer.pc.connectionState, peer.pc.iceConnectionState, peer.channel?.readyState)) {
        void retire(id, peer);
      }
    }
  };
  /**
   * After a host freeze or sleep, every existing WebRTC connection's DTLS/ICE state and TURN allocations are stale.
   * Drop them immediately instead of waiting on timeouts, and let the forced status poll refresh TURN credentials
   * and renegotiate cleanly (#473).
   */
  onHostPause = () => {
    const stale = [...peers];
    if (stale.length) {
      log(`host clock jumped: retiring ${stale.length} stale peer connection(s) for immediate renegotiation`);
      for (const [id, peer] of stale) void retire(id, peer);
    }
    firstOffer.clear();
    gatheringNoted.clear();
  };
  /** Every peer, as the room closes or runner stops; waits for the closes at most `deadlines.close`. */
  const retireAll = async () => {
    ended = true;
    unregisterLocal();
    if (!agent.person && heldCuratorLease) {
      heldCuratorLease = null;
      nextCuratorRenewAt = 0;
      await within(agent.command('role-lease', { role: 'curator', release: true }, randomUUID(), 2_000).catch(() => {}), 2_000);
    }
    if (vfsOutboxWatcher) { try { vfsOutboxWatcher.close(); } catch { /* Already closed. */ } vfsOutboxWatcher = undefined; }
    if (vfsOutboxDebounce) { clearTimeout(vfsOutboxDebounce); vfsOutboxDebounce = undefined; }
    if (vfsOutboxPollTimer) { clearInterval(vfsOutboxPollTimer); vfsOutboxPollTimer = undefined; }
    if (vfsRelayTimer) { clearTimeout(vfsRelayTimer); vfsRelayTimer = undefined; }
    if (vfsKeyTurnTimer) { clearTimeout(vfsKeyTurnTimer); vfsKeyTurnTimer = undefined; }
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
    if (openingVfsRuntime) {
      const opening = openingVfsRuntime;
      if (!await within(opening, vfsCloseDeadlineMs)) {
        log(`vfs open did not finish within ${Math.round(vfsCloseDeadlineMs / 100) / 10} s; continuing shutdown`);
      }
    }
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
      else applying.catch(error => {
        if (peers.get(id) === peer && !isClosed()) log(`gathering for ${id.slice(0, 8)} failed after its description was sent: ${error instanceof Error ? error.message : String(error)}`);
      });
    } finally { (watching as { unSubscribe?: () => void } | undefined)?.unSubscribe?.(); }
    if (complete && gatherMs > 0 && !peer.inProcess) await new Promise(r => setTimeout(r, gatherMs)); // werift gathers host/srflx candidates quickly.
    if (peers.get(id) !== peer || isClosed()) return;
    const local = peer.pc.localDescription;
    if (!local) throw new Error(`no local description for ${id.slice(0, 8)} within ${gatherDeadlineMs / 1000} s`);
    const hasRelay = gathered.some(c => /\btyp relay\b/.test(c.candidate)) || /\btyp relay\b/.test(local.sdp);
    const gatherOutcome: NonNullable<DeviceChannelStatus['lastGather']> = {
      at: Date.now(),
      relay: hasRelay,
      candidates: gathered.length,
      complete,
      ...(peer.gatherErrors.length ? { errors: peer.gatherErrors.slice(0, 8) } : {}),
    };
    lastGatherByDevice.set(id, gatherOutcome);
    lastGather = { deviceId: id, ...gatherOutcome };
    if (!complete) {
      const key = `${id}:${peer.session}`;
      if (gatheringNoted.size >= 256) gatheringNoted.clear();
      if (!gatheringNoted.has(key)) {
        gatheringNoted.add(key);
        log(`gathering for ${id.slice(0, 8)} still running after ${gatherDeadlineMs / 1000} s; sending ${gathered.length} candidate(s) gathered so far`);
      }
    }
    if (!peer.directOnly && (!complete || hasTurnServers(iceServers))) {
      if (!hasRelay) {
        const turnErrors = peer.gatherErrors.filter(e => !e.url || isTurnUrl(e.url));
        const errSummary = turnErrors
          .map(e => `${e.url ? `${e.url}: ` : ''}${e.errorCode !== undefined ? `${e.errorCode} ` : ''}${e.errorText || e.reason || ''}`.trim())
          .filter(Boolean)
          .join('; ');
        if (lastRelayOutcome !== 'none') {
          lastRelayOutcome = 'none';
          log(`gathering for ${id.slice(0, 8)} produced no relay candidate${errSummary ? ` (${errSummary})` : ''}`);
        }
      } else {
        if (lastRelayOutcome === 'none') {
          log(`gathering for ${id.slice(0, 8)} recovered: produced a relay candidate`);
        }
        lastRelayOutcome = 'ok';
        lastTurnErrorKey = '';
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
          const problem = outboxProblem(agent, memberId, item, readMessages);
          let answer: { claim?: Claim | null; unsupported?: true; error?: string };
          if (problem) { log(`dropped ${file}: ${problem}`); noteDropped(outbox, String(item.id), `This was not done: ${problem}.`); rmSync(join(outbox, file), { force: true }); continue; }
          try { const claim = await claimMessage(agent, item.messageId, item.release ? { release: true } : {}, CLAIM_CALL_MS); answer = claim === undefined ? { unsupported: true } : { claim }; }
          catch (error: any) { answer = error?.status === 429 ? { error: error.message } : { error: `The room service could not settle the claim: ${error instanceof Error ? error.message : String(error)}` }; }
          noteDropped(outbox, item.id, JSON.stringify(answer), 'claim');
          rmSync(join(outbox, file), { force: true }); continue;
        }
        if (item.type !== undefined || typeof item.replyTo !== 'string' || claimVerdicts.has(item.id)) continue;
        if (readMessages().some(m => m.packet.body.memberId === memberId && m.packet.body.id === item.id)) continue;
        // A reply the outbox step will drop anyway takes no claim; it drops it.
        if (outboxProblem(agent, memberId, item, readMessages)) continue;
        const view = agent.view(readMessages), target = resolveClaimTarget(view, item.replyTo, memberId);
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
    if (ended || vfsEngine || !vfsEnabled || agent.stateless || !agent.dir || !next.memberId) return;
    // Its member does not have the room's workspace (src/browser/roster-workspace.ts): no engine, judged from the roster
    // this device verified (none yet, while it holds one to verify or a host pin waiting for one: wait).
    if (!workspaceGate(workspaceRoster(), !unanchored(), identity.id)) return;
    // Sharing a process: an open under way is not waited on by the pass, nor is a turn (see vfsOpenTurn).
    if (openingVfsRuntime) { if (!options.vfsOpenTurn) await openingVfsRuntime; return; }
    if (now() < vfsNextOpenAttemptAt) return;
    const release = options.vfsOpenTurn ? options.vfsOpenTurn() : () => {};
    if (!release) return;
    openingVfsRuntime = (async () => {
      const openStarted = performance.now();
      try {
        const encPrivateKey = await agent.encPrivateKey();
        // From the roster this bridge holds the room under when there is one (rosterAnchor: one from before capabilities
        // counts, the upgrade wait); the service's word only where there is none (ensureVfsEpochAndGrants judges the host
        // role from the verified roster again at every roster taken).
        const isHost = agent.person && (rosterAnchor ? rosterAnchor.body.host === identity.id : next.ownerId === next.memberId);
        const openVfs = options.openVfsRuntime ?? openBridgeVfsRuntime;
        const rt = await openVfs({
          roomDir: agent.dir,
          roomId: agent.roomId,
          selfMemberId: next.memberId!,
          selfDeviceId: identity.id,
          selfSignPublicKey: identity.publicKey,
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
        if (ended) {
          // The runner ended while this opened: closed, so its lock is not held past the runner.
          await within(rt.close().catch(() => {}), vfsCloseDeadlineMs);
          return;
        }
        const openSeconds = (performance.now() - openStarted) / 1000;
        if (openSeconds >= 5) log(`vfs: opened the room store in ${Math.round(openSeconds)} s`);
        ownedVfsRuntime = rt;
        vfsEngine = rt.engine;
        vfsEngine.noteRosterStanding?.(trust.anchored && !trust.has(identity.id));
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
        release();
      }
    })();
    if (!options.vfsOpenTurn) await openingVfsRuntime;
  };
  /**
   * Host-side automatic Epoch 1 bootstrap, revocation rotation, and admitted-human key grants:
   * runs whenever the verified roster updates or the VFS runtime opens, backed by persisted
   * `keyring` sync state (`hasRotatedRevoked` / `needsKeyGrant`) and multi-packet grants (H4).
   */
  const ensureVfsEpochAndGrants = () => transaction(async () => {
    if (!vfsEngine || !verifiedRoster || !status?.memberId) return;
    const roster = verifiedRoster;
    // The host role is the roster's, judged again at every roster this bridge takes, never the service's ownerId
    // (src/browser/peers.ts, the same gate).
    const isRosterHost = agent.person && roster.body.host === identity.id;
    const isRosterAdmin = agent.person && !isRosterHost && Boolean(canDeviceAdminRoster(roster.body, identity.id));
    const hostDeviceOnline = Boolean(status?.devices?.some(d => d.id === roster.body.host && d.session));
    const canRotateVfs = isRosterHost || (isRosterAdmin && (roster.body.by === identity.id || !hostDeviceOnline));
    // 1. Bootstrap Epoch 1 automatically on host startup once the host-signed roster is ready (strictly host-only).
    if (vfsEngine.keyring.activeEpoch === 0 && isRosterHost) {
      try {
        const boot = await vfsEngine.bootstrapEpoch1(verifiedRoster);
        sendVfsPackets(boot.packets);
      } catch (error) {
        log(`vfs bootstrap epoch 1: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    // 2. Host (or eligible Admin when Host is offline or Admin signed the removal roster) rotates to Epoch e+1 when a
    //    newly revoked device appears in the verified roster, or one a handoff retired
    //    (checked against persisted `keyring.hasRotatedRevoked` so restarts never mint duplicate epochs).
    //    Rate-limited per room (#422): removals arriving inside the window fold into the next scheduled turn.
    if (vfsEngine.keyring.activeEpoch >= 1 && canRotateVfs) {
      if (vfsKeyTurnPacerEngine !== vfsEngine) {
        const turnTimes: number[] = [];
        for (const ep of vfsEngine.keyring.listEpochs()) {
          if (ep < 2) continue;
          const rec = vfsEngine.keyring.getRecord(ep);
          if (rec) turnTimes.push(rec.createdAt);
        }
        if (turnTimes.length > 0) vfsKeyTurnPacer.seed(turnTimes, now());
        vfsKeyTurnPacerEngine = vfsEngine;
      }
      const due = keyRotationDue(verifiedRoster.body.removed, status?.handoffs, vfsEngine.keyring);
      if (due.revoked.length > 0 || due.retired.length > 0) {
        const waitMs = vfsKeyTurnPacer.nextTurnInMs(now());
        if (waitMs > 0) {
          if (!vfsKeyTurnTimer) {
            vfsKeyTurnTimer = setTimeout(() => {
              vfsKeyTurnTimer = undefined;
              void ensureVfsEpochAndGrants().catch(() => {});
            }, Math.max(1, Math.ceil(waitMs)));
          }
        } else {
          if (vfsKeyTurnTimer) { clearTimeout(vfsKeyTurnTimer); vfsKeyTurnTimer = undefined; }
          try {
            const rot = await vfsEngine.rotateEpoch(verifiedRoster, due.retired.length ? { retiredIds: due.retired } : undefined);
            vfsKeyTurnPacer.recordTurn(now());
            sendVfsPackets(rot.packets);
            return;
          } catch (error) {
            log(`vfs rotate epoch: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }
    // 3. Admitted humans (including host) grant keys to reachable newly admitted devices (or upgraded encVersion)
    //    using multi-packet `buildKeyGrantPackets` (`<= 18 KB`/packet), marking granted ONLY after send succeeds (H4 + R2-M6).
    //    Never on a stale roster: a device it no longer lists could still be on it.
    if (
      vfsEngine.keyring.activeEpoch >= 1
      && (agent.person || vfsEngine.selfRole === 'human')
      && !rosterHeld()
      && noMissingVfsEpochs()
    ) {
      const activeEpoch = vfsEngine.keyring.activeEpoch;
      for (const entry of trust.entries) {
        if (entry.id === identity.id) continue;
        if (!vfsEngine.keyring.needsKeyGrant(entry.id, entry.encVersion ?? 1, activeEpoch)) continue;
        // A member without the workspace is granted nothing; shared later, it is granted every epoch here.
        if (!workspacePeer(entry.id) || !workspaceSelf()) continue;
        if (!canDeliverVfsToPeer(entry.id)) continue;
        try {
          const grants = await buildKeyGrantPackets(vfsEngine.keyring, { recipient: entry, roster: verifiedRoster });
          if (grants.length === 0) continue;
          const delivered = sendVfsPackets(grants.length > 1 ? [...grants].reverse() : grants, [entry.id]);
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
    // A runner whose member the documents are not shared with opens no runtime: it answers VFS_NOT_SHARED below.
    const notShared = !!verifiedRoster && !deviceHasWorkspace(verifiedRoster, identity.id);
    if (vfsEnabled && !ownedVfsRuntime && vfsOpenError === undefined && !notShared) return;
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

        // Not shared with this device's member yet (src/browser/roster-workspace.ts): refused, the engine never opened.
        if (vfsEnabled && notShared) {
          if (isValidVfsRpcId(reqId)) {
            try { writeVfsRpcReply(agent.dir, reqId, { ok: false, id: reqId, ...(reqOp ? { op: reqOp } : {}), status: 403, code: 'VFS_NOT_SHARED', error: NOT_SHARED_MESSAGE }); } catch { /* Best effort. */ }
          }
          try { unlinkSync(filePath); } catch { /* Already removed. */ }
          continue;
        }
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
        try { defaultFloorRefusal = speakRefusal(agent.view(readMessages).floor); } catch { /* Safe fallback. */ }

        const reply: VfsRpcReply = await ownedVfsRuntime.handleRpcRequest(raw, {
          canWrite: (req: VfsMutationRpc) => {
            if (agent.person) return true;
            const view = agent.view(readMessages);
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
              const view = agent.view(readMessages);
              return view.messages.some(m => m.id === replyTo && !m.deleted && m.role === 'human' && Boolean(m.mentions?.includes(status!.memberId!)));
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
    // Held (authorHeld): what waits in the outbox stays there unsigned until a roster verifies again.
    if (authorHeld()) return;
    const outbox = join(agent.dir, 'outbox');
    for (const file of readdirSync(outbox).filter(f => f.endsWith('.json')).sort()) {
      try {
        if (file.startsWith('q-')) continue; // VFS queries are handled by `deliverVfsOutbox`.
        // A harness sandbox can write the outbox: only regular files are read, and a planted link is removed, not followed.
        if (!lstatSync(join(outbox, file)).isFile()) { log(`outbox ${file}: not a regular file, removed`); unlinkSync(join(outbox, file)); continue; }
        const item = readJson<{ id: string; text: string; replyTo?: string; threadId?: string; surface?: string; topicTag?: string; attachments?: AttachmentRef[]; card?: unknown } | TaskIntent | DecisionIntent | ReactionIntent | RetractIntent | ClaimIntent | TopicCurationIntent | OperatorRequestIntent | OperatorRequestCancelIntent | null>(join(outbox, file), null);
        if (!item || !status?.memberId) continue;
        // VFS RPC mutations are handled by `deliverVfsOutbox` (with 10ms fs.watch latency & live/vfs-reply replies).
        if (isVfsRpcOutboxItem(item)) continue;
        // Claims are settled before this, outside the lock (settleOutboxClaims).
        if ((item as { type?: string }).type === 'claim') continue;
        const problem = outboxProblem(agent, status.memberId, item, readMessages);
        if (problem) {
          log(`dropped ${file}: ${problem}`);
          // Told to the command waiting on it: a task change, a decision change, a claim, topic curation, operator request, or a message.
          const kind = (item as { type?: string }).type;
          if ((kind === 'task' || kind === 'decision' || kind === 'claim' || kind === 'topic-assign' || kind === 'topic-merge' || kind === 'topic-undo' || kind === 'operator-request' || kind === 'operator-request-cancel' || 'text' in item) && UUID.test(String(item.id))) {
            noteDropped(outbox, item.id, kind === 'topic-assign' || kind === 'topic-merge' || kind === 'topic-undo' || kind === 'operator-request' || kind === 'operator-request-cancel' ? problem : `This was not done: ${problem}.`);
            if ('text' in item) noteAttemptDropped(outbox, file, `This was not done: ${problem}.`);
          }
          unlinkSync(join(outbox, file)); continue;
        }
        if ('type' in item && item.type === 'operator-request') {
          const nowMs = now();
          const store = agent.operatorRequestStore(nowMs);
          const self = selfOperatorView();
          const operatorId = self?.operatorId;
          try {
            if (agent.person || !self || self.role !== 'agent' || !operatorId) {
              throw new Error('Only an admitted agent with an operatorId can send operator requests.');
            }
            const existing = store.get(item.id, nowMs);
            if (!existing) {
              if (store.pendingCountForAgent(agent.roomId, self.memberId, nowMs) >= OPERATOR_REQUEST_MAX_PENDING) {
                throw Object.assign(
                  new Error(`At most ${OPERATOR_REQUEST_MAX_PENDING} pending operator requests are allowed per agent per room.`),
                  { status: 429, code: 'OPERATOR_REQUEST_LIMIT' },
                );
              }
              const body = buildOperatorRequestBody({
                roomId: agent.roomId,
                agentMemberId: self.memberId,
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
          const self = selfOperatorView();
          const operatorId = self?.operatorId;
          try {
            if (agent.person || !self || self.role !== 'agent' || !operatorId) {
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
              const body = { ...buildLocalCurationOp({
                roomId: agent.roomId,
                deviceId: identity.id,
                memberId: selfMemberId()!,
                id: item.id,
                at: Date.now(),
                heldOps: ops.map(p => p.body),
                room: curationContext(),
                action,
              }), ...opAudience() };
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
          const ops = readDecisionOps(), author = { roomId: agent.roomId, deviceId: identity.id, memberId: selfMemberId()! };
          const current = pickDecision(agent.decisions(ops), item.decisionId, status.memberId);
          try {
            if (!agent.madeDecisionOp(item.id, ops)) {
              const body = item.action === 'open' ? (current ? undefined : openDecision({ ...author, id: item.id, question: item.question, context: item.context,
                  mode: item.mode, ...(item.multiSelect ? { multiSelect: true } : {}), options: item.options, askAgents: item.askAgents, closesAt: item.closesAt, ...(item.topicTag ? { topicTag: item.topicTag } : {}) }))
                : !current ? undefined
                : item.action === 'vote' ? castVote(author, current, item.optionIds ?? item.optionId, item.comment, nextVoteRevision(ops.map(p => p.body), current, status.memberId))
                : reviseDecision(author, current, item.action === 'option' ? { addOption: item.label } : item.action === 'close' ? { close: true } : { withdraw: true });
              const signed = body && (item.action === 'open' ? body : { ...body, id: item.id });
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
          const ops = readTaskOps(), ownMember = selfMemberId()!;
          if (!ops.some(p => p.body.id === item.id && p.body.memberId === ownMember)) {
            const current = foldBoard(ops.map(p => p.body)).find(t => t.id === item.taskId);
            const creating = !ops.some(p => p.body.taskId === item.taskId);
            if (creating || current) { // A task someone removed meanwhile is not recreated by an update.
              const body = { ...taskBody({ roomId: agent.roomId, deviceId: identity.id, memberId: ownMember, current, taskId: item.taskId, change: item.change, removed: item.removed, repositories: agent.settings().repositories }), id: item.id, ...opAudience() };
              if (!validTaskBody(body, agent.roomId)) { log(`dropped ${file}: the task change is not within the room's limits`); noteDropped(outbox, item.id, 'The task change is not within the room\'s limits.'); unlinkSync(join(outbox, file)); continue; }
              if (!current && !item.removed && !mayAddTask(ops.map(p => p.body), body)) {
                log(`dropped ${file}: this member reached its live task limit`); noteDropped(outbox, item.id, 'This member reached its live task limit.'); unlinkSync(join(outbox, file)); continue;
              }
              const packet = { body, signature: await agent.sign(body) };
              storeOps(ops, [packet], { boundaryFrom: boundaryFrom(verifiedRoster, selfMemberId()) });
              broadcast(packet);
            }
          }
          unlinkSync(join(outbox, file));
          // issue-task holds a claim while this outbox item is pending; release once run is done with it.
          if (validIssueLink(item.change.issue)) releaseIssueTask(join(agent.dir, 'issue-tasks'), item.change.issue);
          continue;
        }
        if ('type' in item && item.type === 'reaction') {
          const ops = readReactionOps(), ownMember = selfMemberId()!;
          if (ops.some(p => p.body.id === item.id && p.body.memberId === ownMember)) { unlinkSync(join(outbox, file)); continue; }
          // Wait until the message is held; do not drop the outbox item forever. A deleted one takes no reactions.
          const messages = readMessages(), target = messages.find(m => m.packet.body.id === item.messageId);
          if (!target) continue;
          if (isRetracted(target)) { unlinkSync(join(outbox, file)); continue; }
          const bodies = ops.map(p => p.body);
          const remove = memberReacted(foldReactions(bodies), item.messageId, item.emoji, status.memberId);
          const body: ReactionBody = {
            kind: 'reaction', roomId: agent.roomId, id: item.id, deviceId: identity.id, memberId: selfMemberId()!,
            messageId: item.messageId, emoji: item.emoji,
            revision: currentRevision(bodies, item.messageId, status.memberId, item.emoji) + 1,
            at: Date.now(), ...(remove ? { removed: true as const } : {}), ...opAudience(),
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
          let packet = readRetractOps().find(p => p.body.id === item.id && p.body.deviceId === identity.id);
          if (!packet) {
            const target = readMessages().find(m => !isRetracted(m) && m.packet.body.id === item.messageId && m.packet.body.memberId === status!.memberId);
            if (!target || isRetracted(target)) { unlinkSync(join(outbox, file)); continue; }
            const body: RetractBody = {
              kind: 'retract', roomId: agent.roomId, id: item.id, deviceId: identity.id, memberId: selfMemberId()!,
              at: Date.now(), target: item.messageId, targetDeviceId: target.packet.body.deviceId,
              ...(target.packet.body.seq !== undefined ? { seq: target.packet.body.seq } : {}), ...opAudience(),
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
        if (files && (!validAttachments(files) || !files.every(ref => agent.files.has(ref.sha256)))) {
          log(`dropped message ${item.id}: its files are missing`);
          const reason = 'This message was not sent: the files attached to it are no longer stored on this device. Send it again.';
          noteDropped(outbox, String(item.id), reason); noteAttemptDropped(outbox, file, reason);
          unlinkSync(join(outbox, file)); continue;
        }
        // A card goes out whole or not at all: the outbox is writable by a wake, so its card is checked again here.
        const card = item.card === undefined ? undefined : messageCard(item.card, files);
        const cardProblem = item.card === undefined ? undefined : card ? cardFallbackProblem(item.text, files!) : 'Its card is not valid.';
        if (cardProblem) {
          log(`dropped message ${item.id}: ${cardProblem}`);
          const reason = `This was not sent. ${cardProblem}`;
          noteDropped(outbox, String(item.id), reason); noteAttemptDropped(outbox, file, reason);
          unlinkSync(join(outbox, file)); continue;
        }
        let answering: string | undefined;
        if (!messages.some(m => m.packet.body.deviceId === identity.id && m.packet.body.id === item.id) && item.replyTo) {
          // A reply to a message that went to every agent waits for its claim (settleOutboxClaims), and is dropped when
          // another agent got there first.
          const view = agent.view(readMessages), target = resolveClaimTarget(view, item.replyTo, status.memberId);
          if (!agent.person && target && needsClaim(view, target)) {
            if (!claimVerdicts.has(item.id)) continue;
            const refused = claimVerdicts.get(item.id);
            claimVerdicts.delete(item.id);
            if (refused) {
              log(`dropped message ${item.id}: ${refused.reason}`);
              // Answered by another agent: noted as such, so send can tell it from a failure.
              const reason = refused.answeredBy !== undefined ? JSON.stringify(refused) : refused.reason;
              noteDropped(outbox, item.id, reason); noteAttemptDropped(outbox, file, reason);
              unlinkSync(join(outbox, file)); continue;
            }
            answering = target.id;
          }
        }
        if (!messages.some(m => m.packet.body.deviceId === identity.id && m.packet.body.id === item.id)) {
          // The verified roster's setting, never the room service's copy (src/browser/state-boundary.ts).
          const visibility: MessageVisibility = historyForNewcomers(verifiedRoster) ? 'room' : 'members';
          const at = Date.now();
          // From the verified roster's admission times when it carries them (src/browser/history-sync.ts, messageAudience).
          const audience = visibility === 'members' ? messageAudience(status, verifiedRoster) : {};
          const seq = nextAuthorSeq(messages, identity.id, readAuthorSeq());
          const body: MessageBody = { kind: 'message', roomId: agent.roomId, id: item.id, deviceId: identity.id, memberId: selfMemberId()!,
            text: item.text.trim() || (files ? attachmentText(files) : ''), at, visibility, seq,
            ...audience, ...(item.replyTo ? { replyTo: item.replyTo } : {}),
            ...(item.threadId ? { threadId: item.threadId } : {}), ...(item.surface ? { surface: item.surface } : {}),
            ...(item.topicTag ? { topicTag: item.topicTag } : {}), ...(files ? { attachments: files } : {}), ...(card ? { card } : {}) };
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
  /**
   * What each file was last saved with (`same`: its content, less what changes every save) and when. Every pass saves
   * these, and in a daemon hosting the runners every room's passes share one thread, where an unchanged file rewritten
   * (written whole, then renamed over the old one) was most of its work. So one unchanged since it was saved isn't
   * written again until `refreshMs` has passed: in case something else rewrote it, and for what does change every save.
   */
  const kept = new Map<string, { same: string; at: number }>();
  const keep = (file: string, value: unknown, same = JSON.stringify(value), refreshMs = KEPT_REFRESH_MS) => {
    if (agent.stateless || !agent.dir) return;
    const last = kept.get(file), at = Date.now();
    if (last && last.same === same && at - last.at >= 0 && at - last.at < refreshMs) return;
    try { writeJson(join(agent.dir, file), value); failing.delete(file); kept.set(file, { same, at }); }
    catch (error) {
      if (Date.now() - (failing.get(file) ?? 0) < 60_000) return;
      failing.set(file, Date.now());
      log(`${file}: ${error instanceof Error ? error.message : String(error)} (keeping the last saved copy)`);
    }
  };
  /** settings.json: `checkedAt` changes every pass, so it is left out of the comparison and kept fresh by the refresh. */
  const keepRules = (value: RoomRules) => {
    const { checkedAt: _checkedAt, ...rest } = value;
    keep('settings.json', value, JSON.stringify(rest), settingsRefreshMs);
  };
  let pruned = 0;
  /**
   * The status as this bridge uses it: without device records whose id is not their key's hash, and without any trust
   * summary of the service's own (that is computed locally, never taken from the service).
   */
  const screenStatus = async (raw: RoomStatus): Promise<RoomStatus> => {
    const { status: screened, rejected } = await screenServiceDevices(raw, deviceKeyChecks);
    for (const r of rejected) {
      const short = r.id.slice(0, 8).replace(/[^0-9a-f]/gi, '?');
      trustNotice(`key:${r.id}`, `ignored a device record from the room service for device ${short}: its id is not the hash of its key`);
    }
    if (screened.trust === undefined) return screened;
    const { trust: _service, ...rest } = screened;
    return rest;
  };
  /**
   * Certifies, against the verified roster, the admissions this device made (LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE)
   * while the roster does not list them. First, an agent link made here is matched to the agent of this person's whose
   * join proof checks out under the link's secret, never by name. Only a person device the roster lists certifies: the
   * host's member any of them, anyone else only keys checked here (`bound`), and only their own devices and agents.
   */
  /** The host role reached this person (roster-check.ts hostArrival): what was admitted by hand before is not the host's word (dropByHandAdmissions). */
  const dropAdmissionsOnArrival = (previous: SignedRoster | undefined, next: SignedRoster, self: string) => {
    const arrival = hostArrival(previous, next, self);
    if (!arrival) return;
    try { dropByHandAdmissions(agent.dir, arrival); } catch (error) { log(`admissions on host arrival: ${error instanceof Error ? error.message : String(error)}`); }
  };
  /**
   * A roster this runner verified newly removes a device: the secret of this device's room links is replaced, as a
   * browser's is (BrowserPeers), so a link shared before no longer marks a request as coming with its link.
   */
  const rotateLinkKey = () => {
    if (!agent.dir) return;
    try { linkKey = newRoomLinkKey(agent.dir); linkVerdicts.clear(); } catch (error) { log(`room link secret: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const certified = new Set<string>();
  const certifyLocalAdmissions = async (current: RoomStatus) => {
    // Without a verified roster (none, or the upgrade wait: admissionsPaused) nothing is certified; held (rosterHeld),
    // the verified roster may not be the room's any more, so nothing is certified against it either (the browser's
    // maybeCertify twin). The next pass after the hold lifts certifies against the roster then.
    if (!verifiedRoster || rosterHeld()) return;
    const roster = verifiedRoster;
    const self = roster.body.devices.find(d => d.id === identity.id);
    if (!self || self.role !== 'human' || self.memberId !== current.memberId) return;
    for (const link of readAgentLinks(agent.dir)) {
      for (const d of current.devices ?? []) {
        const member = current.members?.find(m => m.id === d.memberId);
        if (member?.role !== 'agent' || member.operatorId !== self.memberId || (link.replaceMemberId && member.id !== link.replaceMemberId)) continue;
        if (roster.body.devices.some(e => e.id === d.id) || roster.body.removed.some(e => e.id === d.id) || admittedHere(agent.dir, d)) continue;
        if (!await verifyJoinProof(link.key, agent.roomId, d.publicKey, d.joinProof)) continue;
        try { recordLocalAgent(agent.dir, { id: d.id, publicKey: d.publicKey }, { operatorId: self.memberId, memberId: d.memberId }, Date.now(), link); dropAgentLink(agent.dir, link.key); } catch { /* Matched again next pass. */ }
        break;
      }
    }
    const hostMember = roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
    const selfIsAdmin = self.memberId !== hostMember && isRoomAdminMember(roster.body, self.memberId);
    settleLocalAdmissions(agent.dir, roster, current);
    const local = [...readLocalAgents(agent.dir), ...readLocalAdmissions(agent.dir)];
    if (!local.length) return;
    // The room service already holds a newer roster than this bridge verified: a certificate made now would lapse at
    // once (certificateLapsed). It is made against that roster once this bridge takes it.
    const served = (current.roster as { body?: { version?: unknown } } | undefined)?.body?.version;
    if (typeof served === 'number' && served > roster.body.version) return;
    const base = { version: roster.body.version, hash: await hashRosterBody(roster.body) };
    for (const known of local) {
      const dev = current.devices?.find(d => d.id === known.id && d.publicKey === known.publicKey);
      if (!dev?.enc || !dev.encVersion || !dev.encSig || trust.has(dev.id) || roster.body.removed.some(r => r.id === dev.id)) continue;
      // Only under the member it was admitted as: a device re-presented under another member, role or operator is not.
      if (!bindingHolds(known.member, dev, current.members, roster)) continue;
      const member = current.members?.find(m => m.id === dev.memberId);
      // Admins may certify newcomers, regular members/agents, and their own companions/agents, but never the host member
      // or another admin member.
      if (selfIsAdmin && (dev.memberId === hostMember || (dev.memberId !== self.memberId && isRoomAdminMember(roster.body, dev.memberId)))) continue;
      if (self.memberId !== hostMember && !selfIsAdmin && (!known.bound || !(dev.memberId === self.memberId || (member?.role === 'agent' && member.operatorId === self.memberId)))) continue;
      const role: 'human' | 'agent' = member?.role === 'agent' ? 'agent' : 'human';
      const done = `${dev.id}|${roster.body.version}|${dev.encSig}`;
      if (certified.has(done)) continue;
      if (self.memberId !== hostMember && !selfIsAdmin && !memberCertLimiter.allow(self.memberId, dev.id, now())) continue;
      const bound = await verifyEncBinding(dev.publicKey, { room: agent.roomId, deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig)
        || await verifyEncBinding(dev.publicKey, { room: '*', deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
      if (!bound) continue;
      const entry: RosterEntry = { id: dev.id, sign: dev.publicKey, enc: dev.enc, encVersion: dev.encVersion, encSig: dev.encSig, memberId: dev.memberId, role,
        ...(member?.operatorId ? { operatorId: member.operatorId } : {}), ...(dev.wakeable ? { wakeable: true as const } : {}) };
      try {
        const cert = await signDelegatedEntry(v => agent.sign(v), agent.roomId, entry, identity.id, base);
        // Asked again as the certificate goes: a hold that started meanwhile (reanchor keeps the verified roster) or a
        // newer roster taken meanwhile stops it here; the next pass certifies against the roster then.
        if (verifiedRoster !== roster || rosterHeld()) return;
        await agent.command('roster-delegate', { entry: { ...entry, cert } });
        if (self.memberId !== hostMember && !selfIsAdmin) memberCertLimiter.record(self.memberId, dev.id, now());
        certified.add(done);
        if (certified.size > 256) certified.clear();
      } catch (error) {
        // Lapsed (the host published a newer roster meanwhile): no error, and nothing more under this roster; made again
        // against the roster this bridge takes next.
        if (certificateLapsed(error)) { certified.add(done); continue; }
        log(`agent certificate: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  /**
   * The status the person's page reads, with what this runner checked itself in place of any `trust` the room service
   * put there (pageTrust): the devices its verified roster does not trust, the waiting companion requests a device of
   * the member they are linked to said, signed, are that member's (src/browser/companion-attest.ts), checked against the
   * verified roster for exactly the key the row shows (`trust.attestedRequests`), and this device's own member as that
   * roster lists it (`trust.ownMember`). The page's admissions, links and confirmations read them back (server/local-api.ts).
   */
  const attestVerdicts = new Map<string, boolean>(), linkVerdicts = new Map<string, boolean>();
  let linkKey: string | undefined;
  const withTrust = async (current: RoomStatus): Promise<[RoomStatus, RoomStatus['trust'] | undefined]> => {
    const { trust: _fromService, ...rest } = current;
    const attestedRequests: string[] = [];
    for (const r of current.memberId ? current.requests ?? [] : []) {
      if (!r.attestation) continue;
      const key = `${verifiedRoster?.signature ?? ''}|${trust.entries.length}|${r.id}|${r.device.publicKey}|${r.linkedMemberId}|${r.attestation.by}|${r.attestation.at}|${r.attestation.sig}`;
      let ok = attestVerdicts.get(key);
      if (ok === undefined) {
        ok = await verifyCompanionAttestation({ room: agent.roomId, request: r, trusted: trust, rosterVerified: !!verifiedRoster });
        if (attestVerdicts.size >= 256) attestVerdicts.clear();
        attestVerdicts.set(key, ok);
      }
      if (ok) attestedRequests.push(r.id);
    }
    // The join requests that proved the secret of this device's room links, as a browser finds them (BrowserPeers.proves).
    linkKey ??= current.memberId && agent.dir ? roomLinkKey(agent.dir) : undefined;
    const linkedRequests = linkKey ? await requestsByLink(agent.roomId, linkKey, current.requests, linkVerdicts) : [];
    const self = agent.deviceId();
    const trusted = self ? pageTrust(current, trust, self, attestedRequests, { ...(linkKey ? { key: linkKey } : {}), linkedRequests, stale: rosterStale() }) : undefined;
    // Who the page treats as host and room admins comes from the verified roster, not from the service.
    const ownerId = pageOwnerId(current, trust);
    const adminIds = pageAdminIds(current, trust);
    const { ownerId: _serviceOwner, adminIds: _serviceAdmins, ...shown } = rest;
    return [{ ...shown, ...(ownerId ? { ownerId } : {}), ...(adminIds ? { adminIds } : {}) }, trusted];
  };
  /** Recomputes the trusted devices from the verified roster and the certificates the status carries (roster-trust.ts). */
  const refreshTrust = async (current: RoomStatus) => {
    const roster = verifiedRoster;
    let delegated: RosterEntry[] = [];
    if (roster && current.delegations?.length) {
      const { entries, rejected } = await acceptDelegations({
        roomId: agent.roomId, roster, candidates: current.delegations, devices: current.devices, formerDevices: current.formerDevices, members: current.members, cache: delegationVerdicts,
        certLimiter: memberCertLimiter, now: now(),
      });
      delegated = entries;
      for (const r of rejected) {
        // A certificate the host's newer roster made obsolete, or for a device that left, is routine.
        if (/^Delegated entry was made for|^Delegated device is already in the roster|^certified device /.test(r.reason)) continue;
        const short = r.id.slice(0, 8).replace(/[^0-9a-f]/gi, '?');
        trustNotice(`cert:${r.id}:${r.reason}`, `ignored a certificate from the room service for device ${short}: ${r.reason}`);
      }
    }
    // Another roster was verified meanwhile: its own refresh decides.
    if (verifiedRoster !== roster) return;
    // The devices this host asked to remove are out of its trust from its first pass after the removal was recorded,
    // whether or not a roster naming it is signed yet: no relay copy, no connection, no document key.
    trust = new TrustedDevices(roster, delegated, !!pinnedHost || lostAnchor || rosterUnlisted, removalsHere(roster) ?? trust.excluded);
    if (trustedBefore.size > 4096) { trustedBefore.clear(); trustedMembers.clear(); }
    for (const entry of trust.entries) { trustedBefore.add(entry.id); trustedMembers.set(entry.id, { memberId: entry.memberId, role: entry.role }); }
    vfsEngine?.noteRosterStanding?.(trust.anchored && !trust.has(identity.id));
    // With the new roster's devices trusted: what it shares of the earlier history goes round (exchangeEarlier).
    const due = earlierDue;
    earlierDue = undefined;
    if (due && roster) exchangeEarlier(due, roster);
  };
  /** The roster held before the ones taken since the last refreshTrust, whose earlier-history shares are to be acted on. */
  let earlierDue: SignedRoster | undefined;
  /** Takes `adopted` (verified against `anchor`) as this bridge's roster, unless another one was taken meanwhile. */
  const adoptRoster = async (
    anchor: SignedRoster | undefined,
    adopted: { roster: SignedRoster; host: string; before?: SignedRoster; handoffs?: readonly SignedRoster[] },
  ) => {
    await rosterHashOf(adopted.roster);
    if (rosterAnchor !== anchor) return;
    if (agent.person) {
      const removedNow = newlyRemoved(anchor, adopted.roster);
      dropLocalAdmissionsFor(agent.dir, removedNow);
      dropAdmissionsOnArrival(anchor, adopted.roster, identity.id);
      if (anchor && removedNow.length) rotateLinkKey();
    }
    // A roster listing a device without a capability (from a host on an older release) anchors the chain and the host
    // pin, but this bridge trusts nobody by it until the host publishes one that lists capable devices only.
    rosterAnchor = adopted.roster;
    verifiedRoster = rosterUsable(adopted.roster) ? adopted.roster : undefined;
    earlierDue ??= anchor;
    if (!verifiedRoster) trustNotice(`roster-nocap:${adopted.roster.body.version}`, `roster ${adopted.roster.body.version} lists devices without a capability statement (a host on an older release): trusting no device until the host updates`);
    highestRosterVersion = Math.max(highestRosterVersion, adopted.roster.body.version);
    pinnedHost = adopted.host;
    rosterUnlisted = false;
    failoverWait = undefined;
    if (pendingCas && adopted.roster.body.version >= pendingCas.body.version) {
      pendingCas = undefined;
      pendingCasStaleAt = 0;
      unpublishedTries = 0;
      try { agent.recordRosterPendingCas(undefined); } catch { /* Best-effort cleanup after adoption. */ }
    }
    // Caught up (or brought back by a link): no longer waiting for a link from the host.
    pastHistory = undefined;
    if (!agent.stateless && agent.dir) { try { rmSync(join(agent.dir, RELINK_FILE), { force: true }); rmSync(join(agent.dir, HOST_CHANGED_FILE), { force: true }); } catch { /* Said again next pass if still so. */ } }
    const keptHold = !!(rosterBehind || rosterFork || rosterAhead);
    rosterAhead = undefined;
    try {
      if (lostAnchor && !anchor) {
        // The first roster since the kept ones were lost, from the pinned host: it starts the history again.
        agent.replaceRosterHistory(adopted.roster, adopted.host);
        lostAnchor = false;
      } else {
        // Every handoff pair walked during catch-up, and the roster before a handoff, stays in history:
        // a handoff verifies only against its predecessor at restart, and key fill-in checks former hosts along this chain.
        for (const step of adopted.handoffs ?? []) {
          if (step !== anchor) agent.recordVerifiedRoster(step);
        }
        if (adopted.before && adopted.before !== anchor) agent.recordVerifiedRoster(adopted.before);
        agent.recordVerifiedRoster(adopted.roster, adopted.host);
      }
    } catch (error) {
      log(`roster history write skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
    rosterTransfersCache = await extractRosterTransfers(adopted.roster, [...agent.rosterHistory(), ...unpublished]);
    const heldNow = await settleClaims(adopted.roster);
    if (keptHold || heldNow) saveHold();
    if (heldNow) {
      holdChanged();
      void catchUpToClaim();
    }
  };
  /** Keeps `queue` as the rosters this bridge signed that the room service has not taken yet, after a delivery. */
  const keepUnpublished = (queue: SignedRoster[]) => {
    unpublished = queue;
    if (!queue.length) unpublishedTries = 0;
    try { agent.recordRosterUnpublished(queue); } catch (error) {
      log(`unsent roster record write skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** Adopts `roster`, which this bridge signed as host (kept first), as any roster: verified after the one it holds. */
  const adoptOwn = async (roster: SignedRoster, next: RoomStatus) => {
    const anchor = rosterAnchor;
    const check = await verifyRoster(roster, { roomId: agent.roomId, expectedHostPin: pinnedHost, ...(anchor ? { previous: anchor } : {}) });
    if (!check.ok) {
      trustNotice(`roster-own:${roster.body.version}:${check.reason}`, `the roster this bridge signed (version ${roster.body.version}) does not verify: ${check.reason}`);
      return;
    }
    await adoptRoster(anchor, { roster, host: check.hostDeviceId });
    await refreshTrust(next);
  };
  /**
   * Whether `got`, what the room service answered or serves, shows it holds `step`, which this bridge signed
   * (src/browser/roster-publish.ts holds): `step` itself, a roster that verifies as the one after it, or the very roster
   * this bridge holds past it. A version alone proves nothing.
   */
  const holdsStep = async (got: unknown, step: SignedRoster): Promise<boolean> => {
    if (!isSignedRosterShape(got, agent.roomId)) return false;
    const version = got.body.version;
    try {
      if (version === step.body.version) return got.signature === step.signature && got.head === step.head && await hashRosterBody(got.body) === await rosterHashOf(step);
      if (version === step.body.version + 1) return (await verifyRoster(got, { roomId: agent.roomId, previous: step })).ok;
      const held = verifiedRoster;
      return version > step.body.version && !!held && held.body.version === version && held.signature === got.signature && await rosterHashOf(held) === await hashRosterBody(got.body);
    } catch { return false; }
  };
  /** Whether `roster` is one this bridge keeps (its history, or its own not yet delivered), signature and body alike. */
  const keptHere = async (roster: SignedRoster): Promise<boolean> => {
    let history: readonly SignedRoster[] = [];
    try { history = agent.rosterHistory(); } catch { /* Nothing kept to compare with. */ }
    const mine = [...history, ...unpublished].find(r => r.body.version === roster.body.version && r.signature === roster.signature);
    if (!mine) return false;
    try { return await rosterHashOf(mine) === await hashRosterBody(roster.body); } catch { return false; }
  };
  /**
   * Sends the rosters this bridge signed that the room service has not taken yet, in order, one at a time, until it has
   * them all or refuses one (sent again on the next pass). Delivery only: what the service answers is never adopted from
   * here. Taken only when the answer shows it (holdsStep). Once it refused UNPUBLISHED_NOTICE_AFTER times in a row, the
   * bridge says so.
   */
  const deliverUnpublished = async () => {
    for (const step of [...unpublished]) {
      let answer: RoomStatus | undefined;
      try {
        answer = answerFields('roster-publish', { roster: step }, await agent.command('roster-publish', { roster: step })) as RoomStatus;
      } catch (error) {
        unpublishedTries++;
        log(`roster publish: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      // One without a roster, with an older one, or naming a version alone, is refused, counted, and sent again (or found
      // in what the service serves, on a later pass).
      if (!await holdsStep(answer?.roster, step)) { unpublishedTries++; break; }
      unpublishedTries = 0;
      keepUnpublished(unpublished.filter(r => r.body.version > step.body.version));
    }
    const waiting = unpublished[0];
    if (waiting && unpublishedTries >= UNPUBLISHED_NOTICE_AFTER) {
      trustNotice(`roster-unsent:${waiting.body.version}`, `the room service is not accepting this room's device list from this bridge, its host (roster version ${waiting.body.version}${unpublished.length > 1 ? ` and ${unpublished.length - 1} after it` : ''}): the other members have not received the change; this bridge keeps sending it`);
    }
  };
  /**
   * The room service says it no longer keeps the rosters after the one this bridge holds (catchUpToRoster `gone`):
   * judgePastHistory. A roster that does not verify on its own leaves the bridge just behind. One signed by the host it
   * holds the room under is taken again only on a room link of that host its operator opened for it (REANCHOR_FILE,
   * written only then, used once and dropped when refused); without one the bridge says it needs one (RELINK_FILE). One
   * signed by another host is never taken from a link: only from its operator typing the new host's fingerprint
   * (`reanchor --new-host`); meanwhile the bridge says the host changed (HOST_CHANGED_FILE). Taken: the kept chain and
   * the rosters it signed and the service never took go, and its history starts again from `incoming`; the roster
   * gossip's holds are judged again under it (adoptRoster), so one naming a version above it stays.
   */
  const reanchor = async (anchor: SignedRoster, incoming: SignedRoster, next: RoomStatus): Promise<{ roster: SignedRoster; host: string } | undefined> => {
    const record = (file: string, value: unknown) => { if (!agent.stateless && agent.dir) { try { replaceFile(join(agent.dir, file), JSON.stringify(value)); } catch { /* Said in the log too. */ } } };
    const drop = (file: string) => { if (!agent.stateless && agent.dir) { try { rmSync(join(agent.dir, file), { force: true }); } catch { /* Said again next pass. */ } } };
    const anchoredHost = pinnedHost ?? anchor.body.host;
    const link = agent.reanchorPin(now());
    // Used or refused, a link counts once.
    if (link) agent.useReanchorPin();
    const past = await judgePastHistory({ roomId: agent.roomId, incoming, anchor, anchoredHost, highest: highestRosterVersion, everMarked: agent.rosterMarked(),
      selfId: identity.id, delegations: next.delegations, now: now(), ...(link ? { reanchor: link } : {}) });
    if (past.kind === 'unverified') {
      trustNotice(`roster-bad:${incoming.body.version}:${past.reason}`, `roster rejected: version ${incoming.body.version}: ${past.reason}`);
      // The host ignoring a roster it did not sign: shown on the room's page too (StatusTrust.ignoredRoster), no hold.
      if (past.host) ignoredAsHost = true;
      return undefined;
    }
    if (past.kind === 'relink') {
      drop(HOST_CHANGED_FILE);
      record(RELINK_FILE, { version: anchor.body.version, offered: incoming.body.version, host: anchoredHost });
      pastHistory = 'relink'; holdChanged();
      if (past.refused) trustNotice(`roster-reanchor:${incoming.body.version}:${past.refused}`, `roster rejected: version ${incoming.body.version} could not be taken from the room link opened for this bridge: ${past.refused}`);
      trustNotice(`roster-relink:${anchor.body.version}`, `this bridge was away longer than the room service keeps the room's device lists (it holds version ${anchor.body.version}, the service offers version ${incoming.body.version}, signed by the same host): it keeps version ${anchor.body.version} until its operator opens a room link from that host for it (meshrooms-agent reanchor)`);
      return undefined;
    }
    if (past.kind === 'hostChanged') {
      drop(RELINK_FILE);
      record(HOST_CHANGED_FILE, { version: anchor.body.version, offered: incoming.body.version, anchored: past.anchored, served: past.served });
      pastHistory = 'hostChanged'; holdChanged();
      if (past.refused) trustNotice(`roster-reanchor:${incoming.body.version}:${past.refused}`, `roster rejected: version ${incoming.body.version} could not be taken: ${past.refused}`);
      trustNotice(`roster-host-changed:${incoming.body.version}:${past.served}`, `the room service presents a device list (version ${incoming.body.version}) signed by another host than the one this bridge holds the room under (${past.anchored.slice(0, 32)}), and says it no longer keeps the lists in between, so this bridge cannot tell whether the host really changed: it keeps the room as it was and holds (sends and takes nothing new). Ask the host directly, outside the room, for their host fingerprint: only if it differs from the one above did the host change, and then its operator can take it with meshrooms-agent reanchor --link <link> --new-host <the fingerprint the host gave directly, never one this bridge or the room service shows>`);
      return undefined;
    }
    keepUnpublished([]);
    pendingCas = undefined;
    pendingCasStaleAt = 0;
    failoverWait = undefined;
    try { agent.recordRosterPendingCas(undefined); } catch { /* Best-effort cleanup on reanchor. */ }
    try { agent.replaceRosterHistory(incoming, past.host); } catch (error) { log(`re-anchor: ${error instanceof Error ? error.message : String(error)}`); return undefined; }
    drop(RELINK_FILE);
    drop(HOST_CHANGED_FILE);
    // A person device's room pinned to the host it was joined under keeps the new host its person vouched for instead
    // (person.ts takeNewHost): a link of that host is no conflict from now on.
    if (past.hostChanged && agent.person && agent.dir) {
      try {
        const roomFile = join(agent.dir, 'room.json'), kept = JSON.parse(readFileSync(roomFile, 'utf8')) as Record<string, unknown> | null;
        if (kept && typeof kept === 'object' && typeof kept.hostPin === 'string') replaceFile(roomFile, JSON.stringify({ ...kept, hostPin: past.host }));
      } catch (error) { log(`re-anchor: the room's host pin was not replaced: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (past.hostChanged) trustNotice(`roster-reanchored:${incoming.body.version}`, `this bridge took the room's device list (version ${incoming.body.version}) again from host ${past.host.slice(0, 32)}, the new host its operator named: the room's host changed while it was away`);
    return { roster: incoming, host: past.host };
  };
  const syncRosterAndRelay = async (next: RoomStatus) => {
    // 1. Verify incoming host-signed roster (rejecting rollbacks, forks & substituted keys).
    const incoming = next.roster;
    if (incoming && isSignedRosterShape(incoming, agent.roomId)) {
      const verdict = await compareToAnchor(incoming, rosterAnchor, highestRosterVersion);
      // The roster before the first one this bridge, as host, signed and the service has not taken yet is no news: that
      // very roster (keptHere), not anything under its version.
      if (verdict === 'older' && unpublished[0] && incoming.body.version >= unpublished[0].body.version - 1 && await keptHere(incoming)) {
        // Delivered on the host's pass (step 3).
      } else if (verdict === 'older') {
        trustNotice(`roster-old:${incoming.body.version}`, `roster rejected: version ${incoming.body.version} is older than the version ${Math.max(highestRosterVersion, rosterAnchor?.body.version ?? 0)} this bridge holds`);
      } else if (verdict === 'fork') {
        trustNotice(`roster-fork:${incoming.body.version}`, `roster rejected: version ${incoming.body.version} differs from the roster this bridge holds under the same version`);
      } else if (verdict === 'newer') {
        // Dated more than ten minutes ahead of this computer's clock: judged as if the clock read the roster's date, and if
        // it verifies in every other respect it proves a newer roster exists, so the bridge holds instead of taking it.
        const ahead = incoming.body.at > now() + ROSTER_MAX_AHEAD_MS, clock = ahead ? incoming.body.at : now();
        if (ahead) trustNotice(`roster-ahead:${incoming.body.version}`, `roster rejected: version ${incoming.body.version} is dated more than ten minutes ahead of this computer's clock; check the clock, and if it is right, the roster cannot be trusted`);
        const anchor = rosterAnchor;
        let adopted: { roster: SignedRoster; host: string; before?: SignedRoster; handoffs?: SignedRoster[] } | undefined, reanchored = false;
        if (anchor && incoming.body.version !== anchor.body.version + 1) {
          // Behind by more than one version: every roster in between is fetched and verified in order from the anchor
          // (roster-check.ts catchUpToRoster), never skipped on signatures alone; until then the bridge keeps its anchor.
          // A room link recorded for a re-anchor (REANCHOR_FILE, used once) since the last catch-up is judged at the next
          // pass, not a retry later.
          const until = pastHistory !== undefined && !agent.stateless && agent.dir && agent.reanchorPin(now()) ? readJson<{ until?: unknown } | undefined>(join(agent.dir, REANCHOR_FILE), undefined)?.until : undefined;
          const linkWaiting = typeof until === 'number' && until - REANCHOR_WAIT_MS > (rosterCatchUp?.at ?? 0);
          if (!rosterCatchUp || rosterCatchUp.version < incoming.body.version || now() - rosterCatchUp.at >= ROSTER_CATCH_UP_RETRY_MS || linkWaiting) {
            rosterCatchUp = { version: incoming.body.version, at: now() };
            const caught = await catchUpToRoster({
              roomId: agent.roomId, anchor, anchorHost: pinnedHost ?? anchor.body.host, target: incoming, entryChecks: rosterEntryChecks,
              fetch: async since => answerFields('roster-chain', { since }, await agent.command('roster-chain', { since })), now: clock,
            });
            if (caught.reached && caught.host) adopted = {
              roster: caught.reached,
              host: caught.host,
              ...(caught.before ? { before: caught.before } : {}),
              ...(caught.handoffs ? { handoffs: caught.handoffs } : {}),
            };
            else {
              trustNotice(`roster-behind:${anchor.body.version}:${incoming.body.version}:${caught.reason}`, `room roster could not be verified: this bridge holds version ${anchor.body.version}, the room service offers version ${incoming.body.version}, and ${caught.reason}; it keeps version ${anchor.body.version}`);
              // Only an answer in which the service says it no longer keeps the rosters in between (never a fetch that
              // failed, or a chain that just does not reach) can leave this bridge to a room link (judgePastHistory).
              if (caught.gone && !ahead) {
                const again = await reanchor(anchor, incoming, next);
                if (again) { adopted = again; reanchored = true; }
              }
            }
          }
        } else if (!anchor && lostAnchor && !pinnedHost) {
          trustNotice('roster-lost', LOST_ANCHOR_NOTICE);
        } else if (!anchor && floorLost) {
          trustNotice('roster-floor-lost', FLOOR_LOST_NOTICE);
        } else if (!anchor && incoming.body.by !== undefined) {
          const minVersion = Math.max(highestRosterVersion, 0);
          if (minVersion > 0 && incoming.body.version < minVersion) {
            trustNotice(`roster-bad:${incoming.body.version}:Roster rollback rejected`, `roster rejected: version ${incoming.body.version} < minVersion ${minVersion}`);
          } else if (!rosterCatchUp || rosterCatchUp.version < incoming.body.version || now() - rosterCatchUp.at >= ROSTER_CATCH_UP_RETRY_MS) {
            rosterCatchUp = { version: incoming.body.version, at: now() };
            const verifiedChain = await verifyAdminTipFromHostChain({
              roomId: agent.roomId,
              incoming,
              expectedHostPin: pinnedHost,
              entryChecks: rosterEntryChecks,
              fetch: async (since, opts) => {
                const payload = opts?.fromHost ? { since, fromHost: true } : { since };
                return answerFields('roster-chain', payload, await agent.command('roster-chain', payload));
              },
              now: clock,
            });
            if (!verifiedChain.ok) {
              trustNotice(`roster-bad:${incoming.body.version}:${verifiedChain.reason}`, `roster rejected: ${verifiedChain.reason}`);
            } else if (!await listsDevice(verifiedChain.roster, agent.roomId, identity.id, next.delegations)) {
              rosterUnlisted = true;
              trustNotice(`roster-unlisted:${incoming.body.version}`, `roster rejected: version ${incoming.body.version} does not list this bridge, which holds no roster for the room yet; it waits for the host's roster that lists it, trusting no device meanwhile`);
            } else {
              adopted = {
                roster: verifiedChain.roster,
                host: verifiedChain.host,
                ...(verifiedChain.before ? { before: verifiedChain.before } : {}),
                handoffs: verifiedChain.handoffs,
              };
            }
          }
        } else {
          const minVersion = Math.max(highestRosterVersion, anchor ? anchor.body.version + 1 : 0);
          const verified = await verifyRoster(incoming, {
            roomId: agent.roomId,
            expectedHostPin: pinnedHost,
            ...(anchor ? { previous: anchor } : {}),
            ...(minVersion > 0 ? { minVersion } : {}),
          });
          if (!verified.ok) trustNotice(`roster-bad:${incoming.body.version}:${verified.reason}`, `roster rejected: ${verified.reason}`);
          else if (!anchor && !await listsDevice(incoming, agent.roomId, identity.id, next.delegations)) {
            // A first roster must list this bridge: an old roster the service keeps serving would otherwise be its floor.
            rosterUnlisted = true;
            trustNotice(`roster-unlisted:${incoming.body.version}`, `roster rejected: version ${incoming.body.version} does not list this bridge, which holds no roster for the room yet; it waits for the host's roster that lists it, trusting no device meanwhile`);
          } else adopted = { roster: incoming, host: verified.hostDeviceId };
        }
        if (adopted && ahead) {
          if (!rosterAhead && rosterAnchor === anchor) {
            rosterAhead = incoming.body.version;
            holdChanged();
            saveHold();
          }
        } else if (adopted) {
          // Taken again past the service's history: a hold naming a version above it stays (adoptRoster settles the rest).
          const aheadBefore = rosterAhead;
          await adoptRoster(anchor, adopted);
          if (reanchored && aheadBefore !== undefined && aheadBefore > adopted.roster.body.version && rosterAnchor === adopted.roster && rosterAhead === undefined) {
            rosterAhead = aheadBefore;
            holdChanged();
            saveHold();
          }
        }
      }
    }
    await refreshTrust(next);
    if (rosterBehind && !rosterBehind.running) void catchUpToClaim();
    if (rosterStale()) trustNotice(`roster-stale:${rosterAnchor!.body.version}`, `room roster version ${rosterAnchor!.body.version} has not been renewed by the room's host for over ${Math.round(ROSTER_STALE_MS / 86_400_000)} days: this bridge sends nothing, opens no connection, grants no document keys and takes nothing new from other devices until a newer roster verifies (messages wait in the outbox); check this computer's connection, and if it lasts, the room's host device may be offline`);
    // A removal this host (or failover-eligible host device / eligible admin) asked for that the service ignores: its rosters leave the device out regardless (F7).
    // During an upgrade (a roster from before capabilities held) too: a removal only takes devices out.
    let removals: LocalRemoval[] = [];
    if (agent.person && rosterAnchor && isEligibleRosterPublisher(rosterAnchor.body, identity.id)) {
      try { removals = localRemovalsFor(agent.dir, identity.id); } catch (error) { if (!(error instanceof RemovalsUnreadable)) throw error; removalsUnreadable = error.message; }
    }
    for (const r of removals) {
      if (next.devices?.some(d => d.id === r.id)) trustNotice(`removal-ignored:${r.id}`, `the room service still lists device ${r.id.slice(0, 8)}, which this device asked it to remove: the room's rosters leave it out and name it as removed`);
    }
    // 2. Publish this device's ECDH key binding if missing or rotated on a relay-capable coordinator.
    const selfDev = next.devices?.find(d => d.id === identity.id);
    // The capability statement goes with it (src/browser/relay-crypto.ts, DeviceCapability); also advertise
    // `hostFailover: true` and `roomAdmins: true` once per key so rooms can engage multi-device host failover and Option 1 admins without looping against old servers.
    const keyShown = !!selfDev?.enc && selfDev.enc === identity.encPublicKey && selfDev.encVersion === identity.encVersion;
    const capKey = `${identity.encPublicKey}|${identity.encVersion}`;
    const capShown = keyShown && await agent.capabilityShown(selfDev);
    const needsFailoverFlag = capShown && selfDev?.hostFailover !== true && hostFailoverAskedFor !== capKey;
    const needsAdminsFlag = capShown && selfDev?.roomAdmins !== true && roomAdminsAskedFor !== capKey;
    if ((next.relayUrl || next.roster) && next.memberId && selfDev && (!capShown || needsFailoverFlag || needsAdminsFlag) && now() - lastEncPublishAt >= (keyShown && !needsFailoverFlag && !needsAdminsFlag ? 60_000 : 5_000)) {
      lastEncPublishAt = now();
      try {
        await agent.command('profile', { ...(await agent.encBinding()), hostFailover: true, roomAdmins: true });
        hostFailoverAskedFor = capKey;
        roomAdminsAskedFor = capKey;
      } catch (error) {
        log(`enc publish: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 2b. A person device certifies the admissions it made (LOCAL_AGENTS_FILE, LOCAL_ADMISSIONS_FILE).
    if (agent.person && next.memberId && verifiedRoster) await certifyLocalAdmissions(next);
    const removedIds = new Set(removals.map(r => r.id));
    const canFailoverHere = !!rosterAnchor
      && Boolean(canDeviceFailoverHost(rosterAnchor.body, identity.id))
      && roomSupportsHostFailover(next, identity.id, { removedIds });
    const adminsReady = !!rosterAnchor && roomSupportsAdmins(next, identity.id, { removedIds });
    const canAdminHere = !!rosterAnchor
      && rosterAnchor.body.host !== identity.id
      && !canFailoverHere
      && Boolean(canDeviceAdminRoster(rosterAnchor.body, identity.id))
      && adminsReady;
    // A setting or share asked for on this device's page is for the roster's host (or failover host / eligible admin) to sign.
    if (agent.person && rosterAnchor && rosterAnchor.body.host !== identity.id && !canFailoverHere && !canAdminHere) {
      wantedHistory(agent.dir, rosterAnchor, false);
      wantedShares(agent.dir, rosterAnchor, false);
    }
    // 3. When this device is an eligible host device, sign a host-signed monotonic SignedRoster on changes.
    // Single-host / legacy rooms adopt immediately and deliver in order; multi-device failover rooms publish via
    // CAS-first (`pendingCas`) so concurrent `409 stale-roster` races converge without local forks or ping-pong.
    if (agent.person && next.memberId && now() - lastRosterPublishAt >= 2_000) {
      // What the service serves, if it shows it holds one of them (holdsStep), and every roster before that, it has.
      for (let i = unpublished.length - 1; next.roster && i >= 0; i--) {
        if (!await holdsStep(next.roster, unpublished[i])) continue;
        keepUnpublished(unpublished.slice(i + 1));
        break;
      }
      // One kept before a restart and not adopted yet is adopted now, never signed again.
      for (const step of unpublished) if (rosterAnchor && step.body.version === rosterAnchor.body.version + 1) await adoptOwn(step, next);
      // Pick up any `roster-pending-cas.json` written by a concurrent `transferHostOnAgent` call in the same `agent.dir`
      // so `runBridge` can never sign a competing v+1 while a host transfer is in flight or awaiting confirmation.
      if (!pendingCas && !pendingCasLost) {
        try {
          const onDisk = agent.rosterPendingCas();
          if (onDisk) pendingCas = onDisk;
        } catch (error) {
          pendingCasLost = true;
          log(`saved pending CAS roster unreadable, so this bridge signs no roster: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Reconcile any persisted CAS candidate against the current anchor and served roster.
      if (pendingCas) {
        if (rosterAnchor && pendingCas.body.version <= rosterAnchor.body.version) {
          pendingCas = undefined; pendingCasStaleAt = 0; unpublishedTries = 0;
          try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
        } else if (rosterAnchor && pendingCas.body.version === rosterAnchor.body.version + 1 && pendingCas.body.prev !== await rosterHashOf(rosterAnchor)) {
          pendingCas = undefined; pendingCasStaleAt = 0; unpublishedTries = 0;
          try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
        } else if (next.roster && await holdsStep(next.roster, pendingCas)) {
          const confirmed = next.roster;
          const prevCandidate = pendingCas;
          pendingCas = undefined; pendingCasStaleAt = 0; unpublishedTries = 0; failoverWait = undefined;
          try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
          if (confirmed.body.version === prevCandidate.body.version + 1) await adoptOwn(prevCandidate, next);
          await adoptOwn(confirmed, next);
        }
      }
      const deliverPendingCas = async (candidate: SignedRoster) => {
        const currentAnchor = rosterAnchor;
        const prevHostMemberId = currentAnchor?.body.devices.find(d => d.id === currentAnchor.body.host)?.memberId;
        const nextHostEntry = candidate.body.devices.find(d => d.id === candidate.body.host);
        const isCrossMemberTransfer = Boolean(
          candidate.body.tv === 1
          && typeof candidate.transfer === 'string'
          && nextHostEntry
          && prevHostMemberId
          && nextHostEntry.memberId !== prevHostMemberId,
        );
        const isAdminsChange = !isCrossMemberTransfer && isSetAdminsCasCandidate(currentAnchor, candidate);
        let answer: RoomStatus | undefined;
        try {
          if (isCrossMemberTransfer) {
            const sent = {
              memberId: nextHostEntry!.memberId,
              roster: candidate,
              expectedPrevVersion: candidate.body.version - 1,
            };
            answer = answerFields('transfer-host', sent, await agent.command('transfer-host', sent)) as RoomStatus;
          } else if (isAdminsChange) {
            const sent = {
              adminIds: candidate.body.admins ?? [],
              roster: candidate,
              expectedPrevVersion: candidate.body.version - 1,
            };
            answer = answerFields('set-admins', sent, await agent.command('set-admins', sent)) as RoomStatus;
          } else {
            answer = answerFields('roster-publish', { roster: candidate }, await agent.command('roster-publish', { roster: candidate })) as RoomStatus;
          }
        } catch (error) {
          if (isStaleRosterError(error)) {
            pendingCasStaleAt = now();
            failoverWait = undefined;
            return;
          }
          if (isDefinitePreCommitRefusal(error)) {
            failoverWait = undefined;
            pendingCas = undefined;
            pendingCasStaleAt = 0;
            unpublishedTries = 0;
            try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
            log(`roster publish rejected: ${error instanceof Error ? error.message : String(error)}`);
            return;
          }
          unpublishedTries++;
          log(`roster publish: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (!await holdsStep(answer?.roster, candidate)) {
          unpublishedTries++;
          return;
        }
        failoverWait = undefined;
        pendingCas = undefined;
        pendingCasStaleAt = 0;
        unpublishedTries = 0;
        try { agent.recordRosterPendingCas(undefined); } catch { /* ignore */ }
        const confirmed = (answer?.roster as SignedRoster | undefined) ?? candidate;
        const adoptedNext = isCrossMemberTransfer
          ? { ...next, ownerId: nextHostEntry!.memberId }
          : isAdminsChange
            ? { ...next, ...(candidate.body.admins?.length ? { adminIds: candidate.body.admins } : { adminIds: undefined }) }
            : next;
        if (confirmed.body.version === candidate.body.version + 1) await adoptOwn(candidate, adoptedNext);
        await adoptOwn(confirmed, adoptedNext);
      };
      if (!unpublished.length && pendingCas) {
        if (!(pendingCasStaleAt > 0 && now() - pendingCasStaleAt < HOST_FAILOVER_ONLINE_DEBOUNCE_MS)) {
          lastRosterPublishAt = now();
          await deliverPendingCas(pendingCas);
        }
      } else {
        const anchorNow = rosterAnchor;
        const isFailoverClaim = !!anchorNow && anchorNow.body.host !== identity.id && canFailoverHere;
        const isAdminPublish = !!anchorNow && canAdminHere;
        const failoverReady = !!anchorNow && roomSupportsHostFailover(next, identity.id, { removedIds });
        const hasOtherAdmin = !!anchorNow && Boolean(anchorNow.body.admins?.length)
          && anchorNow.body.devices.some(d => d.id !== identity.id && Boolean(canDeviceAdminRoster(anchorNow.body, d.id)));
        const multiDeviceCas = !unpublished.length && !!rosterAnchor && (
          (failoverReady && (isFailoverClaim || hasOtherFailoverHost(rosterAnchor.body, identity.id)))
          || (adminsReady && (isAdminPublish || hasOtherAdmin))
        );
        const servedVersion = (next.roster as { body?: { version?: unknown } } | undefined)?.body?.version;
        const servedAheadNow = !!rosterAnchor && typeof servedVersion === 'number' && servedVersion > rosterAnchor.body.version;
        const hosting = rosterAnchor ? (rosterAnchor.body.host === identity.id || canFailoverHere || canAdminHere) : next.ownerId === next.memberId;
        if (hosting && selfDev?.enc && selfDev.encVersion && selfDev.encSig) {
          const canPublish = removalsUnreadable === undefined && pastHistory !== 'relink' && (rosterAnchor
            ? ((rosterAnchor.body.host === identity.id || ((canFailoverHere || canAdminHere) && pastHistory === undefined))
              && !rosterBehind && !rosterFork && !rosterAhead && !servedAheadNow)
            : !next.roster && !lostAnchor && !rosterUnlisted && (!pinnedHost || identity.id.startsWith(pinnedHost)) && roomCreatedHere(agent.dir));
          if (canPublish && (unpublishedLost || pendingCasLost || unpublished.length >= MAX_ROSTER_HISTORY)) {
            trustNotice(`roster-unsent-full:${unpublished.length}`, (unpublishedLost || pendingCasLost)
              ? 'this bridge signs no room roster: the rosters it signed that the room service has not taken yet cannot be read, so it cannot tell which versions it signed'
              : `the room service has not taken the last ${unpublished.length} rosters this bridge signed as the room's host: the other members have not received those changes, and this bridge signs no more until the service takes them`);
          } else if (canPublish) {
            if (rosterAnchor) settleLocalAdmissions(agent.dir, rosterAnchor, next);
            const anchor = rosterAnchor;
            let keptRosters: SignedRoster[] | undefined;
            try { keptRosters = agent.rosterHistory({ strict: true }); } catch { keptRosters = undefined; }
            const takesServiceTimes = !!anchor && !anchor.body.devices.some(d => d.admittedAt !== undefined);
            if (!keptRosters && takesServiceTimes) {
              trustNotice('roster-upgrade-history-unreadable', 'this bridge signs no room roster: the rosters it keeps cannot be read, and its next roster would take the room service\'s join times, which they bound');
            }
            const nonPrimary = isFailoverClaim || isAdminPublish;
            const prevHostDev = nonPrimary && anchor ? next.devices?.find(d => d.id === anchor.body.host) : undefined;
            const prevHostGone = nonPrimary && !!anchor && (
              !prevHostDev
              || (!isAdminPublish && removals.some(r => r.id === anchor.body.host))
              || next.formerDevices?.some(f => f.id === anchor.body.host)
            );
            const prevHostOnline = nonPrimary && !prevHostGone && !!prevHostDev?.session;
            const bridgeHistoryWanted = wantedHistory(agent.dir, anchor, true);
            const bridgeShareWanted = new Set([...wantedShares(agent.dir, anchor, true), ...admissionShares(agent.dir)]);
            const hasLocalHostAsk = bridgeHistoryWanted !== undefined
              || bridgeShareWanted.size > 0
              || (isAdminPublish && !!anchor && (
                removals.some(r => rosterKnown(anchor.body).some(d => d.id === r.id) || next.devices?.some(d => d.id === r.id))
                || [...readLocalAgents(agent.dir), ...readLocalAdmissions(agent.dir)].some(a =>
                  next.devices?.some(d => d.id === a.id && d.publicKey === a.publicKey)
                  && !rosterKnown(anchor.body).some(d => d.id === a.id))
              ));
            let deferredFailover = false;
            const refreshWindowMs = unpublished.length ? Infinity : isAdminPublish ? ROSTER_ADMIN_REFRESH_MS : ROSTER_REFRESH_MS;
            const built = !keptRosters && takesServiceTimes ? undefined : await buildNextHostRoster(next, identity.id, anchor, v => agent.sign(v), now(), refreshWindowMs, d => {
              const known = trust.get(d.id);
              if (known) return known.sign === d.publicKey ? { memberId: known.memberId, role: known.role, ...(known.operatorId ? { operatorId: known.operatorId } : {}) } : false;
              return localAdmissionBinding(agent.dir, d, next, anchor) ?? false;
            }, await agent.capability(), removals, unpublished.length > 0, trustedBefore, id => trust.get(id) ?? trustedMembers.get(id), keptRosters ?? [], bridgeHistoryWanted, bridgeShareWanted, () => new Set(admissionEarlierShares(agent.dir)), (() => {
              const kr = vfsEngine && vfsEngine.keyring.activeEpoch >= 1 ? vfsEngine.keyring : undefined;
              const base = {
                allowFailover: isFailoverClaim,
                asAdmin: isAdminPublish,
                ...(nonPrimary && anchor ? {
                  shouldDefer: () => {
                    if (!prevHostOnline || hasLocalHostAsk) {
                      failoverWait = undefined;
                      return false;
                    }
                    if (!failoverWait || failoverWait.version !== anchor.body.version) {
                      failoverWait = { version: anchor.body.version, since: now() };
                      deferredFailover = true;
                      return true;
                    }
                    if (now() - failoverWait.since < HOST_FAILOVER_ONLINE_DEBOUNCE_MS) {
                      deferredFailover = true;
                      return true;
                    }
                    return false;
                  },
                } : {}),
                prunedRemoved: prunedRemovedIds,
              };
              if (!kr) return base;
              const activeHolders = anchor ? anchor.body.devices.filter(d => d.id !== identity.id && deviceHasWorkspace(anchor, d.id)) : [];
              return {
                ...base,
                isRemovedTurned: (entry: RemovedRosterEntry) => kr.hasTurnedForRemoval(entry.id, entry.at) && (!entry.revoked || kr.hasRotatedRevoked(entry.id)),
                wasDeviceTurned: (id: string) => kr.hasRotatedRevoked(id) || kr.hasRotatedRetired(id),
                hasRemovalCutoff: (id: string) => !!kr.getRevocationCutoff(id) || (vfsEngine?.getCanvasRevocationCutoffs(id).length ?? 0) > 0,
                allHoldersInstalledRemoval: (entry: RemovedRosterEntry) => {
                  if (activeHolders.length === 0) return true;
                  const cutoffs = (vfsEngine?.getRevocationCutoffs(entry.id) ?? []).filter(c => !c.unheld);
                  const targetEpoch = cutoffs.length > 0 ? cutoffs[cutoffs.length - 1]!.epoch : kr.activeEpoch;
                  return activeHolders.every(d => {
                    const g = kr.getGrantedDevice(d.id);
                    return !!g && g.epoch >= targetEpoch && g.encVersion === (d.encVersion ?? 1);
                  });
                },
              };
            })());
            if (!built && !deferredFailover) failoverWait = undefined;
            // Never a second roster under a version this bridge signed: one kept, or one it accepted, holds it already.
            if (built && !unpublished.some(r => r.body.version >= built.body.version) && built.body.version > highestRosterVersion) {
              if (multiDeviceCas) {
                if (rosterAnchor === anchor) {
                  lastRosterPublishAt = now();
                  let kept = false;
                  try {
                    agent.recordRosterPendingCas(built);
                    pendingCas = built;
                    kept = true;
                  } catch (error) {
                    log(`roster not signed: the pending CAS roster could not be kept: ${error instanceof Error ? error.message : String(error)}`);
                  }
                  if (kept) await deliverPendingCas(built);
                }
              } else {
                lastRosterPublishAt = now();
                let kept = false;
                try {
                  agent.recordRosterUnpublished([...unpublished, built]);
                  unpublished = [...unpublished, built];
                  kept = true;
                } catch (error) {
                  log(`roster not signed: the rosters this bridge signed could not be kept: ${error instanceof Error ? error.message : String(error)}`);
                }
                if (kept) await adoptOwn(built, next);
              }
            }
          }
        }
        if (unpublished.length) {
          lastRosterPublishAt = now();
          await deliverUnpublished();
        }
      }
    }
    // 4. Start optional WSS+HTTPS relay client when advertised.
    if (!ended && options.relay !== false && next.relayUrl && next.memberId && !relayClient && now() >= relayDeniedUntil) {
      const userRelayOpts = options.relayOptions;
      try {
        relayClient = await agent.createRelayClient({
          ...userRelayOpts,
          relayUrl: next.relayUrl,
          session,
          rosterVersion: () => verifiedRoster?.body.version ?? 1,
          // Asked as each frame leaves: a device out of this bridge's trust since it was queued gets nothing, and while
          // the bridge is held (rosterHeld, an unreadable removals record included) nothing leaves; queued frames wait.
          mayReceive: id => { applyRemovalsNow(); return trust.admits(id); },
          held: () => { applyRemovalsNow(); return rosterHeld(); },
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
              transfers.relayReady();
              flush();
            } else if (state === 'disconnected') {
              transfers.relayClosed();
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
        // The runner ended while this was made: not started, so no device is served twice.
        if (ended) { relayClient.stop(); relayClient = undefined; return; }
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
        && setupAt - (firstOffer.get(`${id}:${p.session}`) ?? p.started) < connectingPollMs);
      // A service without the relay has no socket to push over: polling is all there is, at the rate it always had.
      const forced = forceStatusPoll;
      if (forced) {
        forceStatusPoll = false;
        pushed = undefined;
      }
      const due = forced || !status?.memberId || !status.relayUrl || failingSince !== undefined || connecting || passesSincePoll + 1 >= idlePollEvery
        || Date.now() - (polledAt ?? 0) >= IDLE_POLL_MS;
      if (!forced && live && pushed) {
        next = pushed; pushed = undefined; passesSincePoll = 0;
        polledAt = Date.now(); failingSince = undefined; failure = undefined; failureStatus = undefined; upgradeRequired = false; pollBackoff = 0;
        deniedSince = undefined;
      } else if (!forced && status && (live || !due)) {
        // Nothing new: the pass does its own work (outbox, peers, decisions) on what the room last said. Its signals were
        // handled already, as an idle poll would leave them out.
        next = { ...status, signals: [] }; passesSincePoll++;
      } else {
        passesSincePoll = 0;
        try { next = await answerWithin(agent.command('status', { session, epoch, cursor }), deadlines.poll, 'the room service'); }
        catch (error) {
          // An outage, a machine that woke before its network, a rejection: reported through the proof, never a reason to
          // replace this runner, which carries on and polls again (a closed room is handled below).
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
          if (!roomClosedAnswer(error)) {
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
      // Device records whose id is not their key's hash are dropped before anything uses the status.
      next = await screenStatus(next);
      // Everything after the poll shares one budget, so the next poll comes inside the service's presence window.
      const passEnds = Date.now() + deadlines.budget, left = (cap: number) => Math.max(0, Math.min(cap, passEnds - Date.now()));
      // A device the room no longer has, with no request of its own, after it was a member: someone removed this agent.
      // The proof says so, so the machine's daemon stops looking after a room that will never answer this device again.
      removedSince = next.memberId || next.request || !agent.members().memberId ? undefined : removedSince ?? Date.now();
      if (next.memberId && agent.person && !companionCodeForgotten) {
        // Admitted: the device code this device showed while it waited is done with.
        companionCodeForgotten = true;
        try { rmSync(join(agent.dir, COMPANION_CODE_FILE), { force: true }); } catch { /* Tried again after the next wait. */ }
      }
      if (!next.memberId) {
        // A person device's commands read where its request stands from here, not by polling. A companion's device code
        // is never the service's: the device keeps the one it made (person.ts COMPANION_CODE_FILE).
        if (agent.person) {
          keep(ADMISSION_FILE, next.request ? { state: next.request.state, kind: next.request.kind,
            ...(next.request.linkedMemberId ? { linkedMemberId: next.request.linkedMemberId } : {}),
            expiresAt: next.request.expiresAt, at: Date.now() } : { state: 'none', at: Date.now() });
          keepStatus(...await withTrust(next));
        }
        companionCodeForgotten = false;
        // Kept as the last status, so the next pass polls again instead of working on an admission this device lost.
        status = next;
        // "Replace agent": the operator handed this agent's place to another agent app, which has it now. This runner
        // does no more work for it: it skips every pass like any removed device, and stops the same way.
        const replaced = removedSince !== undefined && !!next.replaced;
        const waiting = next.request ? `waiting for admission (${next.request.state})`
          : replaced ? 'this agent’s place in the room was handed to another agent app' : 'not admitted to this room';
        if (waiting !== deniedLogged) { log(waiting); deniedLogged = waiting; }
        // Removed after having been a member, and still not back: nothing will change, so the runner exits instead of polling for good.
        if (removedSince !== undefined && Date.now() - removedSince >= deniedExitMs) {
          clearInterval(ticking); prove();
          log(`this device ${replaced ? 'was replaced by another agent app' : 'was removed from the room'} ${Math.round((Date.now() - removedSince) / 1000)} s ago and is not back: exiting`);
          await retireAll();
          throw new RunnerStopped(replaced ? 'This agent’s place in the room was handed to another agent app.' : 'This device was removed from the room.', 4);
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
          ...(next.settings.decisionRules ? { decisionRules: next.settings.decisionRules } : {}),
          agentAssignmentsWake: next.settings.agentAssignmentsWake,
          // The verified roster's, never the room service's copy (src/browser/state-boundary.ts).
          historyForNewcomers: historyForNewcomers(verifiedRoster),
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
      keepRules(rules);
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
                const serversForPeer = peer.directOnly && !needsTurnFor(id)
                  ? expanded.filter(s => !isTurnUrl(s.urls))
                  : expanded;
                peer.pc.setConfiguration({ iceServers: serversForPeer, ...policy() });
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
      // The host, this bridge's own member, and each member's role and operator: the roster's once there is one.
      const view = rosterMemberView({ memberId: next.memberId, ownerId: next.ownerId, members: next.members || [] }, trust, identity.id);
      const membersForDisk = view.members ?? [];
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
        memberId: view.memberId ?? next.memberId,
        // The host as the verified roster names it (rosterMemberView); the service's ownerId only without one.
        ...(view.ownerId ? { ownerId: view.ownerId } : {}),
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
          // Whether it is in the room now (never its session): a person device's page shows it, and an agent's
          // `attachments` and `attachment` say from it whether a file's holder can serve it.
          online: !!d.session,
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
      // With a verified roster (or a host pin waiting for one) only devices this bridge trusts get a peer.
      const reachable = devices.filter(d => d.session && trust.admits(d.id));
      // Held (rosterHeld): no connection is offered or answered.
      const available = rosterHeld() ? [] : reachable;
      // Alone in the room: no device can send history, so there is nothing to wait for before a watcher starts from now.
      // Without this, a watcher whose operator closed the browser waited for a channel that would never open.
      if (reachable.length === 0) syncedAt ??= Date.now();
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
        const directTimedOut = !!peer.directOnly && !peer.openedOnce && hasTurnServers(iceServers) && (
          at - peer.started >= directFallbackMs ||
          peer.pc.iceConnectionState === 'failed' ||
          peer.pc.connectionState === 'failed'
        );
        if (directTimedOut) {
          turnNeededDevices.add(id);
          void retire(id, peer);
          continue;
        }
        if (!device || !trust.admits(id) || rosterHeldHard() || sessionChanged || (!device.session && !liveOpen) || staleIceDisconnected || healthOf(peer, at) === 'drop') {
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
          const peer = makePeer(device, signal.description.sdp);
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
      for (const [peerId, peer] of peers) { peer.queue?.pump(); resyncDue(peerId, peer); }
      for (const id of quotaDrops.due()) requestSync(id);
      flushHistoryRetries();
      flushVfsSync();
      transfers.tick(); fetchWanted();
      if (agent.person) keepStatus(...await withTrust(next));
      if (!agent.stateless && Date.now() - lastVfsSweepAt > 30_000) {
        sweepStaleVfsRpcReplies(agent.dir, VFS_RPC_STALE_MAX_AGE_MS, now);
        lastVfsSweepAt = Date.now();
      }
      if (Date.now() - pruned > 60_000) { prune(); pruned = Date.now(); }
    } catch (error) {
      // Stopping on purpose (removed): not a failed pass to retry.
      if (error instanceof RunnerStopped) throw error;
      // 410 room-closed: the host closed the room or the service removed it. Nothing will change, so stop instead of retrying.
      // A waiting listen reads the marker and returns at once instead of waiting out its timer.
      const statusCode = (error as { status?: number }).status;
      const errorCode = (error as { code?: string }).code;
      if (roomClosedAnswer(error)) {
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
        const hint = message.includes('@wormdb/meshrooms') ? '' : ' Upgrade with: bun x @wormdb/meshrooms@latest';
        log(`upgrade required (HTTP 426): ${message}${hint}`);
      } else {
        pollBackoff = statusCode === 429 ? nextPollBackoff(pollBackoff, (error as { retryAfterMs?: number }).retryAfterMs)
          : stalledTransport(error) ? nextPollBackoff(pollBackoff, undefined, undefined, STALL_POLL_BACKOFF_MAX_MS) : 0;
        log(`status: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    transcript.releaseIdle();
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
/** How often `listenBrowser` polls the room folder for new messages, tasks, decisions or runner state. */
export const LISTEN_POLL_MS = 500;
/** Timing knobs for `listenBrowser` and `runnerTrouble` (production defaults; tests may override and restore). */
export const LISTEN_TIMING = { readmitGraceMs: 60_000, pollMs: LISTEN_POLL_MS, firstListenGraceMs: FIRST_LISTEN_GRACE_MS, runnerGoneMs: RUNNER_GONE_MS };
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

/** An ask made this shortly before an agent joined still reaches it: its author's clock may be behind the host's. */
const EARLIER_CLOCK_SLACK_MS = 5 * 60_000;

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
  // Repeated every half second by listen and every second by the watcher: the history is parsed and built again only when it changed.
  const view = agent.view(() => agent.listenMessages(), true); if (!view.memberId) return undefined;
  const woke = evaluateWake(view, view.memberId, after, boardAfter);
  // Decisions asking for this agent's advice, and its own decisions that resolved (wake on consensus).
  const ops = agent.decisionOps(), decisionCursor = agent.decisionCursor(ops);
  // An ask wakes the agent under the same author rules as a message: in humans-first rooms, only a person's.
  // What the host shared of the room from before this agent joined is no news either (earlierBefore), give or take the clocks.
  const joined = agent.earlierBefore(), news = joined === undefined ? 0 : joined - EARLIER_CLOCK_SLACK_MS;
  const since = (seq: number) => decisionWakes(ops.map(p => p.body), agent.members(), view.memberId!, ops.filter(p => p.seq > seq && p.body.at >= news).map(p => p.body), creator => authorWakes(view, view.memberId!, creator));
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
  const known = saved?.after !== undefined && storedCursorIndex(agent.listenMessages(), saved.after) >= 0;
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

/**
 * What a plain `listen` would hand the agent right now. `skipped`, under a wake policy only: what that listen would
 * return that the policy doesn't wake for (it stays for the agent's next listen).
 */
export type PeekResult = { admitted: boolean; work: boolean; state: 'history' | 'addressed' | 'waiting'; addressed: string[]; tasks: string[]; decisions: string[];
  skipped?: { addressed: string[]; tasks: string[]; decisions: string[] } };
/**
 * Whether a plain `listen` would return work for this agent now, under exactly listen's rules and saved cursors, without
 * consuming it: no cursor is saved and no activity recorded, so the listen that follows still returns the same work.
 * Work means messages that address the agent, assignments, or decisions; a first listen's history counts only when it
 * holds some of those. The watcher calls this to decide whether to wake the agent's harness.
 *
 * With the binding's wake policy (`wakeOn`, see wake-policy.ts), `work` and the lists hold only what the policy wakes
 * for; the rest is under `skipped`, and nothing is consumed either way. Without one, it is everything, as always.
 */
export function peekWork(agent: BrowserAgent, wakeOn?: unknown): PeekResult {
  const snapshot = listenSnapshot(agent, listenPlan(agent).plan, false);
  if (!snapshot) return { admitted: false, work: false, state: 'waiting', addressed: [], tasks: [], decisions: [] };
  const { result, wakes, view } = snapshot;
  const all = { addressed: result.addressed, tasks: result.tasks.map(t => t.id), decisions: [...wakes.asked, ...wakes.resolved, ...wakes.withdrawn].map(d => d.id) };
  const kept: typeof all & { skipped?: PeekResult['skipped'] } = wakeOn === undefined ? all : applyWakePolicy(wakePolicyOf(wakeOn), view, view.memberId!,
    { addressed: all.addressed, messages: result.messages, tasks: all.tasks, asked: wakes.asked, outcomes: [...wakes.resolved, ...wakes.withdrawn].map(d => d.id) });
  const left = kept.skipped, skipped = left && (left.addressed.length || left.tasks.length || left.decisions.length) ? { skipped: left } : {};
  const work = result.state !== 'waiting' && (kept.addressed.length > 0 || kept.tasks.length > 0 || kept.decisions.length > 0);
  return { admitted: true, work, state: result.state, addressed: kept.addressed, tasks: kept.tasks, decisions: kept.decisions, ...skipped };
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
  restartRunner?: () => Promise<void>, aborted?: () => boolean) {
  const started = Date.now(), deadline = started + seconds * 1000, historyBy = started + Math.min(seconds * 1000, LISTEN_TIMING.firstListenGraceMs);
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
    // Stopped from outside (a served listen whose client is gone): ends as a timeout that consumed nothing.
    if (aborted?.()) return unchanged('timeout');
    if (!snapshot) {
      // The timeout keeps the cursors as they were. Without a decision cursor to keep (none given, no snapshot seen),
      // one would read as 0, so that listen waits on, within the grace. A stopped runner is handled below, as always.
      if (Date.now() >= deadline && (last || decisionsAfter !== undefined)) return unchanged('timeout');
    } else {
      const { view, result, wakes: decisionWakeResult, decided, decisionCursor } = snapshot;
      if (result.state !== 'waiting') {
        // History without anything for this agent is catching up, not work.
        if (result.addressed.length || result.tasks.length || decided) agent.recordActivity('working', { messages: result.addressed.slice(-8), tasks: result.tasks.map(t => t.id).slice(-8) });
        else agent.recordActivity('idle');
        // Messages that went to every agent: one of them answers, the first to claim it.
        const toClaim = result.addressed.filter(id => result.messages.some(m => m.id === id && (!view.memberId || wakes(view, m, view.memberId)) && needsClaim(view, m)));
        const curation = agent.topicCurationState();
        const { activeRoles, rolePolicy } = agent.rolePolicySummary();
        const enrichedMessages = result.messages.map(m => annotateMessageTopic(curation, m));
        const enrichedTasks = result.tasks.map(t => annotateTaskTopic(curation, t));
        return { roomId: agent.roomId, participantId: view.memberId, floor: view.floor, historyForNewcomers: view.historyForNewcomers, activeRoles, rolePolicy, ...result, messages: enrichedMessages, tasks: enrichedTasks, decisionCursor,
          ...(toClaim.length ? { claim: { messages: toClaim, note: CLAIM_NOTE } } : {}),
          ...(decided ? { decisions: { asked: decisionWakeResult.asked.map(d => describeDecision(agent, d, curation)), resolved: decisionWakeResult.resolved.map(d => describeDecision(agent, d, curation)),
            ...(decisionWakeResult.withdrawn.length ? { withdrawn: decisionWakeResult.withdrawn.map(d => describeDecision(agent, d, curation)) } : {}) } } : {}) };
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
    await Bun.sleep(LISTEN_TIMING.pollMs);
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
  flags: { after?: string; boardAfter?: number; decisionsAfter?: number; fromStart?: boolean; restartRunner?: () => Promise<void>; aborted?: () => boolean } = {}) {
  const { plan, saved } = listenPlan(agent, flags);
  const result = await listenBrowser(agent, plan.after, seconds, plan.boardAfter, plan.decisionsAfter, plan.outcomesAfter, plan.history, flags.restartRunner, flags.aborted);
  // Stopped meanwhile: nobody will see what it read, so it stays for the next listen (no cursor saved, nothing consumed).
  if (flags.aborted?.()) return result;
  // HARD NON-WAKING INVARIANT: VFS changes NEVER wake `listen`; they are only piggybacked via
  // ephemeral RPC once `listen` is already returning (`addressed` or `history`).
  const prevVfsCursor = flags.fromStart ? 0 : (saved?.vfsAfter ?? 0);
  let vfsFeed: VfsChangesReplyData | undefined;
  if (result.state === 'addressed' || result.state === 'history') {
    vfsFeed = await fetchPassiveVfsChanges(agent, prevVfsCursor);
    // Re-check after awaiting passive VFS fetch: if aborted meanwhile, never advance the cursor or consume work.
    if (flags.aborted?.()) return result;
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
  if (flags.aborted?.()) return result;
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
  const target = resolveClaimTarget(view, messageId, view.memberId);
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
export function sendThreadFields(id: string, replyTo: string | undefined, thread: SendThread = {}, replyTargetThreadId?: string): { threadId?: string; surface?: string; topicTag?: string } {
  const topicTag = thread.topicTag;
  if (topicTag !== undefined && !isValidTopicTag(topicTag)) {
    throw new Error('Use --topic with up to 3 slash-separated segments of 1–32 chars (a-z, 0-9, and -; starting with a-z or 0-9), max 80 chars, like beta/launch.');
  }
  const inheritedThreadId = thread.threadId ?? replyTargetThreadId;
  if (!thread.surface && !inheritedThreadId) return topicTag !== undefined ? { topicTag } : {};
  const threadId = inheritedThreadId ?? (replyTo ? `message:${replyTo}` : undefined);
  if (!threadId) throw new Error('An outcome or a needs-human message belongs to the work it answers: pass --reply-to with the message that asked for it, or --thread.');
  const fields = { threadId, ...(thread.surface ? { surface: thread.surface } : {}) };
  if (!validateThreadFields({ id, ...fields })) throw new Error('Use --thread with message:<message id>, task:<task id> or decision:<creator id>:<decision id>, never this message itself.');
  return { ...fields, ...(topicTag !== undefined ? { topicTag } : {}) };
}

/** Refuses a file too large to attach, by its size, before it is read. */
export function attachmentSize(name: string, size: number) {
  if (size > MAX_ATTACHMENT_BYTES) throw new Error(`${name} is ${Math.ceil(size / 1024 / 1024)} MB; attach files of 10 MB or less.`);
}
/**
 * A file to attach: its path, read here; or (a wake's, see wakeFile) its name and `read`, which reads it once and only
 * when a new message needs its bytes, so a retry of a message already queued or sent reads nothing; or its name and
 * the bytes already read.
 */
export type SendFile = string | { name: string; bytes: Uint8Array } | { name: string; read: () => Uint8Array };
type SendContents = { attachments?: AttachmentRef[]; card?: unknown };
function deliveredFiles(body: SendContents) {
  const attachments = body.attachments, card = messageCard(body.card, attachments);
  return { ...(attachments?.length ? { attachments } : {}), ...(card ? { card } : {}) };
}
function ownSend(agent: BrowserAgent, id: string) {
  const me = agent.deviceId();
  return me === undefined ? undefined : agent.messages().find(m => m.packet.body.id === id && m.packet.body.deviceId === me);
}
/** Find an existing send before reading input. Its caller starts waiting after the normal runner check. */
export function findBrowserSend(agent: BrowserAgent, id: string) {
  const outbox = join(agent.dir, 'outbox'), stored = ownSend(agent, id);
  const attempt = !stored && existsSync(outbox) ? readdirSync(outbox).find(file => file.endsWith(`-${id}.json`)) : undefined;
  if (!stored && attempt === undefined) return undefined;
  if (!agent.view().memberId) throw new Error('This agent is not admitted to the browser room yet.');
  const queued = attempt === undefined ? {} : readJson<SendContents>(join(outbox, attempt), {});
  return () => {
    if (agent.activity()?.state === 'working') agent.touchActivity();
    return waitForBrowserSend(agent, id, attempt, queued);
  };
}

async function waitForBrowserSend(agent: BrowserAgent, id: string, attempt: string | undefined, queued: SendContents) {
  const outbox = join(agent.dir, 'outbox');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    // The runner dropped it (another agent claimed what it replies to): say why, rather than that it is still queued.
    // Read, not taken, and under this attempt's own name: every caller that joined this attempt (a retry while it was
    // queued) gets the same answer, also when a new attempt under the id has started since.
    const note = attempt === undefined ? undefined : attemptNote(attempt);
    let dropped = note === undefined ? undefined : readDropped(outbox, note);
    // A runner from before attempt notes (still owned by the daemon or a wake during an upgrade) notes a drop only
    // under the request id. Once this attempt's entry is gone, its refusal is either the note a later retry moved
    // aside (read before any stored receipt, as that retry may already have succeeded) or, when no message of this
    // device under the id is stored yet, the request-wide note.
    if (dropped === undefined && note !== undefined && !existsSync(join(outbox, attempt!))) dropped = legacyDropped(outbox, id, attempt!, Boolean(ownSend(agent, id)));
    if (dropped) {
      // Another agent answers it: not a failure. Anything else the runner noted is.
      let verdict: ClaimVerdict | undefined;
      try { const parsed = JSON.parse(dropped); if (typeof parsed?.reason === 'string' && typeof parsed.answeredBy === 'string') verdict = parsed; } catch { /* a plain reason */ }
      if (verdict) return notSent(id, verdict);
      throw new Error(dropped);
    }
    const stored = ownSend(agent, id);
    if (stored && stored.receipts.length) return { messageId: id, status: 'stored-remotely', devices: stored.receipts.length, ...deliveredFiles(stored.packet.body) };
    await Bun.sleep(300);
  }
  const stored = ownSend(agent, id);
  return stored ? { messageId: id, status: 'queued-for-peers', ...deliveredFiles(stored.packet.body) }
    : { messageId: id, status: 'queued-for-bridge', ...deliveredFiles(queued) };
}

export async function sendBrowser(agent: BrowserAgent, text: string, replyTo: string | undefined, requestId: string, attach: SendFile[] = [], thread: SendThread & { card?: CardDraft } = {}, now: () => number = Date.now) {
  const { card } = thread;
  if (card && !text.trim()) throw new Error(CARD_NEEDS_TEXT);
  const view = agent.view(); if (!view.memberId) throw new Error('This agent is not admitted to the browser room yet.');
  const replyTarget = replyTo ? resolveMessageById(view.messages, replyTo) : undefined;
  const threadFields = sendThreadFields(requestId, replyTo, thread, replyTarget?.threadId);
  if ((!text.trim() && !attach.length) || text.length > 4000) throw new Error('Write a message of up to 4,000 characters.');
  if (attach.length + (card ? 1 : 0) > MAX_MESSAGE_ATTACHMENTS) throw new Error(card ? `Attach up to ${MAX_MESSAGE_ATTACHMENTS - 1} files besides the card.` : `Attach up to ${MAX_MESSAGE_ATTACHMENTS} files per message.`);
  if (replyTo && !replyTarget) throw new Error('The reply target is not in this browser room.');
  const id = requestId, outbox = join(agent.dir, 'outbox');
  const resumed = findBrowserSend(agent, id);
  if (resumed) return resumed();
  // A message that went to every agent is answered by the one that claims it first. The runner claims it before it
  // signs the reply, and drops the reply when another agent got there first; refuse here at once when this device
  // already knows that.
  const target = replyTo ? resolveClaimTarget(view, replyTo, view.memberId) : undefined;
  if (!agent.person && target && heldByAnother(view, target, view.memberId)) return notSent(id, answeredElsewhere(memberName(view, takenBy(view, target)!)));
  if (!agent.person && !mayAgentSpeak(view, view.memberId, replyTo, text, true)) throw new Error(speakRefusal(view.floor));
  if (agent.activity()?.state === 'working') agent.touchActivity();
  let sentCard: ReturnType<typeof messageCard>;
  const cardFile = card ? readCardFile(card) : undefined;
  const files = attach.map(file => {
    if (typeof file !== 'string') {
      const bytes = 'read' in file ? file.read() : file.bytes;
      attachmentSize(file.name, bytes.length); return { name: file.name, bytes };
    }
    attachmentSize(basename(file), statSync(file).size);
    return { name: basename(file), bytes: new Uint8Array(readFileSync(file)) };
  });
  // The card's file goes first, as text/plain like any HTML file: there is no card attachment type.
  if (cardFile) files.unshift(cardFile);
  const refs = await Promise.all(files.map(({ name, bytes }) => attachmentRef(bytes, name)));
  if (card) {
    const problem = cardFallbackProblem(text, refs);
    if (problem) throw new Error(problem);
    sentCard = messageCard({ attachment: refs[0]!.id, title: card.title, frame: card.frame, ...(card.height !== undefined ? { height: card.height } : {}) }, refs);
    if (!sentCard) throw new Error('This card cannot be sent: its file, title, frame or height is not valid.');
  }
  // Stored before the message is queued, so `run` can serve each file as soon as a peer asks.
  for (const { bytes } of files) agent.files.add(bytes);
  // What the runner noted about an earlier try under this id is about that try: this one waits for its own outcome.
  // A runner from before attempt notes left it only under the request id: it is moved to that earlier attempt's own
  // note name (recorded on disk in `<id>.attempt.dropped`), and the new attempt's timestamp is kept strictly above it
  // across separate CLI processes even if the wall clock moved backward.
  const at = nextAttemptAt(outbox, id, now);
  supersedeDropped(outbox, id, at);
  recordAttempt(outbox, id, at);
  const attempt = `${at}-${id}.json`;
  writeJson(join(outbox, attempt), { id, text: text.trim(), ...(replyTo ? { replyTo } : {}), ...threadFields, ...(refs.length ? { attachments: refs } : {}), ...(sentCard ? { card: sentCard } : {}) });
  return waitForBrowserSend(agent, id, attempt, { attachments: refs, card: sentCard });
}

/**
 * Whether this agent's runner can fetch and serve files now, by its proof of life (RUNNER_ALIVE): 'down' (none, an old
 * one, a process that is gone, or a loop that is stuck), 'service' (it runs, but the room service hasn't answered it
 * since `failingSince`), 'connecting' (it has not yet opened a channel to another device, nor heard that none is
 * online), or 'up'. Only the runner talks to other devices, so files come and go only while it is 'up'.
 */
export type BridgeLink = 'up' | 'connecting' | 'service' | 'down';
export function bridgeLink(agent: BrowserAgent, now = Date.now()): BridgeLink {
  if (agent.stateless || !agent.dir || runnerTrouble(agent, 0, now)) return 'down';
  const proof = readJson<{ syncedAt?: unknown } | undefined>(join(agent.dir, RUNNER_ALIVE), undefined);
  if (serviceSilence(proof)) return 'service';
  return typeof proof?.syncedAt === 'number' ? 'up' : 'connecting';
}

/** How a message's sender is named once they left the room, as `listen` names them. */
const FORMER_MEMBER = 'Former member';
/**
 * The device known to hold a message's files: the one that sent it, which keeps them (within the room's cap) and serves
 * them while its runner or page is connected. Members who fetched a file may serve it too, but nothing says who they are.
 * `inRoom`: that device is still in the room. `online`: it is in the room now, as this agent's runner last heard; null
 * when that isn't known (this runner is down, or a runner that didn't record it wrote the folder). This device is online
 * only while its own runner reaches the room service.
 */
export type AttachmentHolder = { memberId: string; name: string; role: 'human' | 'agent'; deviceId: string; self: boolean; inRoom: boolean; online: boolean | null };
function attachmentHolder(agent: BrowserAgent, body: MessageBody, link: BridgeLink, roster = agent.members(), me = agent.deviceId()): AttachmentHolder {
  const member = roster.members.find(m => m.id === body.memberId), device = roster.devices.find(d => d.id === body.deviceId);
  const self = !!me && body.deviceId === me;
  const inRoom = self || (!!member && !!device && device.memberId === body.memberId);
  const online = self ? link === 'up' || link === 'connecting'
    : !inRoom ? false
      : link === 'down' || typeof device?.online !== 'boolean' ? null : device.online;
  return { memberId: body.memberId, name: member?.name ?? FORMER_MEMBER, role: member?.role === 'agent' ? 'agent' : 'human', deviceId: body.deviceId, self, inRoom, online };
}

const DAEMON_HINT = "Start this machine's daemon, which keeps the bridge running between commands: `daemon start` (`daemon install` also starts it at every login, where the machine has a service manager).";

/**
 * Why `attachment` got no copy of a file within its wait, and what to do next, as far as this device can tell: its own
 * runner first (nothing is fetched while it is down, unreachable or still connecting), then the device that sent the file.
 * `code` lets a caller branch on it (the CLI prints it with the message).
 */
export function attachmentUnavailable(input: { roomId: string; link: BridgeLink; holder?: AttachmentHolder }): Error & { code: string } {
  const { link, holder } = input, who = holder?.self ? 'this agent' : holder ? holder.name : 'its sender';
  const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
  if (link === 'down') return fail('ATTACHMENT_BRIDGE_NOT_RUNNING', `This agent's bridge is not running, so nothing could fetch the file (and other members can't fetch the files this agent sent). ${DAEMON_HINT} Then retry.`);
  if (link === 'service') return fail('ATTACHMENT_ROOM_SERVICE_UNREACHABLE', "This agent's bridge runs, but the room service has not answered it lately, so it can't reach the device holding the file. Retry once `status` no longer reports `roomService`.");
  if (holder?.self) return fail('ATTACHMENT_NOT_KEPT', 'This agent sent this file, but this device no longer keeps a copy (only the newest files are kept, up to the room\'s limit), and no connected member offered one. Retry when a member who saved it is online.');
  if (holder && !holder.inRoom) return fail('ATTACHMENT_HOLDER_GONE', `${holder.name === FORMER_MEMBER ? 'The member who sent this file' : who} is no longer in the room, so only a member who saved a copy can serve it, and no connected one offered it. Retry when such a member is online.`);
  if (holder?.online === false) {
    return fail('ATTACHMENT_HOLDER_OFFLINE', `${who}'s device that sent this file is offline, and no other connected device offered a copy. Retry when ${who} is online again`
      + (holder.role === 'agent' ? ` (an agent stays online while its operator's daemon runs: ask ${who}'s operator to run \`daemon start\`)` : '')
      + `; \`attachments --room ${input.roomId}\` shows who is online.`);
  }
  if (link === 'connecting') return fail('ATTACHMENT_BRIDGE_CONNECTING', `This agent's bridge has not connected to the room's other devices yet; it has just started. Retry in a moment. ${DAEMON_HINT}`);
  if (holder?.online) return fail('ATTACHMENT_HOLDER_NOT_SENDING', `${who}'s device is online but sent no copy within the wait: a connection to it isn't open yet, or it no longer keeps the file. Retry with a longer --wait-seconds; if that fails too, ${who} may need to reopen the room or restart their bridge.`);
  return fail('ATTACHMENT_UNAVAILABLE', `No connected device has this file right now. Retry when ${who} or another member who has it is online.`);
}

/**
 * `attachments`: the files shared in the room, oldest first (with `limit`, the newest that many), each with the message
 * that carries it, the device that holds it and whether that device is online, and whether this device keeps a copy
 * (`local`; `attachment` checks it against the signed hash before saving). Read-only: it reads what the runner saved and
 * starts nothing. `kind` narrows it to images or other files, by declared type, as `listen` labels them.
 */
export function attachmentsBrowser(agent: BrowserAgent, options: { kind?: 'image' | 'file'; limit?: number } = {}, now = Date.now()) {
  const link = bridgeLink(agent, now), roster = agent.members(), me = agent.deviceId();
  const stored = agent.messages(), shared = (id: string) => stored.filter(m => m.packet.body.id === id).length > 1;
  const all = stored.filter(m => !isRetracted(m)).flatMap(({ packet: { body } }) => {
    const holder = body.attachments?.length ? attachmentHolder(agent, body, link, roster, me) : undefined;
    // An id more than one stored message has names none of them alone: `messageKey` is what `attachment --message` takes then.
    const key = body.attachments?.length && shared(body.id) ? { messageKey: messageKey(body.deviceId, body.id) } : {};
    return (body.attachments ?? []).map(ref => {
      const kind = IMAGE_TYPES.includes(ref.type) ? 'image' as const : 'file' as const;
      let local = false;
      try { local = lstatSync(agent.files.path(ref.sha256)).isFile(); } catch { /* Not here. */ }
      return { messageId: body.id, ...key, attachmentId: ref.id, name: ref.name, type: ref.type, kind, size: ref.size,
        ...(ref.width ? { width: ref.width, height: ref.height } : {}), sentAt: safeIso(body.at), holder: holder!, local };
    });
  }).filter(item => !options.kind || item.kind === options.kind);
  const attachments = options.limit === undefined ? all : all.slice(-options.limit);
  const note = link === 'down' ? `This agent's bridge is not running, so whether other devices are online is not known, and nothing can be fetched or served. ${DAEMON_HINT}`
    : link === 'service' ? "The room service has not answered this agent's bridge lately, so who is online may be out of date."
      : undefined;
  return { roomId: agent.roomId, bridge: link, total: all.length, attachments, ...(note ? { note } : {}) };
}

/**
 * A storage failure (no space, over quota, a read-only or unwritable folder, an I/O error) while a wake saves a file:
 * told as the system's own error, so it can be fixed (space freed, permissions mended) without removing a folder
 * that is fine. Undefined for anything else, which a wake's save refuses in its own words.
 */
const STORAGE_ERRORS = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY', 'EIO', 'EFBIG', 'EMFILE', 'ENFILE', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);
function storageError(error: unknown, dir: string) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (!(error instanceof Error) || !code || !STORAGE_ERRORS.has(code)) return undefined;
  const unsupported = code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'EXDEV';
  const hint = unsupported
    ? 'that folder\'s file system cannot place downloads safely without following links.'
    : code === 'EBUSY'
      ? 'another process is holding a file there; close whatever holds it, then retry.'
      : 'free some space or fix the folder\'s permissions, then retry.';
  return Object.assign(new Error(`The attachment could not be saved in ${dir}: ${error.message}. Nothing was saved; ${hint}`), { code, cause: error });
}

/**
 * A wake's `downloads` folder, made if it is missing: a real folder (never a link, never followed) directly in the wake
 * folder, which is itself a folder, the same one by device and file number on both sides of that look. Returns both
 * folders' identities, which wakeSave holds them to while it creates the file.
 */
export function wakeDownloads(wake: string) {
  const root = resolve(wake), dir = join(root, 'downloads');
  const refuse = () => new Error(`During a wake, attachments are saved in ${dir}, which must be a folder in the wake folder itself, not a link: remove whatever else is at that name.`);
  const folder = (path: string) => { const at = lstatSync(path, { bigint: true }); if (!at.isDirectory()) throw refuse(); return { dev: at.dev, ino: at.ino }; };
  try {
    const wakeId = folder(root);
    // Never recursive: that would take a link to a folder at the name for the folder.
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const downloadsId = folder(dir), again = folder(root);
    if (again.dev !== wakeId.dev || again.ino !== wakeId.ino || downloadsId.dev !== wakeId.dev) throw refuse();
    return { root, dir, wakeId, downloadsId, refuse };
  } catch (error) {
    const storage = storageError(error, dir);
    if (storage) throw storage;
    if (error instanceof Error && 'syscall' in error) throw refuse();
    throw error;
  }
}

/**
 * Runs `step` with the process's working folder moved into `dir`, but only once that working folder is the folder `id`
 * names (device and file number): a name `step` uses relative to it is then looked up in that folder itself, whatever
 * the path `dir` comes to name meanwhile, as openat with a folder handle would (Node has none). A path's folders can
 * be swapped for links between any two looks at them; the working folder cannot be. `step` is synchronous, so no
 * other code of this process runs while the working folder is moved, and it is put back before this returns.
 * Returns undefined, without running `step`, when `dir` is not that folder.
 */
export function inFolder<T>(dir: string, id: { dev: bigint; ino: bigint }, step: () => T): T | undefined {
  const back = process.cwd();
  process.chdir(dir);
  try {
    const here = lstatSync('.', { bigint: true });
    if (!here.isDirectory() || here.dev !== id.dev || here.ino !== id.ino) return undefined;
    return step();
  } finally { process.chdir(back); }
}

/**
 * Saves `bytes` under `name` (or `stem-2.ext`, ...) in a wake's `downloads` folder, never replacing anything and never
 * writing through a link: the bytes are written once to a fresh staging file inside `downloads` itself (inFolder,
 * O_CREAT | O_EXCL | O_NOFOLLOW) and placed at the chosen name with `linkSync` — on Windows `O_NOFOLLOW` is absent and
 * `O_CREAT | O_EXCL` follows a dangling link at the name, creating its target outside the wake, whereas `lstatSync` +
 * `linkSync` never follows or creates a link's target. When atomic placement (`link`) fails, existing files are left
 * untouched and the storage error is reported instead of falling back to direct creation. The wake folder and
 * `downloads` must be the same folders by device and file number before the create and after the file is in place,
 * with the name still the file created; otherwise what was created is removed (while the name is still it) and nothing
 * is saved.
 */
export function wakeSave(
  wake: string,
  name: string,
  bytes: Uint8Array,
  ops: ((existingPath: string, newPath: string) => void) | {
    link?: (existingPath: string, newPath: string) => void;
    unlink?: (path: string) => void;
    inspect?: (path: string) => BigIntStats;
  } = {},
) {
  const link = typeof ops === 'function' ? ops : (ops.link ?? linkSync);
  const unlink = typeof ops === 'function' ? unlinkSync : (ops.unlink ?? unlinkSync);
  const inspect = (typeof ops === 'object' && ops.inspect) || ((entry: string) => lstatSync(entry, { bigint: true }));
  const { root, dir, wakeId, downloadsId, refuse } = wakeDownloads(wake);
  const same = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;
  const inPlace = () => {
    const r = lstatSync(root, { bigint: true }), d = lstatSync(dir, { bigint: true });
    return r.isDirectory() && d.isDirectory() && same(r, wakeId) && same(d, downloadsId);
  };
  const dot = name.lastIndexOf('.'), [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  // Read and write: on Windows a handle opened for writing alone may not read its own attributes, and the file's
  // identity is checked through it below.
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  try {
    if (!inPlace()) throw refuse();
    const chosen = inFolder(dir, downloadsId, () => {
      const stage = `.download-${crypto.randomUUID()}.part`;
      let fd: number | undefined, identityFd: number | undefined, staged: { dev: bigint; ino: bigint } | undefined;
      let primaryError: unknown, cleanupError: unknown, unconfirmedCleanup = false;
      const tried = new Set<string>(), remaining = new Set<string>();
      const isId = (entry: string, id: { dev: bigint; ino: bigint }) => {
        try {
          const at = inspect(entry);
          return at.isFile() && same(at, id);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      };
      const removeOwned = (entry: string, id: { dev: bigint; ino: bigint }) => {
        if (tried.has(entry)) return;
        tried.add(entry);
        try {
          if (isId(entry, id)) unlink(entry);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          cleanupError ??= error;
          try {
            if (inPlace() && isId(entry, id)) {
              remaining.add(join(dir, entry));
              return;
            }
          } catch { /* The entry could not be inspected. Preserve the original cleanup error. */ }
          unconfirmedCleanup = true;
        }
      };
      try {
        fd = openSync(stage, flags, 0o600);
        const opened = fstatSync(fd, { bigint: true });
        staged = opened;
        if (!opened.isFile() || !inPlace() || !isId(stage, opened)) throw refuse();
        for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
        if (!inPlace() || !isId(stage, opened)) throw refuse();
        // Keep the file number in use until placement and cleanup finish. A filesystem can reuse it immediately
        // after the last name and descriptor disappear. Close the writer before publishing any name as before.
        identityFd = openSync(stage, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        if (!same(fstatSync(identityFd, { bigint: true }), opened)) throw refuse();
        const toClose = fd; fd = undefined; closeSync(toClose);
        for (let n = 1; n <= 1000; n++) {
          const file = n === 1 ? name : `${stem}-${n}${extension}`;
          if (dirname(join(dir, file)) !== dir || basename(file) !== file) throw new Error('This attachment name cannot be saved safely.');
          // Look at the entry itself (never following a link, dangling or not) before trying to take the name.
          let taken = false;
          try { lstatSync(file); taken = true; } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          if (taken) continue;
          try { link(stage, file); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
            throw error;
          }
          try {
            removeOwned(stage, staged!);
            if (cleanupError) throw cleanupError;
            if (!inPlace() || !isId(file, staged!)) throw refuse();
            return file;
          } catch (error) {
            removeOwned(file, staged!);
            throw error;
          }
        }
        return null;
      } catch (error) {
        primaryError = error;
        throw error;
      } finally {
        try {
          if (staged) removeOwned(stage, staged);
        } finally {
          if (fd !== undefined) try { closeSync(fd); } catch { /* Preserve the save error. */ }
          if (identityFd !== undefined) try { closeSync(identityFd); } catch { /* Read-only identity handle. */ }
        }
        if (cleanupError) {
          const files = [...remaining];
          const where = files.length === 1
            ? `The remaining file is ${files[0]}${unconfirmedCleanup ? ' (another entry could not be confirmed)' : ''}.`
            : files.length > 1
              ? `The remaining files are ${files.join(', ')}.`
              : 'The remaining file could not be confirmed as the one created.';
          const advice = files.length ? ' Close any program using the listed files before removing them.' : '';
          const cleanMsg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          const why = primaryError && primaryError !== cleanupError
            ? `${primaryError instanceof Error ? primaryError.message : String(primaryError)}; cleanup also failed (${cleanMsg})`
            : `cleanup failed (${cleanMsg})`;
          throw Object.assign(
            new Error(`The attachment could not be saved cleanly in ${dir}: ${why}. ${where}${advice}`),
            {
              code: (cleanupError as NodeJS.ErrnoException | undefined)?.code ?? (primaryError as NodeJS.ErrnoException | undefined)?.code,
              cause: primaryError ?? cleanupError,
              remainingFiles: files,
            },
          );
        }
      }
    });
    if (chosen === undefined) throw refuse();
    if (chosen !== null) return join(dir, chosen);
  } catch (error) {
    if (error instanceof Error && 'remainingFiles' in error) throw error;
    const storage = storageError(error, dir);
    if (storage) throw storage;
    if (error instanceof Error && 'syscall' in error) throw refuse();
    throw error;
  }
  throw new Error('Too many files with this name in the wake\'s downloads folder.');
}

/**
 * Write a file from a message to `out` (a file path, or an existing directory to write it into under its name).
 * Asks `run` to fetch it when this device does not hold it, and waits up to `seconds`. Returns only verified bytes.
 * In a wake (`wake`, the wake folder) `out` is not used: the file goes into the wake's `downloads` folder (wakeSave).
 */
/** How often `attachmentBrowser` polls for a requested attachment to arrive on disk. */
export const ATTACHMENT_POLL_MS = 300;
export async function attachmentBrowser(agent: BrowserAgent, key: string, out: string, seconds: number, message?: string, wake?: string, pollMs = ATTACHMENT_POLL_MS) {
  const found = agent.attachmentReference(key, message);
  if (!found) throw new Error(message === undefined ? 'No message in this room has that attachment. Use an attachment id from listen.'
    : 'That message has no such attachment, or it is not in this room any more. Use a message id and one of its attachment ids from listen.');
  // Checked before any wait, so a wake whose downloads folder is not a folder hears it at once.
  if (wake !== undefined) wakeDownloads(wake);
  const { ref, body: carrier } = found;
  const want = join(agent.dir, 'wants', ref.sha256);
  let bytes = await agent.files.get(ref.sha256);
  // By rename: a link planted at the name in wants/ is replaced, never written through.
  if (!bytes) replaceFile(want, '');
  const deadline = Date.now() + seconds * 1000;
  try {
    while (!bytes && Date.now() < deadline) { await Bun.sleep(Math.min(pollMs, Math.max(1, deadline - Date.now()))); bytes = await agent.files.get(ref.sha256); }
  } finally { try { unlinkSync(want); } catch { /* Not asked, or already removed. */ } }
  if (!bytes) {
    const state = agent.transfers()[ref.sha256];
    if (state?.state === 'damaged') throw new Error('The copies offered so far failed verification against the signed hash, so nothing was saved. Retry later.');
    if (state?.state === 'fetching') throw new Error(`Still receiving (${Math.floor(state.received * 100 / state.size)}%). Retry with a longer --wait-seconds.`);
    const link = bridgeLink(agent);
    throw attachmentUnavailable({ roomId: agent.roomId, link, holder: attachmentHolder(agent, carrier, link) });
  }
  let path = resolve(out);
  if (wake !== undefined) path = wakeSave(wake, cleanName(ref.name, defaultName(ref.type)), bytes);
  else if (existsSync(path) && statSync(path).isDirectory()) {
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
  const done = agent.taskOps().find(p => p.body.id === input.requestId && p.body.memberId === view.memberId);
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
    if (ops.some(p => p.body.id === input.requestId && p.body.memberId === view.memberId)) {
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
  if (!agent.reactionOps().some(p => p.body.id === input.requestId && p.body.memberId === view.memberId)) {
    writeJson(join(agent.dir, 'outbox', `${Date.now()}-${input.requestId}.json`), { type: 'reaction', id: input.requestId, messageId: input.messageId, emoji } satisfies ReactionIntent);
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const pendingFile = readdirSync(join(agent.dir, 'outbox')).find(f => f.endsWith(`-${input.requestId}.json`));
    if (agent.reactionOps().some(p => p.body.id === input.requestId && p.body.memberId === view.memberId)) {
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
    ...(deadlineOf(d) ? { closesAt: safeIso(deadlineOf(d)!) } : {}),
    // An outcome is final only once every vote it counted has arrived here (verified); uncounted: people who voted again after the vote the close counted.
    ...(d.state === 'closed' && d.outcome ? { outcome: { result: d.outcome.result, options: d.outcome.optionIds.map(label), voters: d.outcome.voters, people: d.outcome.people,
      verified: d.verified, ...(d.uncounted ? { uncounted: d.uncounted } : {}) } }
      : { leading: d.tally.result === 'no-votes' ? [] : d.tally.optionIds.map(label), voters: d.tally.voters, people: d.tally.people, ...(d.votesNeeded ? { votesNeeded: d.votesNeeded } : {}), settled: d.settled }),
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
/** A queued message's outbox file (`<time>-<request id>.json`): one attempt of a send. */
const ATTEMPT = /^(\d+-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.json$/i;
/** The name an attempt's drop note goes by, or undefined for a name that is not an attempt's. */
export const attemptNote = (file: string) => ATTEMPT.exec(file)?.[1];
/**
 * Why `run` dropped one queued attempt of a send, kept under that attempt's own name (`<time>-<request id>.dropped`):
 * every caller that waited on that attempt reads it, and a later attempt under the same request id, which clears the
 * request-wide note, never clears this one. Old notes go with the runner's sweep of outbox notes.
 */
export function noteAttemptDropped(outbox: string, file: string, reason: string) {
  const name = attemptNote(file);
  if (name) replaceFile(join(outbox, `${name}.dropped`), reason);
}
/** The timestamp of the last send attempt recorded on disk for `id` (`<id>.attempt.dropped`, swept with outbox notes). */
export function lastRecordedAttempt(outbox: string, id: string): number | undefined {
  const raw = UUID.test(id) ? readDropped(outbox, `${id}.attempt`)?.trim() : undefined;
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const at = Number(raw);
  return Number.isSafeInteger(at) ? at : undefined;
}
/** Records `at` on disk as the latest queued attempt timestamp for `id`, so separate CLI runs keep order across clock steps. */
export function recordAttempt(outbox: string, id: string, at: number) {
  if (UUID.test(id) && Number.isSafeInteger(at)) replaceFile(join(outbox, `${id}.attempt.dropped`), String(at));
}
/** A strictly increasing attempt timestamp for `id` on disk, above any recorded attempt, queued entry or note in `outbox`. */
export function nextAttemptAt(outbox: string, id: string, now: () => number = Date.now) {
  let floor = now();
  const recorded = lastRecordedAttempt(outbox, id);
  if (recorded !== undefined && recorded >= floor) floor = recorded + 1;
  const before = `${id}.before-`, droppedSuffix = `-${id}.dropped`, jsonSuffix = `-${id}.json`;
  try {
    for (const file of readdirSync(outbox)) {
      const raw = file.startsWith(before) && file.endsWith('.dropped')
        ? file.slice(before.length, -'.dropped'.length)
        : file.endsWith(droppedSuffix)
          ? file.slice(0, -droppedSuffix.length)
          : file.endsWith(jsonSuffix) ? file.slice(0, -jsonSuffix.length) : '';
      const at = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (Number.isSafeInteger(at) && at >= floor) floor = at + 1;
    }
  } catch { /* Outbox created on write. */ }
  return floor;
}
/**
 * A new attempt of a send under `id`, queued at `at`: the request-wide note an earlier attempt left (all a runner from
 * before attempt notes writes) is moved to that earlier attempt's own note (`<prev>-<id>.dropped` when recorded on disk,
 * or `<id>.before-<at>.dropped` otherwise), so callers still waiting on that earlier attempt read their exact outcome
 * even across separate CLI invocations and backward clock adjustments. A missing note is ignored; a storage failure
 * throws so the retry never queues over stale state. Swept with the other notes.
 */
export function supersedeDropped(outbox: string, id: string, at: number, rename: (from: string, to: string) => void = renameSync) {
  if (!UUID.test(id)) return;
  const note = join(outbox, `${id}.dropped`);
  let found;
  try { found = lstatSync(note); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!found.isFile() || found.size > 4096) { rmSync(note, { recursive: true, force: true }); return; }
  const prev = lastRecordedAttempt(outbox, id);
  const target = prev !== undefined && prev < at ? `${prev}-${id}.dropped` : `${id}.before-${at}.dropped`;
  try { rename(note, join(outbox, target)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
/**
 * The reason a runner from before attempt notes gave for dropping the attempt `attempt` (`<time>-<id>.json`): the note
 * archived for it, or, when no later attempt has been recorded on disk (`latest === since`) and no message of this
 * device under `id` is stored (`hasStored`), the request-wide note.
 */
export function legacyDropped(outbox: string, id: string, attempt: string, hasStored = false) {
  const since = Number(attempt.slice(0, attempt.indexOf('-')));
  if (!UUID.test(id) || !Number.isSafeInteger(since)) return undefined;
  const direct = readDropped(outbox, `${since}-${id}`);
  if (direct !== undefined) return direct;
  const prefix = `${id}.before-`;
  let first: number | undefined;
  try {
    for (const file of readdirSync(outbox)) {
      if (!file.startsWith(prefix) || !file.endsWith('.dropped')) continue;
      const at = Number(file.slice(prefix.length, -'.dropped'.length));
      if (Number.isSafeInteger(at) && at > since && (first === undefined || at < first)) first = at;
    }
  } catch { return undefined; }
  if (first !== undefined) return readDropped(outbox, `${prefix}${first}`);
  const latest = lastRecordedAttempt(outbox, id);
  if (hasStored || (latest !== undefined && latest !== since)) return undefined;
  return readDropped(outbox, id);
}
/** The reason `run` noted for dropping a change (or `claim`/`curation` receipt), read once. */
export function takeDropped(outbox: string, id: string, kind: 'dropped' | 'claim' | 'curation' = 'dropped') {
  const reason = readDropped(outbox, id, kind);
  rmSync(join(outbox, `${id}.${kind}`), { force: true });
  return reason;
}
/** The reason `run` noted, left in place for other callers waiting on the same attempt. */
export function readDropped(outbox: string, id: string, kind: 'dropped' | 'claim' | 'curation' = 'dropped') {
  const note = join(outbox, `${id}.${kind}`);
  // The outbox is writable by a sandboxed wake: only a small regular file is read, never a link to something else.
  let found; try { found = lstatSync(note); } catch { return undefined; }
  if (!found.isFile() || found.size > 4096) { rmSync(note, { force: true }); return undefined; }
  try { return readFileSync(note, 'utf8'); } catch { return undefined; }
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
    const steward = isSteward(current, view.memberId, ownerId, members);
    if ((intent.action === 'close' || intent.action === 'withdraw') && !steward) throw new Error('Only the person or agent who opened it, its operator, or the host can close it.');
    if (intent.action === 'option' && current.mode === 'plan-review') throw new Error('Plan reviews keep Approve / Request changes / Reject.');
    if (intent.action === 'option' && (!intent.label || !intent.label.trim())) throw new Error('Give the new option a label.');
  }
  if (!done) writeJson(join(agent.dir, 'outbox', `${Date.now()}-${intent.id}.json`), { type: 'decision', ...intent });
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const pending = readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${intent.id}.json`));
    const ops = agent.decisionOps();
    const matched = ops.find(p => p.body.id === intent.id && p.body.memberId === view.memberId);
    if (matched) {
      agent.touchActivity();
      const decision = pickDecision(agent.decisions(ops), matched.body.decisionId, view.memberId);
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
export async function admitDecisionPackets(stored: (DecisionBody | VoteBody)[], packets: unknown[], roomId: string,
  genuine: (body: DecisionBody | VoteBody, signature: string) => Promise<boolean>,
  heldBack: readonly (DecisionBody | VoteBody)[] = []): Promise<DecisionPacket[]> {
  // Operations held back until their decision is visible here (state-boundary.ts, receiveDecisions) count as known.
  // Kept apart by signing device and id (decisionOpKey): ids are author-chosen.
  const held = [...stored, ...heldBack];
  const knownHashes = new Set(held.map(decisionOpHash)), seenHashes = new Set<string>();
  const fresh = (packets as DecisionPacket[]).filter(p => typeof p?.signature === 'string' && (validDecisionBody(p.body, roomId) || validVoteBody(p.body, roomId))
    && !knownHashes.has(decisionOpHash(p.body)) && !seenHashes.has(decisionOpHash(p.body)) && seenHashes.add(decisionOpHash(p.body)));
  const decisions: DecisionPacket[] = [];
  for (const p of fresh) if (p.body.kind === 'decision' && await genuine(p.body, p.signature)) decisions.push(p);
  const votes = fresh.filter(p => p.body.kind === 'vote');
  const keep = new Set(admissible(held, [...decisions, ...votes].map(p => p.body)));
  const decisionKeys = new Set(held.filter(b => b.kind === 'decision').map(b => `${b.createdBy}:${b.decisionId}`));
  const accepted: DecisionPacket[] = [];
  for (const p of [...decisions, ...votes]) {
    if (stored.length + accepted.length >= MAX_DECISION_OPS) break;
    if (!keep.has(p.body)) continue;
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
  // Kept or dropped operation by operation, never by bare id: another member's operation carrying the same id as one of
  // this member's says nothing of whether this member's was dropped (decisions-done.json lists this member's own ids).
  const next = compactDecisions(ops), kept = new Set(next);
  const dropped = ops.filter(p => !kept.has(p) && p.body.memberId === memberId).map(p => p.body.id);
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

  // Each member's role and operator as the roster gives them (rosterMemberView), never the room service's word.
  const { members = [] } = rosterMemberView({ members: status.members }, new TrustedDevices(roster), '');
  const participants: Participant[] = members.map(m => ({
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
/** Interval at which an online host device refreshes its signed roster so cold senders see a fresh `at`. */
export const ROSTER_REFRESH_MS = 5 * 60_000;
/** What a bridge says while it refuses every roster: its kept rosters are lost and it holds no host pin. */
export const LOST_ANCHOR_NOTICE = "room roster could not be verified: the rosters this bridge kept cannot be read or do not verify, and it holds no host pin to tell the room's roster from another; join the room again with a new link from its host";
export const FLOOR_LOST_NOTICE = "room roster could not be verified: the highest roster version this bridge accepted cannot be read and no roster it kept verifies, so an older roster could be passed off as current; join the room again with a new link from its host";
/** A roster catch-up that failed (roster-check.ts catchUpToRoster) is tried again this long after, at the earliest. */
export const ROSTER_CATCH_UP_RETRY_MS = 30_000;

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

/**
 * Builds and signs the next monotonic host-signed `SignedRoster` if devices/removals changed or refresh is due.
 *
 * A device `currentRoster` does not list comes in only when `certified` says so: a bridge admits nobody itself, so a
 * new device needs a certificate this bridge accepted (another device of the host's, or the person or operator it
 * belongs to, checked its key; src/browser/roster-trust.ts). The room service listing a device adds none. The first
 * roster lists what the service reports, which is the trust it starts from. Each entry carries the admission time
 * roster-stamp.ts's stampAdmissions gives it (members-only history follows those times, not the service's).
 */
export async function buildNextHostRoster(
  status: RoomStatus,
  hostDeviceId: string,
  currentRoster: SignedRoster | undefined,
  signFn: (value: unknown) => Promise<string>,
  now = Date.now(),
  refreshMs = ROSTER_REFRESH_MS,
  certified: (device: { id: string; publicKey: string; memberId: string }) => RosterBinding | boolean = () => false,
  capability?: DeviceCapability,
  removals: readonly LocalRemoval[] = [],
  /** Sign only a membership change (who is in the room, or a removal), while rosters wait for the room service. */
  onlyMembership = false,
  /** Devices this host trusted under a roster it held (a certificate's included): a removal the service reports for one counts. */
  trustedBefore: ReadonlySet<string> = new Set(),
  /** The member and role this host trusts a device under (a certificate's included), for a removal of one no roster lists. */
  trustedMember: (id: string) => { memberId: string; role: 'human' | 'agent' } | undefined = () => undefined,
  /** The rosters this bridge keeps (roster-stamp.ts stampAdmissions bounds the service's times at an upgrade by them). */
  kept: readonly SignedRoster[] = [],
  /** What new members can see as the host set it (HISTORY_WANTED_FILE); otherwise the roster before's, and only what is sent after they join in a first roster. */
  history?: NewcomerMode,
  /** Members the host shares the workspace with (WORKSPACE_SHARE_FILE, src/browser/roster-workspace.ts). */
  share?: ReadonlySet<string>,
  /** Whom the host's admissions let in with the room's earlier history (admissionEarlierShares), read with the devices this roster adds. */
  earlier?: () => ReadonlySet<string>,
  /** Optional removal-list bounds, keyring pruning hooks (#422), and failover controls (#363). */
  removalBounds?: {
    maxRemoved?: number;
    isRemovedTurned?: (entry: RemovedRosterEntry) => boolean;
    allHoldersInstalledRemoval?: (entry: RemovedRosterEntry) => boolean;
    hasRemovalCutoff?: (deviceId: string) => boolean;
    wasDeviceTurned?: (deviceId: string) => boolean;
    prunedRemoved?: Set<string>;
    allowFailover?: boolean;
    asAdmin?: boolean;
    shouldDefer?: () => boolean;
  },
): Promise<SignedRoster | undefined> {
  const asAdmin = !!removalBounds?.asAdmin;
  if (asAdmin && !currentRoster) return undefined;
  const protectedMembers = asAdmin && currentRoster
    ? new Set<string>([...(rosterHostMember(currentRoster) ? [rosterHostMember(currentRoster)!] : []), ...(currentRoster.body.admins ?? [])])
    : undefined;
  const adminSelfMemberId = asAdmin && currentRoster
    ? currentRoster.body.devices.find(d => d.id === hostDeviceId)?.memberId
    : undefined;
  const prevProtectedActive = new Map<string, RosterEntry>();
  const prevProtectedWaiting = new Map<string, RosterEntry>();
  if (protectedMembers && currentRoster) {
    for (const d of currentRoster.body.devices) {
      if (protectedMembers.has(d.memberId)) prevProtectedActive.set(d.id, d);
    }
    for (const d of currentRoster.body.waiting ?? []) {
      if (protectedMembers.has(d.memberId)) prevProtectedWaiting.set(d.id, d);
    }
  }
  const entries: RosterEntry[] = [];
  if (protectedMembers) {
    for (const prevDev of prevProtectedActive.values()) entries.push(prevDev);
    for (const prevDev of prevProtectedWaiting.values()) entries.push(prevDev);
  }
  for (const dev of status.devices || []) {
    if (prevProtectedActive.has(dev.id) || prevProtectedWaiting.has(dev.id)) continue;
    // A device this host asked to remove stays out, whether or not the service removed it (localRemovalsFor).
    if (dev.id !== hostDeviceId && removals.some(r => r.id === dev.id)) continue;
    // A device the roster removed, revoked or not, stays out unless this host admitted that key again since the removal
    // (`certified`: localAdmissionBinding, admissions dated after it): the service listing it again does not undo a
    // removal, and whether the removal was a revocation (the service's flag) is never asked here.
    // A device the roster lists under this key keeps the member, role and operator the roster gives it, whatever the
    // service lists it under now. Any other comes in only as `certified` says: the member it returns, or (`true`) the
    // service's record. The host's own device, and the first roster, take the service's record.
    const listed = currentRoster ? rosterKnown(currentRoster.body).find(e => e.id === dev.id && e.sign === dev.publicKey) : undefined;
    // A listed device keeps the encryption key the roster gives it, unless the device signed a binding under a newer
    // version: one the service shows again (older, or the same signed again) changes nothing.
    const listedEnc = listed?.enc && listed.encVersion && listed.encSig ? { enc: listed.enc, encVersion: listed.encVersion, encSig: listed.encSig } : undefined;
    let enc: { enc: string; encVersion: number; encSig: string } | undefined;
    if (dev.enc && dev.encVersion && dev.encSig && (!listedEnc || dev.encVersion > listedEnc.encVersion)) {
      const okRoom = await verifyEncBinding(dev.publicKey, { room: status.roomId, deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
      const okWild = okRoom || await verifyEncBinding(dev.publicKey, { room: '*', deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
      if (okWild) enc = { enc: dev.enc, encVersion: dev.encVersion, encSig: dev.encSig };
    }
    enc ??= listedEnc;
    if (!enc) continue;
    const given = listed || dev.id === hostDeviceId ? undefined : certified(dev);
    if (!listed && dev.id !== hostDeviceId && !given) continue;
    const binding: RosterBinding = listed ? { memberId: listed.memberId, role: listed.role, ...(listed.operatorId ? { operatorId: listed.operatorId } : {}) }
      : typeof given === 'object' ? given : serviceBinding(dev, status);
    // An admin may never add a new device under the host member or another admin member.
    if (protectedMembers && protectedMembers.has(binding.memberId) && binding.memberId !== adminSelfMemberId) continue;
    entries.push({
      id: dev.id,
      sign: dev.publicKey,
      ...enc,
      memberId: binding.memberId,
      role: binding.role,
      ...(binding.operatorId ? { operatorId: binding.operatorId } : {}),
      ...(dev.wakeable ? { wakeable: true as const } : {}),
    });
  }
  if (!entries.some(e => e.id === hostDeviceId)) return undefined;
  entries.sort((a, b) => a.id.localeCompare(b.id));
  // Admission times: carried from the roster before, the host's clock for a device it lists now for the first time, the
  // service's time only for the first roster and the first one that carries them (src/browser/roster-stamp.ts).
  const clockWarning = hostClockWarning(currentRoster, now);
  if (clockWarning) console.warn(clockWarning);
  if (!(now < MAX_ROSTER_TIME)) return undefined;
  const stamped = stampAdmissions(entries, { current: currentRoster, now, serviceTime: e => memberJoinedAt(status, e.memberId), kept });
  // The member record never drops anyone: once it is full, a new member stays out (src/browser/roster-trust.ts).
  const hostMemberId = asAdmin && currentRoster ? rosterHostMember(currentRoster) : stamped.find(e => e.id === hostDeviceId)?.memberId;
  const recorded = nextMemberJoins(currentRoster, stamped, hostMemberId, { at: freshAdmissionTime(currentRoster, now) });
  const mode = history ?? newcomerMode(currentRoster);
  recorded.memberJoins = withWorkspace(currentRoster, recorded.memberJoins, mode === 'since', shareMembers(share ?? [], recorded.entries));
  recorded.memberJoins = withEarlier(currentRoster, recorded.memberJoins, shareMembers(earlier?.() ?? [], recorded.entries));
  if (recorded.refused.length) console.warn(`The roster records ${MAX_ROSTER_MEMBERS} members, its most: not listing new member(s) ${recorded.refused.map(id => id.slice(0, 8)).join(', ')}.`);
  entries.splice(0, entries.length, ...recorded.entries);
  if (!entries.some(e => e.id === hostDeviceId)) return undefined;
  // Capabilities (src/browser/relay-crypto.ts, DeviceCapability): this bridge's own (`capability`, else as its record
  // relays it), another device's as its record relays it, every one checked against the device's key. A device without one at the required level waits (RosterBody.waiting)
  // with its time and member kept, and is listed again, without a new admission, once it presents one.
  // When signing as an admin, existing protected host/admin entries bypass `splitByCapability` so they remain byte-identical.
  const entriesToSplit = protectedMembers
    ? entries.filter(e => !prevProtectedActive.has(e.id) && !prevProtectedWaiting.has(e.id))
    : entries;
  const split = await splitByCapability(entriesToSplit, {
    roomId: status.roomId, current: currentRoster,
    offered: id => (id === hostDeviceId && capability ? capability : status.devices?.find(d => d.id === id)?.cap),
  });
  if (protectedMembers) {
    split.devices.push(...prevProtectedActive.values());
    split.devices.sort((a, b) => a.id.localeCompare(b.id));
    split.waiting.push(...prevProtectedWaiting.values());
    split.waiting.sort((a, b) => a.id.localeCompare(b.id));
  }
  if (!split.devices.some(e => e.id === hostDeviceId)) return undefined;
  const effectiveHostId = asAdmin && currentRoster ? currentRoster.body.host : hostDeviceId;
  if (!split.devices.some(e => e.id === effectiveHostId)) return undefined;

  const activeIds = new Set(entries.map(e => e.id));
  const removedMap = new Map<string, RemovedRosterEntry>();
  for (const prev of currentRoster?.body.removed || []) {
    if (!activeIds.has(prev.id)) removedMap.set(prev.id, prev);
  }
  for (const former of status.formerDevices || []) {
    if (prevProtectedActive.has(former.id) || prevProtectedWaiting.has(former.id)) continue;
    // Only for a device this host trusts or admitted, or one a roster named removed: a removal the service reports for
    // an id it made up would otherwise be a change the service alone calls for. The first roster takes what it reports.
    const listedInCurrent = !!currentRoster && rosterKnown(currentRoster.body).some(d => d.id === former.id);
    const certifiedNow = !!certified(former);
    const alreadyPruned = !removedMap.has(former.id) && !listedInCurrent && !certifiedNow
      && (!!removalBounds?.prunedRemoved?.has(former.id) || !!removalBounds?.wasDeviceTurned?.(former.id));
    const knownHere = !alreadyPruned && (!currentRoster || removedMap.has(former.id) || listedInCurrent || trustedBefore.has(former.id) || certifiedNow);
    if (!activeIds.has(former.id) && knownHere) {
      // The time of a removal is this host's own, from the first roster it records it in, and kept after: never the
      // service's `retiredAt`, which a service could backdate to before an admission and so undo the removal. A removal
      // the roster made a revocation stays one.
      const kept = removedMap.get(former.id);
      removedMap.set(former.id, {
        id: former.id,
        at: kept?.at ?? now,
        revoked: !!former.revoked || !!kept?.revoked,
        // Round 10: a removal this host names first carries `cut` (its key turn signs the removal's cutoff); kept after.
        ...(!kept || kept.cut ? { cut: true as const } : {}),
        // Its member as this host's roster gave it, never the service's former-device record.
        ...(kept ? removedMemberOf(kept.memberId ? { memberId: kept.memberId, role: kept.person ? 'human' : 'agent' } : undefined)
          : removedMemberOf((currentRoster ? rosterKnown(currentRoster.body) : []).find(d => d.id === former.id) ?? trustedMember(former.id))),
      });
    }
  }
  for (const asked of removals) {
    if (activeIds.has(asked.id) || asked.id === hostDeviceId || prevProtectedActive.has(asked.id) || prevProtectedWaiting.has(asked.id)) continue;
    const kept = removedMap.get(asked.id);
    const member = kept?.memberId ? removedMemberOf({ memberId: kept.memberId, role: kept.person ? 'human' : 'agent' })
      : removedMemberOf((currentRoster ? rosterKnown(currentRoster.body) : []).find(d => d.id === asked.id) ?? trustedMember(asked.id));
    removedMap.set(asked.id, { id: asked.id, at: kept?.at ?? Math.min(asked.at, now), revoked: true, ...(!kept || kept.cut ? { cut: true as const } : {}), ...member });
  }
  const pinnedRemovedIds = new Set<string>();
  for (const asked of removals) pinnedRemovedIds.add(asked.id);
  for (const dev of status.devices || []) {
    if (!activeIds.has(dev.id)) pinnedRemovedIds.add(dev.id);
  }
  const { kept: removed, pruned: prunedEntries } = pruneRemovedEntries([...removedMap.values()], {
    ...(removalBounds?.maxRemoved !== undefined ? { maxRemoved: removalBounds.maxRemoved } : {}),
    ...(removalBounds?.isRemovedTurned ? { isTurned: removalBounds.isRemovedTurned } : {}),
    ...(removalBounds?.allHoldersInstalledRemoval ? { allHoldersInstalled: removalBounds.allHoldersInstalledRemoval } : {}),
    ...(removalBounds?.hasRemovalCutoff ? { hasCutoff: removalBounds.hasRemovalCutoff } : {}),
    pinnedIds: pinnedRemovedIds,
  });
  if (removalBounds?.prunedRemoved && prunedEntries.length > 0) {
    if (removalBounds.prunedRemoved.size > 4096) removalBounds.prunedRemoved.clear();
    for (const p of prunedEntries) removalBounds.prunedRemoved.add(p.id);
  }

  // Carry forward verified member ADKs whose signing device remains an active human device of that member, and fold
  // newly signed ADKs from `status.memberAdks` so a bridge failover never drops registered Account Delegation Keys.
  // When signing as an admin, protected host/admin member ADKs remain byte-identical to `currentRoster`.
  const activeHumanDevices = new Map(split.devices.filter(d => d.role === 'human').map(d => [d.id, d]));
  const adkMap = new Map<string, MemberAdk>();
  for (const prev of currentRoster?.body.memberAdks ?? []) {
    if (protectedMembers?.has(prev.memberId)) {
      adkMap.set(prev.memberId, prev);
      continue;
    }
    const byDev = activeHumanDevices.get(prev.by);
    if (byDev && byDev.memberId === prev.memberId) adkMap.set(prev.memberId, prev);
  }
  for (const candidate of status.memberAdks ?? []) {
    if (!isValidMemberAdkShape(candidate)) continue;
    if (protectedMembers && protectedMembers.has(candidate.memberId) && candidate.memberId !== adminSelfMemberId) continue;
    if (protectedMembers && adkMap.has(candidate.memberId)) continue;
    const byDev = activeHumanDevices.get(candidate.by);
    if (!byDev || byDev.memberId !== candidate.memberId) continue;
    const prev = adkMap.get(candidate.memberId);
    if (prev && prev.adk === candidate.adk && prev.by === candidate.by && prev.sig === candidate.sig) continue;
    if (await verifyMemberAdk(byDev.sign, status.roomId, candidate)) {
      adkMap.set(candidate.memberId, { memberId: candidate.memberId, adk: candidate.adk, by: candidate.by, sig: candidate.sig });
    }
  }
  const memberAdks = [...adkMap.values()].sort((a, b) => a.memberId.localeCompare(b.memberId));

  // Carry forward host-signed `admins` (stripping any departed/removed admin when host signs; verbatim when admin signs).
  const nextAdmins = asAdmin
    ? [...(currentRoster?.body.admins ?? [])]
    : (currentRoster?.body.admins ?? []).filter(id =>
      id !== hostMemberId
      && split.devices.some(d => d.memberId === id && d.role === 'human' && !d.cert)
    );

  // Who is in the room (listed or waiting for a capability), and the removals, call for a roster; a new encryption key or
  // capability statement too unless `onlyMembership`; what the service alone reports of a device (`wakeable`) never
  // does: it rides on the next roster signed for another reason.
  const place = (e: RosterEntry) => `${e.id}|${e.sign}|${e.memberId}|${e.role}|${e.operatorId ?? ''}`;
  const signed = ({ wakeable: _, ...entry }: RosterEntry) => entry;
  const compareCurrent = !!currentRoster && (currentRoster.body.host === hostDeviceId || !!removalBounds?.allowFailover || asAdmin);
  const unchanged = compareCurrent
    && newcomerMode(currentRoster) === mode
    && currentRoster.body.devices.map(place).join('\n') === split.devices.map(place).join('\n')
    && (currentRoster.body.waiting ?? []).map(place).join('\n') === split.waiting.map(place).join('\n')
    && canonicalJson(currentRoster.body.removed) === canonicalJson(removed)
    && canonicalJson(currentRoster.body.memberJoins ?? null) === canonicalJson(recorded.memberJoins)
    && canonicalJson(currentRoster.body.memberAdks ?? null) === canonicalJson(memberAdks.length ? memberAdks : null)
    && canonicalJson(currentRoster.body.admins ?? null) === canonicalJson(nextAdmins.length ? nextAdmins : null)
    && (onlyMembership || (canonicalJson(currentRoster.body.devices.map(signed)) === canonicalJson(split.devices.map(signed))
      && canonicalJson((currentRoster.body.waiting ?? []).map(signed)) === canonicalJson(split.waiting.map(signed))));
  // A roster signed ahead of this clock (a host clock that ran ahead) is replaced too, so its `at` comes back.
  const stale = !currentRoster || now - currentRoster.body.at >= refreshMs || currentRoster.body.at - now > ROSTER_MAX_AHEAD_MS;
  if (unchanged && !stale) return undefined;
  if (removalBounds?.shouldDefer?.()) return undefined;

  const body: RosterBody = {
    v: 1,
    room: status.roomId,
    version: (currentRoster?.body.version ?? 0) + 1,
    prev: currentRoster ? await hashRosterBody(currentRoster.body) : '',
    // This bridge's clock, even behind the roster before: admission times, not `at`, carry the order.
    at: rosterSignedAt(now),
    host: effectiveHostId,
    devices: split.devices,
    removed,
    memberJoins: recorded.memberJoins,
    ...(split.waiting.length ? { waiting: split.waiting } : {}),
    ...newcomerFields(currentRoster, mode, now),
    ...(memberAdks.length ? { memberAdks } : {}),
    ...(nextAdmins.length ? { admins: nextAdmins } : {}),
  };
  return signRoster(body, signFn, asAdmin ? { by: hostDeviceId } : undefined);
}

/**
 * Written by the local API when the person, as the roster's host, shares the room's workspace (documents and canvas) with
 * a member (`{ ids, rosterVersion }`, wantShare): this device's runner signs the flag into the next roster (src/browser/
 * roster-workspace.ts) when it builds on the roster version the file was written against (wantedShares), carried on
 * past a roster signed without it, as HISTORY_WANTED_FILE is; a member goes from it once a roster gives it the workspace
 * or it left, and the file once none is left or another device hosts the roster.
 */
export const WORKSPACE_SHARE_FILE = 'workspace-share.json';
const MAX_WANTED_SHARES = 256;
/**
 * The members the host asked to share the workspace with, for the roster this device builds on (`anchor`), as its host,
 * carried as wantedHistory is: a member the roster gives the workspace already, or that left, is done with; a file this
 * device may not act on is dropped, and the page told.
 */
export function wantedShares(dir: string, anchor: SignedRoster | undefined, hosting: boolean): Set<string> {
  const file = join(dir, WORKSPACE_SHARE_FILE);
  if (!existsSync(file)) return new Set();
  if (!hosting) { dropAsked(dir, file); return new Set(); }
  const wanted = readJson<{ ids?: unknown; rosterVersion?: unknown }>(file, {});
  const version = anchor?.body.version ?? 0, at = wanted.rosterVersion;
  const asked = Array.isArray(wanted.ids) ? wanted.ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(0, MAX_WANTED_SHARES) : [];
  const ids = typeof at === 'number' && at < version && anchor
    ? asked.filter(id => !shareDone(anchor, id)) : asked;
  if (typeof at !== 'number' || !ids.length) {
    try { unlinkSync(file); } catch { /* Gone already. */ }
    return new Set();
  }
  // A runner still behind the roster the page saw waits for it.
  if (at > version) return new Set();
  if (at < version) replaceFile(file, JSON.stringify({ ids, rosterVersion: version }));
  return new Set(ids);
}
/** Asks this device's runner, the roster's host, to share the workspace with `memberId` in its next roster. */
export function wantShare(dir: string, memberId: string, roster: SignedRoster | undefined): void {
  const ids = wantedShares(dir, roster, true);
  ids.add(memberId);
  replaceFile(join(dir, WORKSPACE_SHARE_FILE), JSON.stringify({ ids: [...ids].sort().slice(0, MAX_WANTED_SHARES), rosterVersion: roster?.body.version ?? 0 }));
  askedAgain(dir);
}
/** What the person asked for on this device's page that no roster carries yet, and whether a request was dropped (RoomStatus.trust). */
export function askedOf(dir: string): { asked?: { history?: NewcomerMode; share?: string[] }; askDropped?: true } {
  const history = wantedMode(readJson<{ mode?: unknown; on?: unknown }>(join(dir, HISTORY_WANTED_FILE), {}));
  const share = readJson<{ ids?: unknown }>(join(dir, WORKSPACE_SHARE_FILE), {}).ids;
  const ids = Array.isArray(share) ? share.filter((id): id is string => typeof id === 'string').slice(0, MAX_WANTED_SHARES) : [];
  const asked = { ...(history ? { history } : {}), ...(ids.length ? { share: ids } : {}) };
  return { ...(Object.keys(asked).length ? { asked } : {}), ...(existsSync(join(dir, ASK_DROPPED_FILE)) ? { askDropped: true as const } : {}) };
}

/** Opaque per-device state sealed to the agent's own ECDH key and stored on the relay (<= 256 KB, Section 6.4). */
export type SealedAgentState = {
  v: 1;
  /**
   * Highest version of a HOST-SIGNED roster this agent verified. The only persisted rollback floor: it is read back from
   * here and nowhere else, so a value that did not come from a verified roster can never freeze the agent.
   */
  verifiedRosterVersion?: number;
  /**
   * Body hash of the roster at `verifiedRosterVersion`: another roster under that version (a fork) is refused, as an
   * older one is. Absent in state written before it existed.
   */
  verifiedRosterHash?: string;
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
  identityId?: string,
) {
  const former = filteredFormerMembers(status, roster);
  const verifiedMembers = verifiedRosterMembers(roster);
  const view = rosterMemberView({ memberId: status.memberId, ownerId: status.ownerId, members: status.members || [] }, new TrustedDevices(roster), identityId ?? '');
  const membersForStore = view.members ?? [];
  const formerDevices = (status.formerDevices || []).map(d => ({
    id: d.id,
    memberId: d.memberId,
    publicKey: d.publicKey,
    ...(d.role ? { role: d.role } : {}),
    ...(d.retiredAt !== undefined ? { retiredAt: d.retiredAt } : {}),
    ...(d.revoked ? { revoked: true } : {}),
  }));
  const members: Members = {
    memberId: view.memberId ?? status.memberId,
    ...(view.ownerId ? { ownerId: view.ownerId } : {}),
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
    ...(status.settings?.decisionRules ? { decisionRules: status.settings.decisionRules } : {}),
    agentAssignmentsWake: !!status.settings?.agentAssignmentsWake,
    // The roster's value, never the service's copy (src/browser/state-boundary.ts).
    historyForNewcomers: historyForNewcomers(roster),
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

/** The verified view a one-shot holds (fetchStatusAndVerifyRoster), moved on when it catches up to a newer roster (oneShotAdopt). */
type OneShotView = { roster?: SignedRoster; trust?: TrustedDevices };
/**
 * Whether the runner's record that this device needs a link from its host, or that the room service presents another
 * host (relinkState), holds a one-shot that verified roster `version`: it does unless that roster is newer than the one
 * the record was made at, which ends it (fetchStatusAndVerifyRoster).
 */
function relinkHold(dir: string, version: number): RelinkState | undefined {
  const past = relinkState(dir);
  if (!past) return undefined;
  const at = readJson<{ version?: unknown } | undefined>(join(dir, past.kind === 'relink' ? RELINK_FILE : HOST_CHANGED_FILE), undefined)?.version;
  return typeof at === 'number' && version > at ? undefined : past;
}
/**
 * A one-shot's refusal while held (relinkHold): from the moment the hold is read nothing more leaves and nothing is taken
 * from the inbox; what was already handed to the relay before then may still arrive, which the text says.
 */
const HELD_ONE_SHOT = 'so this command stopped: from then on it sent nothing and took nothing from the inbox. Anything it had already handed to the relay before then may still arrive.';
function relinkRefusal(past: RelinkState): Error {
  return Object.assign(new Error(past.kind === 'relink'
    ? `This agent needs a room link from its host before it can check the room again (meshrooms-agent reanchor), ${HELD_ONE_SHOT}`
    : `The room service presents this room under a different host than the one this agent trusts, and this agent cannot tell whether the host really changed, ${HELD_ONE_SHOT} Ask the host, outside the room, for their host fingerprint.`),
  { code: past.kind === 'relink' ? 'ROSTER_RELINK' : 'ROSTER_HOST_CHANGED' });
}
/**
 * The hold a one-shot reads as each frame leaves, at its final handoff and at every retry (RelayClientOptions.held): the
 * runner may record that this device needs a link, or that the host appears to have changed, after the one-shot
 * verified its roster (relinkHold, against the roster the one-shot holds then). Once seen it holds for the rest of the
 * one-shot, which fails at once with ROSTER_RELINK or ROSTER_HOST_CHANGED (refusal): nothing it queued leaves.
 */
type OneShotHold = { held: () => boolean; refusal: () => Error | undefined };
function oneShotHold(agent: BrowserAgent, view: OneShotView): OneShotHold {
  let seen: RelinkState | undefined;
  return {
    held: () => {
      if (!seen && !agent.stateless && agent.dir) {
        try { seen = relinkHold(agent.dir, view.roster?.body.version ?? 0); } catch { seen = undefined; }
      }
      return !!seen;
    },
    refusal: () => (seen ? relinkRefusal(seen) : undefined),
  };
}
/**
 * Who a one-shot (`listen --relay-once`, `send`) may address, judged as each frame leaves, at its first dispatch and at
 * every retry, receipts included: a device the verified view it holds now trusts, less what this device as host removed
 * meanwhile (removedHere), less what a newer roster this device kept since (verified by another of its processes) does
 * not list or removed: a device trusted through a certificate made for the older roster is not addressed under it.
 * Nobody before the view is verified, and nobody while the removals cannot be read. It only ever narrows the view.
 */
export function oneShotMayReceive(agent: BrowserAgent, view: OneShotView, self: string): (id: string) => boolean {
  return id => {
    const { roster, trust } = view;
    const entry = trust?.get(id);
    if (!roster || !entry) return false;
    try {
      if (excludesEntry(removedHere(agent, roster, self), entry)) return false;
      let kept: SignedRoster | undefined;
      // Read strictly: kept rosters that cannot be read might hold a newer one that removed `id`, so nobody is addressed.
      if (!agent.stateless) kept = agent.rosterHistory({ strict: true }).at(-1);
      if (!kept || kept.body.version <= roster.body.version) return true;
      if (kept.body.removed.some(r => r.id === id)) return false;
      // Under the newer roster, only what it lists counts. A delegated certificate is valid only against the roster it
      // was made for (verifyDelegatedRosterEntry with requireBase, as acceptDelegations takes it on the long-lived path):
      // the view's were made for the view's roster, older than the kept one, so under it they count for nothing, whether
      // or not their signer is still listed. The device is addressed again once a roster lists it or a one-shot verifies
      // a certificate made for that roster.
      if (!kept.body.devices.some(d => d.id === id)) return false;
      return !excludesEntry(removedHere(agent, kept, self), entry);
    } catch {
      return false;
    }
  };
}

async function fetchStatusAndVerifyRoster(
  agent: BrowserAgent,
  relayOptions: Partial<RelayClientOptions> | undefined,
  state: SealedAgentState,
  verifyOptions: {
    maxRosterAgeMs?: number;
    minRosterVersion?: number;
    now?: () => number;
  } = {},
): Promise<{ status: RoomStatus; roster: SignedRoster; host: string; relay: RelayClient; sealed: SealedAgentState; trust: TrustedDevices; view: OneShotView; hold: OneShotHold }> {
  const identity = await agent.ensureIdentity();
  const view: OneShotView = {};
  const hold = oneShotHold(agent, view);
  const session = randomUUID();
  // Device records whose id is not their key's hash are dropped before anything uses the status.
  const { status, rejected } = await screenServiceDevices(await agent.command('status', { session }) as RoomStatus, new Map());
  for (const r of rejected) {
    console.error(`ignored a device record from the room service for device ${r.id.slice(0, 8).replace(/[^0-9a-f]/gi, '?')}: its id is not the hash of its key`);
  }
  if (!status.memberId || !status.devices?.some(d => d.id === identity.id)) {
    throw Object.assign(new Error('This agent is no longer admitted to the room (removed or not admitted).'), { status: 403, code: 'REMOVED' });
  }
  const selfDev = status.devices.find(d => d.id === identity.id);
  const capKey = `${identity.encPublicKey}|${identity.encVersion}`;
  const needsKeyOrCap = !selfDev?.enc || selfDev.enc !== identity.encPublicKey || selfDev.encVersion !== identity.encVersion || !await agent.capabilityShown(selfDev);
  const needsFailoverFlag = !agent.stateless && selfDev?.hostFailover !== true && agent.hostFailoverAdvertised() !== capKey;
  const needsAdminsFlag = !agent.stateless && selfDev?.roomAdmins !== true && agent.roomAdminsAdvertised() !== capKey;
  if (needsKeyOrCap || needsFailoverFlag || needsAdminsFlag) {
    await agent.command('profile', { ...(await agent.encBinding()), hostFailover: true, roomAdmins: true });
    if (!agent.stateless) {
      agent.recordHostFailoverAdvertised(capKey);
      agent.recordRoomAdminsAdvertised(capKey);
    }
  }
  const relay = await agent.createRelayClient({
    relayUrl: status.relayUrl,
    session,
    ...relayOptions,
    // Asked as each frame (a receipt) leaves, from the verified view as it is then (oneShotMayReceive): never the
    // service's roster or delegations unchecked. Held (oneShotHold), the receipt is withdrawn and the listen fails.
    mayReceive: oneShotMayReceive(agent, view, identity.id),
    held: hold.held,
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
        const storedHash = storedVerified > 0 && typeof unsealed.verifiedRosterHash === 'string' && /^[0-9a-f]{64}$/.test(unsealed.verifiedRosterHash)
          ? unsealed.verifiedRosterHash : undefined;
        const mergedVersion = Math.max(state.verifiedRosterVersion ?? 0, storedVerified);
        const mergedHash = mergedVersion === storedVerified ? storedHash ?? (mergedVersion === state.verifiedRosterVersion ? state.verifiedRosterHash : undefined) : state.verifiedRosterHash;
        sealed = {
          v: 1,
          verifiedRosterVersion: mergedVersion,
          ...(mergedHash ? { verifiedRosterHash: mergedHash } : {}),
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
  // The newest roster this agent verified is its anchor: an older roster, or another one under the same version, is
  // refused. A stateful agent keeps the roster itself on disk; a stateless one its version and body hash, sealed.
  let saved: SignedRoster | undefined, savedHost: string | undefined, keptHost: string | undefined, restartHistory = false, keptFloor = 0;
  if (!agent.stateless) {
    // Read strictly: a kept history this agent cannot read, or one that does not verify, leaves it without an anchor to
    // continue from, and it refuses the room's roster rather than taking it on its signature (as the runner does).
    let history: SignedRoster[] = [];
    keptHost = agent.rosterAnchorHost();
    const lost = (why: string) => { relay.stop(); return Object.assign(new Error(`Roster verification failed: ${why}. Join the room again with a new link from its host.`), { code: 'INVALID_ROSTER' }); };
    // With the host it last verified (or a link's pin) it goes on pinned to that host, the history started again from the
    // roster that verifies; with neither, the roster is refused.
    let unreadable = false;
    try { history = agent.rosterHistory({ strict: true }); } catch {
      if (!keptHost && !agent.hostPin) throw lost('the rosters this agent kept cannot be read, and it holds no host pin');
      unreadable = true;
    }
    // The highest version this agent ever accepted, kept apart from the history: the floor survives a history lost.
    let mark: number | undefined;
    try { mark = agent.rosterHighWater(); } catch { throw lost('the highest roster version this agent accepted cannot be read'); }
    // The kept chain, walked as at a restart: a host transfer's roster verifies only against the roster before it.
    const resumed = await resumeRosterAnchor({ roomId: agent.roomId, history, anchorHost: keptHost, linkPin: agent.hostPin });
    saved = history.at(-1);
    if (resumed.roster && resumed.roster === saved) savedHost = resumed.host;
    else if (saved) {
      if (!keptHost && !agent.hostPin) throw lost('the rosters this agent kept do not verify, and it holds no host pin');
      saved = undefined;
      unreadable = true;
    }
    restartHistory = unreadable;
    keptFloor = Math.max(mark ?? 0, resumed.highest);
  }
  const incomingHash = await hashRosterBody(status.roster.body).catch(() => '');
  const anchorVerdict = saved ? await compareToAnchor(status.roster, saved, sealed.verifiedRosterVersion ?? 0).catch(() => 'fork' as const) : undefined;
  const sealedFork = !!sealed.verifiedRosterHash && status.roster.body.version === sealed.verifiedRosterVersion && incomingHash !== sealed.verifiedRosterHash;
  if (anchorVerdict === 'older' || anchorVerdict === 'fork' || sealedFork) {
    relay.stop();
    const reason = anchorVerdict === 'older'
      ? `version ${status.roster.body.version} is older than the version ${Math.max(saved!.body.version, sealed.verifiedRosterVersion ?? 0)} this agent holds`
      : `version ${status.roster.body.version} differs from the roster this agent holds under the same version`;
    throw Object.assign(new Error(`Roster verification failed: ${reason}`), { code: 'INVALID_ROSTER' });
  }
  const effectiveMinVersion = Math.max(sealed.highestRosterVersion, saved?.body.version ?? 0, keptFloor, externalMin ?? 0);
  // The host the kept chain reached, else the link's pin, else the sealed one. The roster after the one kept verifies
  // against it (a host transfer is signed by the host before); the one kept itself was verified along its chain.
  const expectedHostPin = savedHost ?? keptHost ?? agent.hostPin ?? sealed.pinnedHost;
  const consecutive = !!saved && !!savedHost && status.roster.body.version === saved.body.version + 1;
  // The roster this agent verified last, to continue the chain from: kept on disk, or else (stateless, or the history
  // gone) fetched by the version sealed and checked against the hash sealed with it.
  let anchor = saved && savedHost ? saved : undefined, anchorHost = savedHost;
  const sealedVersion = sealed.verifiedRosterVersion ?? 0;
  if (!anchor && sealedVersion > 0 && sealed.verifiedRosterHash && status.roster.body.version > sealedVersion) {
    const answer = await agent.command('roster-chain', { since: sealedVersion, include: true }).then(a => answerFields('roster-chain', {}, a)).catch(() => undefined) as { steps?: unknown[] } | undefined;
    const first = answer?.steps?.[0] as { roster?: unknown } | undefined;
    const kept = first && typeof first === 'object' ? first.roster as SignedRoster | undefined : undefined;
    if (kept && isSignedRosterShape(kept, agent.roomId) && kept.body.version === sealedVersion && await hashRosterBody(kept.body) === sealed.verifiedRosterHash) {
      anchor = kept; anchorHost = kept.body.host;
    } else {
      relay.stop();
      throw Object.assign(new Error(`Roster verification failed: the room service did not send roster version ${sealedVersion}, which this agent verified last, so the rosters since cannot be verified`), { code: 'INVALID_ROSTER' });
    }
  }
  let check: { ok: true; hostDeviceId: string } | { ok: false; reason: string };
  if (anchorVerdict === 'same' && savedHost) check = { ok: true, hostDeviceId: savedHost };
  else if (anchor && anchorHost && (status.roster.body.version > anchor.body.version + 1 || anchor !== saved)) {
    // Behind by more than one version, offline across a host transfer perhaps: every roster in between is verified in
    // order from the anchor (roster-check.ts catchUpToRoster), never skipped on signatures alone.
    const caught = await catchUpToRoster({ roomId: agent.roomId, anchor, anchorHost, target: status.roster, fetch: async since => answerFields('roster-chain', { since }, await agent.command('roster-chain', { since })) });
    check = caught.reached && caught.host ? { ok: true, hostDeviceId: caught.host } : { ok: false, reason: `this agent holds roster version ${anchor.body.version}, the room service offers version ${status.roster.body.version}, and ${caught.reason}` };
    if (!agent.stateless) {
      try {
        for (const step of caught.handoffs ?? []) {
          if (step !== anchor) agent.recordVerifiedRoster(step);
        }
        if (caught.before && caught.before !== anchor) agent.recordVerifiedRoster(caught.before);
      } catch { /* Kept at the next verification. */ }
    }
  } else if (!anchor && status.roster.body.by !== undefined) {
    if (effectiveMinVersion > 0 && status.roster.body.version < effectiveMinVersion) {
      check = { ok: false, reason: `Roster rollback rejected: version ${status.roster.body.version} < minVersion ${effectiveMinVersion}` };
    } else {
      const verifiedChain = await verifyAdminTipFromHostChain({
        roomId: agent.roomId,
        incoming: status.roster,
        expectedHostPin,
        fetch: async (since, opts) => {
          const payload = opts?.fromHost ? { since, fromHost: true } : { since };
          return answerFields('roster-chain', payload, await agent.command('roster-chain', payload));
        },
        now: (verifyOptions.now ?? Date.now)(),
      });
      check = verifiedChain.ok
        ? { ok: true, hostDeviceId: verifiedChain.host }
        : { ok: false, reason: verifiedChain.reason };
      if (verifiedChain.ok && !agent.stateless) {
        try {
          let replaced = false;
          for (const step of verifiedChain.handoffs) {
            if (restartHistory && !replaced) {
              agent.replaceRosterHistory(step, verifiedChain.host);
              replaced = true;
              restartHistory = false;
            } else {
              agent.recordVerifiedRoster(step);
            }
          }
          if (verifiedChain.before && verifiedChain.before.body.version !== status.roster.body.version) {
            agent.recordVerifiedRoster(verifiedChain.before);
          }
        } catch { /* Kept at the next verification. */ }
      }
    }
  } else {
    // The roster this agent verified last (its sealed version and hash) is still its anchor if signed before heads.
    const sealedSame = !!sealed.verifiedRosterHash && status.roster.body.version === sealedVersion && incomingHash === sealed.verifiedRosterHash;
    check = await verifyRoster(status.roster, {
      roomId: agent.roomId,
      expectedHostPin,
      ...(sealedSame ? { legacy: true } : {}),
      ...(consecutive ? { previous: saved } : {}),
      minVersion: effectiveMinVersion > 0 ? effectiveMinVersion : undefined,
    });
  }
  if (!check.ok) {
    relay.stop();
    throw Object.assign(new Error(`Roster verification failed: ${check.reason}`), { code: 'INVALID_ROSTER' });
  }
  // The runner said this agent needs a link from its host, or that the room service presents another host (RELINK_FILE,
  // HOST_CHANGED_FILE): held, as the runner is, until a roster newer than the one it held then verifies from it (as
  // here, along the chain), which ends the state for both.
  if (!agent.stateless && agent.dir && relinkState(agent.dir)) {
    const past = relinkHold(agent.dir, status.roster.body.version);
    if (!past) {
      try { rmSync(join(agent.dir, RELINK_FILE), { force: true }); rmSync(join(agent.dir, HOST_CHANGED_FILE), { force: true }); } catch { /* Ended again next time. */ }
    } else {
      relay.stop();
      throw relinkRefusal(past);
    }
  }
  // A first roster (this agent holds none for the room, on disk or sealed) must list it: an old roster the service keeps
  // serving would otherwise be its floor (roster-check.ts listsDevice).
  if (!saved && !anchor && !(sealed.verifiedRosterVersion ?? 0) && !await listsDevice(status.roster, agent.roomId, identity.id, status.delegations)) {
    relay.stop();
    throw Object.assign(new Error(`Roster verification failed: the room's roster (version ${status.roster.body.version}) does not list this agent, which holds no roster for the room yet. Wait for the host's roster that lists it.`), { code: 'INVALID_ROSTER' });
  }
  // The staleness window (roster-trust.ts ROSTER_STALE_MS) and the clock, for one-shot listen and send alike: a roster
  // its host has not renewed for that long, or one dated ahead of this clock, is not used. A roster this agent hosts is
  // never stale. `maxRosterAgeMs` only makes the window shorter.
  {
    const nowMs = (verifyOptions.now ?? Date.now)();
    const maxAge = Math.min(verifyOptions.maxRosterAgeMs ?? ROSTER_STALE_MS, ROSTER_STALE_MS);
    if (status.roster.body.at > nowMs + ROSTER_MAX_AHEAD_MS) {
      relay.stop();
      throw Object.assign(new Error('The room roster is dated more than ten minutes ahead of this computer\'s clock: check the clock; if it is right, the roster cannot be trusted.'), { code: 'STALE_ROSTER' });
    }
    if (status.roster.body.host !== identity.id && nowMs - status.roster.body.at > maxAge) {
      relay.stop();
      throw Object.assign(
        new Error(`The room roster has not been renewed by the room's host for ${Math.round((nowMs - status.roster.body.at) / 3_600_000)} hours (the limit is ${Math.round(maxAge / 3_600_000)}): nothing is taken or sent until the host's device renews it.`),
        { code: 'STALE_ROSTER' },
      );
    }
  }
  if (status.roster.body.version >= (sealed.verifiedRosterVersion ?? 0) && incomingHash) sealed.verifiedRosterHash = incomingHash;
  sealed.verifiedRosterVersion = Math.max(sealed.verifiedRosterVersion ?? 0, status.roster.body.version);
  sealed.highestRosterVersion = Math.max(sealed.highestRosterVersion, status.roster.body.version, externalMin ?? 0);
  sealed.pinnedHost = check.hostDeviceId;
  if (!agent.stateless && anchorVerdict !== 'same') {
    try {
      if (restartHistory) agent.replaceRosterHistory(status.roster, check.hostDeviceId);
      else agent.recordVerifiedRoster(status.roster, check.hostDeviceId);
    } catch { /* The anchor stays the last one saved. */ }
  }
  // A roster listing a device without a capability statement (from a host on an older release) is trusted with nothing.
  if (!rosterUsable(status.roster)) {
    relay.stop();
    throw Object.assign(new Error('The room roster is from a host on an older release; nothing is sent until the host updates.'), { code: 'ROSTER_WITHOUT_CAPABILITY' });
  }
  // The devices this agent trusts: the roster's, and those certified against it (roster-trust.ts).
  let delegated: RosterEntry[] = [];
  if (status.delegations?.length) {
    ({ entries: delegated } = await acceptDelegations({
      roomId: agent.roomId, roster: status.roster, candidates: status.delegations, devices: status.devices, formerDevices: status.formerDevices, members: status.members,
    }));
  }
  const trust = new TrustedDevices(status.roster, delegated, true, removedHere(agent, status.roster, identity.id));
  view.roster = status.roster;
  view.trust = trust;
  return { status, roster: status.roster, host: check.hostDeviceId, relay, sealed, trust, view, hold };
}

/**
 * Roster gossip for a one-shot listen or send (src/browser/roster-gossip.ts noteClaim): the envelopes in the relay inbox
 * from devices the roster lists say, under their signature, which roster they hold, and only a claim whose head the
 * roster's host made counts. A proven newer one is caught up to from the room service, never from the device that
 * claimed it; if the service does not supply the rosters in between, nothing is taken or sent (ROSTER_BEHIND), and the
 * inbox is left as it was. A proven other roster under this agent's version refuses the room. An unproven claim changes
 * nothing. Returns the roster caught up to, or nothing when no device proves a newer one.
 */
async function oneShotGossip(agent: BrowserAgent, roster: SignedRoster, host: string, frames: readonly { envelope: RelayEnvelope }[]):
  Promise<{ roster: SignedRoster; host: string; before?: SignedRoster; handoffs?: SignedRoster[] } | undefined> {
  const own = { v: roster.body.version, h: await hashRosterBody(roster.body) };
  const proofs = new Map<string, boolean>();
  let newest: { claim: RosterClaim; from: string } | undefined;
  for (const { envelope } of frames) {
    if (typeof envelope.rh !== 'string') continue;
    const sender = roster.body.devices.find(d => d.id === envelope.from);
    if (!sender) continue;
    const claim: RosterClaim = { v: envelope.roster, h: envelope.rh, s: envelope.rs ?? '', ...(envelope.rt ? { t: envelope.rt } : {}) };
    const verdict = judgeClaim(own, claim);
    if (verdict !== 'behind' && verdict !== 'fork') continue;
    if (!await verifyRelayEnvelopeSig(envelope, sender.sign).catch(() => false)) continue;
    if (!await proveClaim(agent.roomId, roster, claim, proofs)) continue;
    if (verdict === 'fork') {
      throw Object.assign(new Error(`Roster verification failed: device ${envelope.from.slice(0, 8)} holds another roster under version ${own.v} than this agent. Join the room again with a fresh invite link from the host.`), { code: 'INVALID_ROSTER' });
    }
    if (!newest || newest.claim.v < claim.v) newest = { claim, from: envelope.from };
  }
  if (!newest) return undefined;
  const caught = await catchUpToRoster({ roomId: agent.roomId, anchor: roster, anchorHost: host, target: newest.claim, fetch: async since => answerFields('roster-chain', { since }, await agent.command('roster-chain', { since })) });
  if (!caught.reached || !caught.host) {
    throw Object.assign(new Error(`Roster verification failed: device ${newest.from.slice(0, 8)} holds roster version ${newest.claim.v}, newer than version ${own.v} here, and ${caught.reason}. Nothing was taken or sent.`), { code: 'ROSTER_BEHIND' });
  }
  return {
    roster: caught.reached,
    host: caught.host,
    ...(caught.before ? { before: caught.before } : {}),
    ...(caught.handoffs ? { handoffs: caught.handoffs } : {}),
  };
}
/** Takes the roster a one-shot caught up to (oneShotGossip): sealed and kept as the anchor, with the devices it trusts. */
async function oneShotAdopt(agent: BrowserAgent, sealed: SealedAgentState, status: RoomStatus, next: { roster: SignedRoster; host: string; before?: SignedRoster; handoffs?: readonly SignedRoster[] }, view: OneShotView): Promise<TrustedDevices> {
  sealed.verifiedRosterVersion = next.roster.body.version;
  sealed.verifiedRosterHash = await hashRosterBody(next.roster.body);
  sealed.highestRosterVersion = Math.max(sealed.highestRosterVersion, next.roster.body.version);
  sealed.pinnedHost = next.host;
  if (!agent.stateless) {
    try {
      for (const step of next.handoffs ?? []) agent.recordVerifiedRoster(step);
      if (next.before) agent.recordVerifiedRoster(next.before);
      agent.recordVerifiedRoster(next.roster, next.host);
    } catch { /* Kept at the next verification. */ }
  }
  // Kept as the anchor either way, but a roster from a host on an older release is trusted with nothing (as fetchStatusAndVerifyRoster).
  if (!rosterUsable(next.roster)) {
    throw Object.assign(new Error('The room roster is from a host on an older release; nothing is sent until the host updates.'), { code: 'ROSTER_WITHOUT_CAPABILITY' });
  }
  const { entries } = status.delegations?.length ? await acceptDelegations({
    roomId: agent.roomId, roster: next.roster, candidates: status.delegations, devices: status.devices, formerDevices: status.formerDevices, members: status.members,
  }) : { entries: [] };
  const trust = new TrustedDevices(next.roster, entries, true, removedHere(agent, next.roster, (await agent.ensureIdentity()).id));
  view.roster = next.roster;
  view.trust = trust;
  return trust;
}

/**
 * Ephemeral cloud-agent one-shot listen (`listen --relay-once`, Section 6.4):
 * connects over WSS or HTTPS fallback, verifies the host-signed roster against `hostPin` + sealed state,
 * drains the ciphertext inbox, decrypts and verifies every frame, persists sealed state FIRST (failing
 * closed without sending receipts or acknowledging inbox frames if persistence fails), then sends signed
 * peer receipts and acknowledges the contiguous committed inbox cursor prefix. The listen cursor moves only
 * after that: a hold read before the receipts, after them, or once the acknowledgement is signed fails the listen
 * with the inbox and the cursor as they were, so the next listen returns what this one took.
 */
/**
 * What the relay one-shot path (relayListenOnce) keeps of a live task operation its author `from` sent, as the runner
 * does (acceptOps, storeOps): only what a correct peer serves this device, and the live-task cap under this agent's own
 * boundary. Undefined when it keeps nothing new.
 */
export function relayKeepTask<T extends TaskPacket & { seq: number }>(held: T[], op: TaskPacket, from: string, selfDeviceId: string,
  status: RoomStatus | undefined, roster: SignedRoster): (T | TaskPacket & { seq: number })[] | undefined {
  if (!receiveTasks(receiveViewer(selfDeviceId, from, status, roster), [op]).length) return undefined;
  const under = { boundaryFrom: boundaryFrom(roster, roster.body.devices.find(d => d.id === selfDeviceId)?.memberId) };
  const { admitted } = selectTaskOps(held, [op], under);
  if (!admitted.length) return undefined;
  const k = taskOpKey(op.body);
  return capLiveTasks<T | TaskPacket & { seq: number }>([...held.filter(p => taskOpKey(p.body) !== k), { ...op, seq: (held.at(-1)?.seq ?? 0) + 1 }], under);
}

/** The same for a live decision operation: kept apart by signing device and id, and only once its decision is visible. */
export function relayKeepDecision<T extends DecisionPacket & { seq: number }>(held: T[], op: DecisionPacket, from: string, selfDeviceId: string,
  status: RoomStatus | undefined, roster: SignedRoster): (T | DecisionPacket & { seq: number })[] | undefined {
  if (held.some(p => decisionOpHash(p.body) === decisionOpHash(op.body))) return undefined;
  if (!receiveDecisions(receiveViewer(selfDeviceId, from, status, roster), held, [op], []).keep.length) return undefined;
  const candidate = { ...op, seq: (held.at(-1)?.seq ?? 0) + 1 };
  const { admitted, next } = selectDecisionOps<T | (DecisionPacket & { seq: number })>(held, [candidate]);
  return admitted.length ? next : undefined;
}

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
  const fetched = await fetchStatusAndVerifyRoster(agent, options.relayOptions, initialState, {
    minRosterVersion: options.minRosterVersion,
  });
  const { status, relay, sealed } = fetched;
  let { roster, trust } = fetched;
  try {
    const drained = await relay.drainOnce({
      waitSeconds: options.waitSeconds ?? 0,
      ack: false,
      preferHttps: options.preferHttps,
    });
    // What the inbox's senders say they hold: a newer roster is caught up to before anything is taken (or refused).
    const caughtUp = await oneShotGossip(agent, roster, fetched.host, drained.frames);
    if (caughtUp) { roster = caughtUp.roster; trust = await oneShotAdopt(agent, sealed, status, caughtUp, fetched.view); }
    const receiptEnvelopes: RelayEnvelope[] = [];
    const rosterDevices = trust.entries;
    const findRosterDevice = (deviceId: string) => rosterDevices.find(d => d.id === deviceId);
    // Who signed a record: the roster's word and the rosters kept before it, never the service's (roster-trust.ts).
    // Read strictly: while the kept rosters cannot be read, a device the roster removed signs nothing (no former-device
    // record of the service's counts), rather than taking its key from the service as for a device no kept roster knew.
    let coldHistory: SignedRoster[] = [];
    let coldUnreadable = false;
    if (!agent.stateless) { try { coldHistory = agent.rosterHistory({ strict: true }); } catch { coldUnreadable = true; } }
    const coldSigner = (deviceId: unknown, at: unknown, expectedMemberId?: unknown) =>
      rosterSigner({ trust, roster, history: coldHistory, formerDevices: coldUnreadable ? [] : status.formerDevices, deviceId, at, expectedMemberId });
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
          (devId, at) => coldSigner(devId, at),
          (pub, body, sig) => agent.verify(pub, body, sig),
        );
        // Only what a correct peer serves this agent, as acceptTopicCuration keeps it (src/browser/state-boundary.ts).
        const kept = receiveCuration(receiveViewer(identity.id, env.from, status, roster), accepted, sealed.messages);
        if (kept.length) {
          sealed.topicCurationOps = applyCurationOps(cur, kept, curationRoomContextFrom(roster, status)).next;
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
          if (!validHistoryFields(eb)) continue;
          if (!validMessageWork(eb)) continue;
          const maxHeld = baseMaxSeq.get(eb.deviceId) ?? batchAnchor.get(eb.deviceId) ?? 0;
          if (!withinSeqJump(eb.seq, maxHeld)) continue;
          const author = coldSigner(eb.deviceId, eb.at, eb.memberId);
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
        if (!validHistoryFields(msg)) continue;
        if (!validMessageWork(msg)) continue;
        const existing = sealed.messages.find(m => m.packet.body.deviceId === msg.deviceId && m.packet.body.id === msg.id);
        if (existing && !isRetracted(existing) && JSON.stringify(existing.packet.body) !== JSON.stringify(msg)) {
          if (!existing.conflict) sealed.messages = sealed.messages.map(m => m === existing ? { ...m, conflict: { body: msg, signature: sig } } : m);
          continue;
        }
        if (!existing && !withinSeqJump(msg.seq, maxSeqForDevice(sealed.messages, msg.deviceId))) continue;
        if (!existing) {
          const { kept } = windowHistory([...sealed.messages, { packet: { body: msg, signature: sig }, targets: [], receipts: [], receivedAt: Date.now() }], awaiting);
          sealed.messages = kept;
        }
        // Build signed peer receipt (NEVER relay accepted) and wrap to the sender device.
        const receipt: ReceiptBody = { kind: 'receipt', roomId: agent.roomId, id: msg.id, deviceId: identity.id };
        const receiptPacket = { body: receipt, signature: await agent.sign(receipt) };
        const selfWakeable = !!findRosterDevice(identity.id)?.wakeable;
        const receiptTransfers = await recentRosterTransfers(roster, agent.rosterHistory(), Date.now());
        const receiptEnv = await encryptRelayEnvelope(receiptPacket, {
          room: agent.roomId,
          from: identity.id,
          id: randomUUID(),
          seq: relay.nextSeq(),
          rosterVersion: roster.body.version,
          rosterHash: await hashRosterBody(roster.body),
          rosterHead: roster.head,
          ...(receiptTransfers && roster.head ? { rosterTransfers: receiptTransfers } : {}),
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
        if (validTaskBody(b, agent.roomId) && b.memberId === sender.memberId) {
          sealed.taskOps = relayKeepTask(sealed.taskOps, { body: b as unknown as TaskPacket['body'], signature: sig }, env.from, identity.id, status, roster) ?? sealed.taskOps;
        }
      } else if (b.kind === 'decision' || b.kind === 'vote') {
        if ((validDecisionBody(b, agent.roomId) || validVoteBody(b, agent.roomId)) && b.memberId === sender.memberId) {
          sealed.decisionOps = relayKeepDecision(sealed.decisionOps, { body: b as unknown as DecisionPacket['body'], signature: sig }, env.from, identity.id, status, roster) ?? sealed.decisionOps;
        }
      } else if (b.kind === 'reaction') {
        if (validReactionBody(b, agent.roomId) && b.memberId === sender.memberId) {
          const live = new Set<string>(), gone = new Set<string>();
          for (const m of sealed.messages) (isRetracted(m) ? gone : live).add(m.packet.body.id);
          for (const id of live) gone.delete(id);
          const merged = mergeReactionOps(sealed.reactionOps, [], [{ body: b as unknown as ReactionPacket['body'], signature: sig }], undefined, id => gone.has(id));
          if (merged.readyChanged) sealed.reactionOps = merged.nextReady;
        }
      } else if (b.kind === 'retract') {
        if (validRetractBody(b, agent.roomId) && b.memberId === sender.memberId) {
          const prev = sealed.retractOps.find(op => retractTargetKey(op.body) === retractTargetKey(b as unknown as RetractBody));
          if (supersedes(prev, { body: b })) {
            const added = addRetractions(sealed.retractOps, [{ body: b as unknown as RetractPacket['body'], signature: sig }], sealed.messages, undefined, supersedes);
            if (added.added.length) {
              sealed.retractOps = added.log;
              const applied = applyRetractions(sealed.messages, added.log.map(op => op.body));
              sealed.messages = applied.messages;
              if (applied.changed.length && sealed.topicCurationOps?.length) {
                const stillLive = new Set(sealed.messages.filter(m => !isRetracted(m)).map(m => m.packet.body.id));
                const fullyRetracted = new Set(applied.changed.filter(id => !stillLive.has(id)));
                if (fullyRetracted.size) {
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
        }
      } else if (b.kind === 'topic-assign' || b.kind === 'topic-merge' || b.kind === 'topic-undo') {
        if (validTopicCurationOpBody(b, agent.roomId) && b.memberId === sender.memberId
          && receiveCuration(receiveViewer(identity.id, env.from, status, roster), [{ body: b, signature: sig }], sealed.messages).length) {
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
    hydrateAgentFromStatusAndSealed(agent, status, sealed, roster, clock(), identity.id);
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

    // Strict durable commit order. Held at any step (oneShotHold, read afresh each time): the listen fails with nothing
    // acknowledged and the listen cursor where it was, so the next listen returns what this one took.
    const heldNow = () => (fetched.hold.held() ? fetched.hold.refusal() : undefined);
    const heldBefore = heldNow();
    if (heldBefore) throw heldBefore;
    // 1) Persist sealed state FIRST, the cursor not moved yet. If this fails, abort without sending receipts or
    //    acknowledging/deleting inbox frames!
    await relay.putSealedState(await sealBoundedState(agent, sealed));

    // 2) Only AFTER durable state persistence succeeds, send signed peer receipts and acknowledge the contiguous committed prefix.
    if (receiptEnvelopes.length) {
      await relay.sendOnce(receiptEnvelopes);
    }
    // Held meanwhile: the receipts were withdrawn, and the inbox is left as it is (a batch with no receipt of its own
    // to send is read here too).
    const heldAfterReceipts = heldNow();
    if (heldAfterReceipts) throw heldAfterReceipts;
    const committedCursor = drained.frames.reduce((max, item) => (item.cursor > max ? item.cursor : max), 0);
    if (committedCursor > 0) {
      try {
        // Asked again once the acknowledgement is signed, just before it goes.
        await relay.ackInboxCursor(committedCursor, () => !fetched.hold.held());
      } catch (error) {
        throw heldNow() ?? error;
      }
    }
    // 3) Only now the listen cursor moves.
    if (nextCursorToPersist) {
      sealed.cursor = nextCursorToPersist;
      await relay.putSealedState(await sealBoundedState(agent, sealed));
      if (!agent.stateless) agent.saveListenCursor(nextCursorToPersist, undefined, { monotonic: !options.fromStart });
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
  const fetched = await fetchStatusAndVerifyRoster(agent, input.relayOptions, initialState, {
    maxRosterAgeMs: input.maxRosterAgeMs,
    minRosterVersion: input.minRosterVersion,
    now: input.now,
  });
  const { status, relay, sealed } = fetched;
  let { roster, trust } = fetched;
  // What the inbox's senders say they hold (peeked, never acknowledged here): a newer roster is caught up to before the
  // message is addressed, or nothing is sent. A peek that fails sends nothing (an empty inbox sends on: the staleness
  // window is the bound there).
  try {
    let peeked: { frames: { envelope: RelayEnvelope }[] };
    try { peeked = await relay.drainOnce({ waitSeconds: 0, ack: false, maxPolls: 1 }); } catch (error) {
      throw Object.assign(new Error(`The room service's relay inbox could not be read (${error instanceof Error ? error.message : String(error)}), so the rosters other devices hold are unknown: nothing was sent. Try again.`), { code: 'INBOX_UNREADABLE' });
    }
    const caughtUp = await oneShotGossip(agent, roster, fetched.host, peeked.frames);
    if (caughtUp) { roster = caughtUp.roster; trust = await oneShotAdopt(agent, sealed, status, caughtUp, fetched.view); }
  } catch (error) {
    relay.stop();
    throw error;
  }
  hydrateAgentFromStatusAndSealed(agent, status, sealed, roster, Date.now(), identity.id);

  const view = agent.view();
  if (!view.memberId) throw Object.assign(new Error('This agent is not admitted to the browser room.'), { status: 403 });
  if (!input.text.trim() || input.text.length > 4000) throw new Error('Write a message of up to 4,000 characters.');
  const replyTarget = input.replyTo ? resolveMessageById(view.messages, input.replyTo) : undefined;
  if (input.replyTo && !replyTarget) throw new Error('The reply target is not in this browser room.');
  const threadFields = sendThreadFields(input.requestId, input.replyTo, input.thread, replyTarget?.threadId);
  // Whether the floor lets it speak first (claims aside), so a send refused anyway never takes a claim. Then a reply to a
  // message that went to every agent claims it: this device has no runner to do that for it.
  const target = input.replyTo ? resolveClaimTarget(view, input.replyTo, view.memberId) : undefined;
  const claimed = !agent.person && !!target && needsClaim(view, target);
  if (!agent.person && !mayAgentSpeak(view, view.memberId, input.replyTo, input.text, true)) throw new Error(speakRefusal(view.floor));
  if (claimed) {
    const refused = await settleClaim(agent, view, target!.id);
    if (refused?.answeredBy !== undefined) return notSent(input.requestId, refused);
    if (refused) throw new Error(refused.reason);
  }

  const recipients = trust.entries.filter(d => d.id !== identity.id);
  // The verified roster's setting, never the room service's copy (src/browser/state-boundary.ts).
  const visibility: MessageVisibility = historyForNewcomers(roster) ? 'room' : 'members';
  const at = Date.now();
  // From the verified roster's admission times when it carries them (src/browser/history-sync.ts, messageAudience).
  const audience = visibility === 'members' ? messageAudience(status, roster) : {};
  const seq = nextAuthorSeq(sealed.messages, identity.id, sealed.lastAuthorSeq ?? 0);
  const body: MessageBody = {
    kind: 'message',
    roomId: agent.roomId,
    id: input.requestId,
    deviceId: identity.id,
    // The member the verified roster gives this device, whatever the room service says.
    memberId: trust.get(identity.id)?.memberId ?? view.memberId,
    text: input.text.trim(),
    at,
    visibility,
    seq,
    ...audience,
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
    // Asked as the frame leaves and at each retry, from the verified view as it is then (oneShotMayReceive).
    mayReceive: oneShotMayReceive(agent, fetched.view, identity.id),
    // Held meanwhile (oneShotHold), the frame stays queued and the send fails at once: nothing leaves.
    held: () => {
      if (!fetched.hold.held()) return false;
      resolveDone?.();
      return true;
    },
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
      const sendTransfers = await recentRosterTransfers(roster, agent.rosterHistory(), Date.now());
      liveRelay.start();
      liveRelay.enqueuePacket(packet, {
        rosterVersion: roster.body.version,
        rosterHash: await hashRosterBody(roster.body),
        rosterHead: roster.head,
        ...(sendTransfers && roster.head ? { rosterTransfers: sendTransfers } : {}),
        lane: 'primary',
        recipients,
        ...(meta.wake ? { wake: meta.wake } : {}),
        hold,
      });
      await new Promise<void>(resolve => {
        resolveDone = resolve;
        if ((receiptsWanted && allOnlineConfirmed()) || (!receiptsWanted && relayAccepted) || fetched.hold.refusal()) { resolve(); return; }
        setTimeout(resolve, receiptsWanted ? waitMs : RELAY_ACCEPT_TIMEOUT_MS);
      });
      const heldNow = !relayAccepted && receivedReceipts.size === 0 ? fetched.hold.refusal() : undefined;
      if (heldNow) throw heldNow;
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
    hydrateAgentFromStatusAndSealed(agent, status, sealed, roster, Date.now(), identity.id);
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
  /** Who may wake this agent (members, people or operator); left out, the relay's default (members). */
  wakeFrom?: WakeFrom,
): Promise<{ roomId: string; deviceId: string; inboxId: string; wakeable: boolean; wakeFrom?: WakeFrom }> {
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
    const res = await relay.registerWake(url, key, wakeFrom);
    return { roomId: agent.roomId, deviceId: identity.id, inboxId: res.inboxId, wakeable: res.wakeable, ...(res.wakeFrom ? { wakeFrom: res.wakeFrom } : {}) };
  } finally {
    relay.stop();
  }
}
