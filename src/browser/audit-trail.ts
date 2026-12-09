/**
 * Layer 1 In-Room E2EE Audit Trail (`src/browser/audit-trail.ts`).
 *
 * Pure, tree-shakeable, runtime-agnostic aggregator and verifiable exporter over locally held
 * signed P2P records (`SignedRoster` chain, `TaskBody`, `DecisionBody`/`VoteBody`,
 * `TopicCurationOpBody`, `VfsCommitBody`/`VfsTreeOpBody`, `RetractBody`, equivocation evidence,
 * and optional `MessageBody`).
 *
 * Zero DOM / Node / Bun-only imports — safe for both lazy browser chunks and bridge CLI.
 * NEVER statically import this module into the web app's eager `main` bundle.
 */
import type { TaskBody, TaskPacket } from './board';
import { COMPACT_AT } from './board';
import type { DecisionBody, DecisionPacket, VoteBody } from './decisions';
import { COMPACT_DECISIONS_AT } from './decisions';
import { MAX_STORED_MESSAGES } from './history';
import { analyzeHistory } from './history-sync';
import { deviceFingerprint, deviceId as deriveDeviceId, unbase64, verify } from './protocol';
import {
  canonicalJson,
  canonicalize,
  hashRosterBody,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from './relay-crypto';
import { verifyRoster } from './roster-crypto';
import { trimRosterHistoryPreservingHandoffs } from './roster-trust';
import type { RetractBody, RetractPacket } from './retractions';
import type { TopicCurationOpBody, TopicCurationPacket } from './topic-curation';
import { COMPACT_CURATION_AT } from './topic-curation';
import type { VfsCommitBody, VfsHistoryEntry, VfsTreeOpBody } from './vfs/engine';

export const AUDIT_TRAIL_VERSION = 1 as const;
export const MAX_ROSTER_HISTORY = 64;

export const AUDIT_CATEGORIES = [
  'membership',
  'tasks',
  'decisions',
  'topics',
  'documents',
  'moderation',
  'messages',
] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];
export type AuditActorRole = 'human' | 'agent';
export type AuditVerification = 'verified' | 'unverified' | 'chain-verified';

export type AuditProofKind =
  | 'roster'
  | 'task'
  | 'decision'
  | 'vote'
  | 'topic-curation'
  | 'vfs-commit'
  | 'vfs-tree-op'
  | 'retract'
  | 'message'
  | 'equivocation';

export type AuditProof = {
  kind: AuditProofKind;
  opId?: string;
  cid?: string;
  signature?: string;
  /** Exact UTF-8 JSON payload covered by `signature` (archival key-order preserving payload). */
  signedPayloadJson?: string;
  hash?: string;
  rosterVersion?: number;
  prevHash?: string;
  deviceSeq?: number;
  conflictingIds?: string[];
};

export type AuditEntry = {
  seq: number;
  at: number;
  category: AuditCategory;
  action: string;
  actorId: string;
  actorName: string;
  /** True when `actorName` is a generated ID fallback rather than a known display name. */
  actorNameFallback?: true;
  actorRole: AuditActorRole;
  operatorId?: string;
  operatorName?: string;
  deviceId?: string;
  deviceFingerprint?: string;
  targetKind?: string;
  targetId?: string;
  targetLabel?: string;
  summary: string;
  /** Structured parameters enabling localized rendering in UI without re-parsing English `summary`. */
  params?: Record<string, string | number>;
  /**
   * Local verification conclusion computed by the exporting client from its retained rosters and room status.
   * In JSONL/CSV exports this reflects what the exporter's client concluded, not independent reader re-verification.
   */
  verification: AuditVerification;
  proof?: AuditProof;
};

export type AuditCoverage = {
  localOnly: true;
  rosterSnapshots: number;
  rosterChainContinuous: boolean;
  rosterReachesGenesis: boolean;
  earliestRosterVersion?: number;
  latestRosterVersion?: number;
  messagesTotal: number;
  messagesIncluded: boolean;
  messagesWindowed: boolean;
  tasksCompactedLikely: boolean;
  decisionsCompactedLikely: boolean;
  topicsCompactedLikely: boolean;
  hasVfs: boolean;
  vfsHistoryTruncated?: boolean;
};

export type AuditMessageInput = {
  packet: {
    body: {
      kind: 'message';
      roomId: string;
      id: string;
      deviceId: string;
      memberId: string;
      text: string;
      at: number;
      replyTo?: string;
      threadId?: string;
      surface?: string;
      topicTag?: string;
      visibility?: string;
      seq?: number;
      attachments?: readonly { id: string; name: string; sha256: string; size: number; type: string }[];
      offers?: readonly { id: string; name: string; size: number; manifest: string }[];
    };
    signature: string;
  };
  retracted?: true;
  receivedAt?: number;
  conflict?: AuditMessageInput['packet'];
};

export type AuditMemberInfo = {
  id: string;
  name?: string;
  role?: 'human' | 'agent';
  operatorId?: string;
};

export type AuditDeviceInfo = {
  id: string;
  memberId: string;
  label?: string;
  publicKey?: string;
  role?: 'human' | 'agent';
  operatorId?: string;
  retiredAt?: number;
  revoked?: boolean;
  priorMembers?: readonly { memberId: string; retiredAt?: number }[];
};

export type AuditVfsCommitInput =
  | (VfsCommitBody & { cid?: string; signature?: string; verifiedByEngine?: boolean })
  | (VfsHistoryEntry & { cid?: string; signature?: string; verifiedByEngine?: boolean });

export type AuditVfsTreeOpInput = VfsTreeOpBody & {
  cid?: string;
  opHash?: string;
  signature?: string;
  verifiedByEngine?: boolean;
};

export type AuditRoomInput = {
  roomId: string;
  roomTitle?: string;
  selfDeviceId?: string;
  selfMemberId?: string;
  ownerId?: string;
  members?: readonly AuditMemberInfo[];
  formerMembers?: readonly AuditMemberInfo[];
  devices?: readonly AuditDeviceInfo[];
  formerDevices?: readonly AuditDeviceInfo[];
  rosterHistory?: readonly SignedRoster[];
  latestRoster?: SignedRoster;
  taskOps?: readonly (TaskPacket | { body: TaskBody; signature?: string })[];
  decisionOps?: readonly (DecisionPacket | { body: DecisionBody | VoteBody; signature?: string })[];
  topicCurationOps?: readonly (TopicCurationPacket | { body: TopicCurationOpBody; signature?: string })[];
  retractOps?: readonly (RetractPacket | { body: RetractBody; signature?: string })[];
  vfsCommits?: readonly AuditVfsCommitInput[];
  vfsTreeOps?: readonly AuditVfsTreeOpInput[];
  vfsHistoryTruncated?: boolean;
  messages?: readonly AuditMessageInput[];
};

export type AuditBuildOptions = {
  /** Include chat messages (excluded by default). */
  includeMessages?: boolean;
  /** Attach cryptographic proof metadata (signatures, signed payloads, hashes, op IDs) to entries. */
  includeProofs?: boolean;
  /** Verify P2P ECDSA signatures against known signer public keys when present (default: true). */
  verifySignatures?: boolean;
};

export type AuditTrailResult = {
  roomId: string;
  roomTitle?: string;
  entries: AuditEntry[];
  coverage: AuditCoverage;
  rosterVersion?: number;
  rosterHash?: string;
};

export type ExportAuditJsonlOptions = {
  exportedAt?: number;
  exporterDeviceId?: string;
  /** Exporter-claimed member ID recorded in the manifest (not independently checked by `verifyAuditJsonl`). */
  exporterMemberId?: string;
  includeMessages?: boolean;
  includeProofs?: boolean;
  /** Optional ECDSA P-256 signing callback to sign the final JSONL integrity footer. */
  sign?: SignFn;
  /** Optional verified SignedRoster snapshots embedded in the manifest when `includeProofs: true`. */
  rosterChain?: readonly SignedRoster[];
};

export type ExportAuditJsonlResult = {
  content: string;
  chainHash: string;
  eventCount: number;
  signed: boolean;
};

export type VerifyAuditJsonlOptions = {
  exporterPublicKey?: string;
};

export type VerifyAuditJsonlResult =
  | {
      ok: true;
      roomId: string;
      eventCount: number;
      chainHash: string;
      /** `'verified'` only when an exporter public key was provided and cryptographically verified the footer. */
      status: 'verified' | 'integrity-only';
      /** True only when the footer signature was cryptographically verified. */
      signed: boolean;
      signatureVerified: boolean;
    }
  | { ok: false; reason: string };

export type ExportAuditCsvOptions = {
  includeMessages?: boolean;
  includeProofs?: boolean;
};

const JSONL_DOMAIN = 'meshrooms-audit-jsonl-v1';
const BASE64_P256_KEY_LEN = 88;
const BASE64_P256_SIG_LEN = 88;
const FORMULA_START_RE = /^(?:[=+\-@\t\r]|\s+[=+\-@])/;
const FORMULA_AFTER_DELIM_RE = /([;\t])(?=[ \f\v]*[=+\-@\t\r])/g;
const textEncoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function truncateText(value: string, max = 100): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function safeDeviceFingerprint(deviceId: string | undefined): string | undefined {
  if (!deviceId || deviceId.length < 8) return undefined;
  return deviceFingerprint(deviceId);
}

/** Validates a persisted `SignedRoster` snapshot shape for bounded local history storage. */
export function isSignedRosterShape(value: unknown, roomId?: string): value is SignedRoster {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Partial<SignedRoster>;
  if (typeof r.signature !== 'string' || !r.signature) return false;
  const b = r.body;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  if (b.v !== 1 || typeof b.room !== 'string' || (roomId !== undefined && b.room !== roomId)) return false;
  if (typeof b.version !== 'number' || !Number.isSafeInteger(b.version) || b.version < 1) return false;
  if (typeof b.prev !== 'string' || typeof b.host !== 'string') return false;
  if (typeof b.at !== 'number' || !Number.isSafeInteger(b.at) || b.at <= 0) return false;
  if (!Array.isArray(b.devices) || !Array.isArray(b.removed)) return false;
  return true;
}

export { trimRosterHistoryPreservingHandoffs };

/**
 * Merges a newly verified `SignedRoster` snapshot into a bounded local history list (oldest -> newest by version).
 * Pure & idempotent: duplicate versions are ignored, versions are kept strictly sorted ascending, and at most
 * `max` (default 64) snapshots are retained while preserving recent host-transfer boundary pairs.
 */
export function appendRosterHistory(
  history: readonly SignedRoster[],
  incoming: SignedRoster,
  max = MAX_ROSTER_HISTORY,
  priorityVersions?: ReadonlySet<number>,
): SignedRoster[] {
  const byVersion = new Map<number, SignedRoster>();
  for (const snap of history) {
    if (isSignedRosterShape(snap, incoming.body.room)) {
      byVersion.set(snap.body.version, snap);
    }
  }
  const existing = byVersion.get(incoming.body.version);
  if (existing && existing.signature === incoming.signature) {
    const sorted = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version);
    return trimRosterHistoryPreservingHandoffs(sorted, max, priorityVersions);
  }
  byVersion.set(incoming.body.version, incoming);
  const sorted = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version);
  return trimRosterHistoryPreservingHandoffs(sorted, max, priorityVersions);
}

type VerifiedDeviceRecord = {
  publicKey: string;
  memberId: string;
  role: AuditActorRole;
  operatorId?: string;
  /** Inclusive lower timestamp bound for an interval opened after a prior removal/revocation. */
  validFrom?: number;
  revoked?: boolean;
  retiredAt?: number;
  fromVerifiedRoster?: boolean;
};

type ActorDirectory = {
  memberNames: Map<string, string>;
  memberRoles: Map<string, AuditActorRole>;
  memberOperators: Map<string, string>;
  /** All verified (deviceId -> memberId) tenure intervals in chronological order (supports voluntary leave, rejoin, and companion re-link). */
  deviceTenures: Map<string, VerifiedDeviceRecord[]>;
  /** Authoritative latest memberId held by each deviceId (fallback when an op's claimed memberId is not a valid tenure). */
  deviceLatestMember: Map<string, string>;
  ownerId?: string;
};

async function keyMatchesDeviceId(deviceId: string, publicKey: string | undefined): Promise<boolean> {
  if (!publicKey || publicKey.length !== BASE64_P256_KEY_LEN) return false;
  try {
    return (await deriveDeviceId(publicKey)) === deviceId;
  } catch {
    return false;
  }
}

function recordDeviceTenureInterval(
  deviceTenures: Map<string, VerifiedDeviceRecord[]>,
  deviceLatestMember: Map<string, string>,
  deviceId: string,
  record: VerifiedDeviceRecord,
  isLatest: boolean,
  reopenAt?: number,
): void {
  const list = deviceTenures.get(deviceId) ?? [];
  const last = list.at(-1);
  if (
    last &&
    last.memberId === record.memberId &&
    last.retiredAt === undefined &&
    !last.revoked &&
    record.retiredAt === undefined &&
    !record.revoked
  ) {
    // Same still-open tenure interval: update key/role/operator metadata in place.
    list[list.length - 1] = {
      ...last,
      ...record,
      fromVerifiedRoster: last.fromVerifiedRoster || record.fromVerifiedRoster,
    };
  } else {
    // Open a fresh interval (new member, first sighting, or re-admission after a prior removal/revocation).
    const validFrom =
      reopenAt !== undefined && last && (last.retiredAt !== undefined || last.revoked)
        ? Math.max(reopenAt, last.retiredAt !== undefined ? last.retiredAt + 1 : reopenAt)
        : record.validFrom;
    list.push({
      ...record,
      ...(validFrom !== undefined ? { validFrom } : {}),
    });
  }
  deviceTenures.set(deviceId, list);
  if (isLatest) {
    deviceLatestMember.set(deviceId, record.memberId);
  }
}

function findMatchingTenure(
  dir: Pick<ActorDirectory, 'deviceTenures'>,
  deviceId: string | undefined,
  claimedMemberId: string | undefined,
  at?: number,
): VerifiedDeviceRecord | undefined {
  if (!deviceId) return undefined;
  const tenures = dir.deviceTenures.get(deviceId);
  if (!tenures || tenures.length === 0) return undefined;
  if (claimedMemberId === undefined) return tenures.at(-1);
  for (let i = tenures.length - 1; i >= 0; i--) {
    const t = tenures[i]!;
    if (t.memberId !== claimedMemberId) continue;
    if (t.validFrom !== undefined && at !== undefined && at < t.validFrom) continue;
    if (t.revoked && (t.retiredAt === undefined || (at !== undefined && at > t.retiredAt))) continue;
    if (!t.revoked && t.retiredAt !== undefined && at !== undefined && at > t.retiredAt) continue;
    return t;
  }
  return undefined;
}

function latestDeviceTenure(dir: Pick<ActorDirectory, 'deviceTenures' | 'deviceLatestMember'>, deviceId: string | undefined): VerifiedDeviceRecord | undefined {
  if (!deviceId) return undefined;
  const tenures = dir.deviceTenures.get(deviceId);
  if (!tenures || tenures.length === 0) return undefined;
  const latestMember = dir.deviceLatestMember.get(deviceId);
  if (latestMember) {
    for (let i = tenures.length - 1; i >= 0; i--) {
      if (tenures[i]!.memberId === latestMember) return tenures[i]!;
    }
  }
  return tenures.at(-1);
}

async function buildActorDirectory(input: AuditRoomInput, verifiedRosters: readonly SignedRoster[]): Promise<ActorDirectory> {
  const memberNames = new Map<string, string>();
  const memberRoles = new Map<string, AuditActorRole>();
  const memberOperators = new Map<string, string>();
  const deviceTenures = new Map<string, VerifiedDeviceRecord[]>();
  const deviceLatestMember = new Map<string, string>();

  // Any device appearing in at least one cryptographically verified SignedRoster's active `devices` list
  // derives its signer tenures strictly from verified rosters — unsigned room status `devices`/`formerDevices`
  // cannot rebind it to another member or impose sticky revocations on a roster-active device (R4-S2).
  const rosterAttestedDevices = new Set<string>();
  for (const snap of verifiedRosters) {
    for (const dev of snap.body.devices) {
      rosterAttestedDevices.add(dev.id);
    }
  }

  // 1. Seed display names/roles from former members, and tenures ONLY for devices absent from all verified rosters.
  for (const m of input.formerMembers ?? []) {
    if (m.name) memberNames.set(m.id, m.name);
    if (m.role) memberRoles.set(m.id, m.role);
    if (m.operatorId) memberOperators.set(m.id, m.operatorId);
  }
  for (const d of input.formerDevices ?? []) {
    const role: AuditActorRole = d.role ?? memberRoles.get(d.memberId) ?? (d.memberId === input.ownerId ? 'human' : 'agent');
    // With a verified roster, a former device only it names as removed (roster-trust.ts rosterSigner).
    const namedRemoved = !verifiedRosters.length || !!verifiedRosters.at(-1)?.body.removed.some(r => r.id === d.id);
    if (!rosterAttestedDevices.has(d.id) && namedRemoved && (await keyMatchesDeviceId(d.id, d.publicKey))) {
      recordDeviceTenureInterval(
        deviceTenures,
        deviceLatestMember,
        d.id,
        {
          publicKey: d.publicKey!,
          memberId: d.memberId,
          role,
          ...(d.operatorId ? { operatorId: d.operatorId } : {}),
          ...(d.revoked ? { revoked: true } : {}),
          ...(d.retiredAt !== undefined ? { retiredAt: d.retiredAt } : {}),
        },
        !deviceLatestMember.has(d.id),
      );
    }
    if (d.operatorId && !memberOperators.has(d.memberId)) memberOperators.set(d.memberId, d.operatorId);
  }

  // 2. Apply active status display names/roles, and tenures ONLY for devices absent from all verified rosters.
  for (const m of input.members ?? []) {
    if (m.name) memberNames.set(m.id, m.name);
    if (m.role) memberRoles.set(m.id, m.role);
    if (m.operatorId) memberOperators.set(m.id, m.operatorId);
  }
  // Collect retirement end dates reported on status `priorMembers` (used only to shorten/bound prior tenures already
  // attested by verified rosters — unsigned status `priorMembers` can never mint a new signer tenure on its own).
  const priorRetiredAt = new Map<string, number>();
  for (const d of input.devices ?? []) {
    const role: AuditActorRole = d.role ?? memberRoles.get(d.memberId) ?? (d.memberId === input.ownerId ? 'human' : 'agent');
    if (await keyMatchesDeviceId(d.id, d.publicKey)) {
      for (const prior of d.priorMembers ?? []) {
        if (typeof prior.retiredAt === 'number' && Number.isFinite(prior.retiredAt)) {
          const key = `${d.id}:${prior.memberId}`;
          const prev = priorRetiredAt.get(key);
          priorRetiredAt.set(key, prev !== undefined ? Math.min(prev, prior.retiredAt) : prior.retiredAt);
        }
      }
      // With a verified roster, a device only the room service lists signs nothing here (roster-trust.ts packetSender).
      if (!rosterAttestedDevices.has(d.id) && !verifiedRosters.length) {
        recordDeviceTenureInterval(
          deviceTenures,
          deviceLatestMember,
          d.id,
          {
            publicKey: d.publicKey!,
            memberId: d.memberId,
            role,
            ...(d.operatorId ? { operatorId: d.operatorId } : {}),
          },
          true,
        );
      }
    }
    if (d.operatorId) memberOperators.set(d.memberId, d.operatorId);
  }

  // 3. Apply ONLY cryptographically verified SignedRoster snapshots (oldest -> newest) as time-bounded intervals.
  // Rejected/forged roster snapshots are NEVER passed here and cannot lend keys or roles.
  for (const snap of verifiedRosters) {
    const activeInSnap = new Set<string>();
    for (const dev of snap.body.devices) {
      activeInSnap.add(dev.id);
      memberRoles.set(dev.memberId, dev.role);
      if (dev.operatorId) memberOperators.set(dev.memberId, dev.operatorId);
      recordDeviceTenureInterval(
        deviceTenures,
        deviceLatestMember,
        dev.id,
        {
          publicKey: dev.sign,
          memberId: dev.memberId,
          role: dev.role,
          ...(dev.operatorId ? { operatorId: dev.operatorId } : {}),
          fromVerifiedRoster: true,
        },
        true,
        snap.body.at,
      );
    }
    for (const rem of snap.body.removed) {
      if (activeInSnap.has(rem.id)) continue;
      const list = deviceTenures.get(rem.id);
      if (list && list.length > 0) {
        const target = list.at(-1)!;
        if (target.retiredAt === undefined) {
          target.retiredAt = rem.at;
        } else {
          target.retiredAt = Math.min(target.retiredAt, rem.at);
        }
        if (rem.revoked) target.revoked = true;
      }
    }
  }

  // Apply known retirement end dates from unsigned status `priorMembers` onto roster-backed prior tenures
  // (e.g. when a departure roster between v1 and v3 was outside the local retention window).
  // Note: status end dates are unsigned and can only shorten (never extend) a roster-recorded end date.
  for (const [key, retiredAt] of priorRetiredAt) {
    const sepIdx = key.indexOf(':');
    const devId = key.slice(0, sepIdx);
    const memberId = key.slice(sepIdx + 1);
    if (deviceLatestMember.get(devId) === memberId) continue;
    const list = deviceTenures.get(devId);
    if (!list) continue;
    for (const tenure of list) {
      if (tenure.memberId !== memberId) continue;
      tenure.retiredAt = tenure.retiredAt !== undefined ? Math.min(tenure.retiredAt, retiredAt) : retiredAt;
    }
  }

  if (input.ownerId && !memberRoles.has(input.ownerId)) {
    memberRoles.set(input.ownerId, 'human');
  }

  return { memberNames, memberRoles, memberOperators, deviceTenures, deviceLatestMember, ownerId: input.ownerId };
}

function resolveActor(
  dir: ActorDirectory,
  claimedMemberId: string | undefined,
  deviceId: string | undefined,
  fallbackRole?: AuditActorRole,
  at?: number,
): {
  actorId: string;
  actorName: string;
  actorNameFallback?: true;
  actorRole: AuditActorRole;
  operatorId?: string;
  operatorName?: string;
  deviceId?: string;
  deviceFingerprint?: string;
} {
  // Match a verified tenure for (deviceId, claimedMemberId, at) first so rejoined devices keep prior member attribution;
  // otherwise derive identity from the device's authoritative latest tenure so an op cannot spoof another member.
  const devInfo =
    (claimedMemberId ? findMatchingTenure(dir, deviceId, claimedMemberId, at) : undefined) ??
    latestDeviceTenure(dir, deviceId);
  const resolvedMemberId = devInfo?.memberId || claimedMemberId || deviceId || 'unknown';
  // Fail closed to 'agent' when role is unknown (matching topic-curation.ts), unless caller supplies explicit host role.
  const actorRole: AuditActorRole =
    devInfo?.role ??
    dir.memberRoles.get(resolvedMemberId) ??
    (resolvedMemberId === dir.ownerId ? 'human' : undefined) ??
    fallbackRole ??
    'agent';
  const knownName = dir.memberNames.get(resolvedMemberId);
  const actorName = knownName ?? `Member ${shortId(resolvedMemberId)}`;
  const operatorId = actorRole === 'agent' ? (devInfo?.operatorId ?? dir.memberOperators.get(resolvedMemberId)) : undefined;
  // Only populate `operatorName` when a real display name is known locally (no English "Member …" fallback).
  const operatorName = operatorId ? dir.memberNames.get(operatorId) : undefined;
  const fp = safeDeviceFingerprint(deviceId);
  return {
    actorId: resolvedMemberId,
    actorName,
    ...(!knownName ? { actorNameFallback: true as const } : {}),
    actorRole,
    ...(operatorId ? { operatorId } : {}),
    ...(operatorName ? { operatorName } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(fp ? { deviceFingerprint: fp } : {}),
  };
}

function formatTaskStage(body: TaskBody): string {
  if (body.removed) return 'removed';
  if (body.status === 'doing' && body.review) return 'review';
  return body.status;
}

type RawAuditEntry = Omit<AuditEntry, 'seq'> & { _sortKey: string };

function isVfsHistoryEntry(entry: AuditVfsCommitInput): entry is VfsHistoryEntry & { cid?: string; signature?: string; verifiedByEngine?: boolean } {
  return 'authorMemberId' in entry;
}

type EvaluatedRoster = {
  snap: SignedRoster;
  hash: string;
  accepted: boolean;
  verification: AuditVerification;
  prevSnap?: SignedRoster;
};

async function evaluateRosterChain(
  roomId: string,
  rosters: readonly SignedRoster[],
): Promise<{
  evaluated: EvaluatedRoster[];
  verifiedRosters: SignedRoster[];
  rosterChainContinuous: boolean;
  rosterReachesGenesis: boolean;
  latestRosterHash?: string;
}> {
  const evaluated: EvaluatedRoster[] = [];
  const verifiedRosters: SignedRoster[] = [];

  let rosterChainContinuous = false;
  let rosterReachesGenesis = false;
  let latestRosterHash: string | undefined;
  let prevVerified: SignedRoster | undefined;
  let prevChainVerified = false;
  // A marked roster (relay-crypto.ts RosterBody.hv) was verified: no roster without the mark counts after it.
  let markedSeen = false;

  for (let i = 0; i < rosters.length; i++) {
    const snap = rosters[i]!;
    const consecutive = prevVerified !== undefined && snap.body.version === prevVerified.body.version + 1;

    let check;
    if (markedSeen && snap.body.hv !== 1) {
      // A roster without the head mark after a marked one is refused everywhere (roster-crypto.ts verifyRoster): across
      // a version gap too, it is shown as refused, never as verified.
      check = { ok: false as const, reason: 'Roster has no head' };
    } else if (prevVerified === undefined) {
      check = await verifyRoster(snap, { roomId, legacy: true });
    } else if (consecutive) {
      check = await verifyRoster(snap, { roomId, previous: prevVerified, legacy: true });
    } else {
      // Non-consecutive gap (e.g. tab reloaded after a missed host transfer): verify this snapshot's own
      // host signature and key bindings (matching peers.ts ingest), while marking the chain non-continuous.
      check = await verifyRoster(snap, { roomId, legacy: true });
    }

    const accepted = check.ok;
    const snapHash = check.ok ? check.hash : await hashRosterBody(snap.body);

    let verification: AuditVerification;
    if (!accepted) {
      verification = 'unverified';
      rosterChainContinuous = false;
      prevChainVerified = false;
    } else if (prevVerified === undefined) {
      if (snap.body.version === 1) {
        verification = 'chain-verified';
        rosterReachesGenesis = true;
        rosterChainContinuous = true;
        prevChainVerified = true;
      } else {
        // First retained snapshot is > v1: nothing links it back to genesis.
        verification = 'verified';
        rosterReachesGenesis = false;
        rosterChainContinuous = false;
        prevChainVerified = false;
      }
    } else if (consecutive) {
      verification = prevChainVerified ? 'chain-verified' : 'verified';
    } else {
      // Valid host-signed snapshot after a version gap (never 'chain-verified').
      verification = 'verified';
      rosterChainContinuous = false;
      prevChainVerified = false;
    }

    const prevForDiff = prevVerified ?? (i > 0 ? rosters[i - 1] : undefined);
    evaluated.push({ snap, hash: snapHash, accepted, verification, prevSnap: prevForDiff });

    if (accepted && check.ok) {
      verifiedRosters.push(snap);
      latestRosterHash = snapHash;
      prevVerified = snap;
      if (snap.body.hv === 1) markedSeen = true;
    }
  }

  return { evaluated, verifiedRosters, rosterChainContinuous, rosterReachesGenesis, latestRosterHash };
}

/**
 * Pure deterministic aggregator over all locally held signed P2P records in a room.
 * Chat messages are excluded unless `options.includeMessages === true`.
 * Cryptographic proofs are omitted unless `options.includeProofs === true`.
 */
/**
 * Topic assignments and deletions shown only on what this device holds: an operation on a message, task or decision it
 * does not hold (one from before it joined that a peer pushed, say) is stored, never shown. Topic merges are kept.
 */
export function heldTargetsOnly(input: AuditRoomInput): AuditRoomInput {
  const messages = new Set((input.messages ?? []).map(m => m.packet.body.id));
  const copies = new Set((input.messages ?? []).map(m => `${(m.packet.body as { deviceId?: string }).deviceId}:${m.packet.body.id}`));
  const tasks = new Set((input.taskOps ?? []).map(p => p.body.taskId));
  const decisions = new Set((input.decisionOps ?? []).map(p => `${p.body.createdBy}:${p.body.decisionId}`));
  const held = (kind: string, id: string) => (kind === 'message' ? messages : kind === 'task' ? tasks : kind === 'decision' ? decisions : undefined)?.has(id) === true;
  return {
    ...input,
    topicCurationOps: (input.topicCurationOps ?? []).filter(p => {
      const b = p.body as { kind: string; scope?: string; targetKind?: string; targetId?: string };
      const assigns = b.kind === 'topic-assign' || (b.kind === 'topic-undo' && b.scope === 'assign');
      return !assigns || (b.targetKind !== undefined && b.targetId !== undefined && held(b.targetKind, b.targetId));
    }),
    retractOps: (input.retractOps ?? []).filter(p => (p.body.targetDeviceId !== undefined
      ? copies.has(`${p.body.targetDeviceId}:${p.body.target}`) : messages.has(p.body.target))),
  };
}

export async function buildAuditTrail(
  shown: AuditRoomInput,
  options: AuditBuildOptions = {},
): Promise<AuditTrailResult> {
  const input = heldTargetsOnly(shown);
  const includeMessages = options.includeMessages === true;
  const includeProofs = options.includeProofs === true;
  const shouldVerifySignatures = options.verifySignatures !== false;

  // 1. Collect, validate shape, deduplicate, sort, and cryptographically evaluate SignedRoster snapshots FIRST.
  const rosterMap = new Map<number, SignedRoster>();
  for (const snap of input.rosterHistory ?? []) {
    if (isSignedRosterShape(snap, input.roomId)) {
      rosterMap.set(snap.body.version, snap);
    }
  }
  if (input.latestRoster && isSignedRosterShape(input.latestRoster, input.roomId)) {
    rosterMap.set(input.latestRoster.body.version, input.latestRoster);
  }
  const rosters = [...rosterMap.values()].sort((a, b) => a.body.version - b.body.version);
  const {
    evaluated: evaluatedRosters,
    verifiedRosters,
    rosterChainContinuous,
    rosterReachesGenesis,
    latestRosterHash,
  } = await evaluateRosterChain(input.roomId, rosters);

  // Build trusted actor/key directory strictly from VERIFIED roster snapshots (+ key-checked room status metadata).
  const dir = await buildActorDirectory(input, verifiedRosters);

  const rawEntries: RawAuditEntry[] = [];

  // Verification helper enforcing:
  // - known non-revoked signing key whose SHA-256 equals deviceId (verified roster or key-checked room status)
  // - strict memberId tenure binding (including voluntary leave + rejoin priorMembers)
  // - real ECDSA P-256 verification over `body`
  const verifyOp = async (
    deviceId: string | undefined,
    expectedMemberId: string | undefined,
    body: unknown,
    signature: string | undefined,
    at: number,
  ): Promise<AuditVerification> => {
    if (!signature || !deviceId) return 'unverified';
    const dev = findMatchingTenure(dir, deviceId, expectedMemberId, at);
    if (!dev || !dev.publicKey) return 'unverified';
    if (!shouldVerifySignatures) return 'verified';
    if (dev.publicKey.length !== BASE64_P256_KEY_LEN || signature.length !== BASE64_P256_SIG_LEN) {
      return 'unverified';
    }
    try {
      const ok = await verify(dev.publicKey, body, signature);
      return ok ? 'verified' : 'unverified';
    } catch {
      return 'unverified';
    }
  };

  // 2. Emit membership events from evaluated SignedRoster chain snapshots.
  for (let i = 0; i < evaluatedRosters.length; i++) {
    const { snap, hash: snapHash, verification, prevSnap } = evaluatedRosters[i]!;
    const hostEntry = snap.body.devices.find(d => d.id === snap.body.host);
    const hostActor = resolveActor(dir, hostEntry?.memberId ?? input.ownerId, snap.body.host, 'human', snap.body.at);
    const baseProof: AuditProof = {
      kind: 'roster',
      rosterVersion: snap.body.version,
      hash: snapHash,
      prevHash: snap.body.prev,
      signature: snap.signature,
    };

    if (!prevSnap) {
      const uniqueMembers = new Set(snap.body.devices.map(d => d.memberId));
      const action = snap.body.version === 1 ? 'roster.genesis' : 'roster.snapshot';
      const removedNote = snap.body.removed.length ? `, ${snap.body.removed.length} removed` : '';
      rawEntries.push({
        at: snap.body.at,
        category: 'membership',
        action,
        ...hostActor,
        targetKind: 'roster',
        targetId: `v${snap.body.version}`,
        summary: `Roster v${snap.body.version} signed (${uniqueMembers.size} members, ${snap.body.devices.length} devices${removedNote})`,
        params: {
          version: snap.body.version,
          members: uniqueMembers.size,
          devices: snap.body.devices.length,
          removed: snap.body.removed.length,
        },
        verification,
        ...(includeProofs ? { proof: baseProof } : {}),
        _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:0`,
      });
    } else {
      const prevDevicesById = new Map<string, RosterEntry>(prevSnap.body.devices.map(d => [d.id, d]));
      const currDevicesById = new Map<string, RosterEntry>(snap.body.devices.map(d => [d.id, d]));
      const prevMembers = new Set(prevSnap.body.devices.map(d => d.memberId));
      const currMembers = new Set(snap.body.devices.map(d => d.memberId));
      const prevRemovedIds = new Set(prevSnap.body.removed.map(r => r.id));

      // Host transfer (signed by previous host naming the new host)
      if (prevSnap.body.host !== snap.body.host) {
        const prevHostDev = prevDevicesById.get(prevSnap.body.host);
        const signerActor = resolveActor(dir, prevHostDev?.memberId, prevSnap.body.host, 'human', snap.body.at);
        const fromFp = safeDeviceFingerprint(prevSnap.body.host) ?? shortId(prevSnap.body.host);
        const toFp = safeDeviceFingerprint(snap.body.host) ?? shortId(snap.body.host);
        const fromParamName = signerActor.actorNameFallback ? shortId(signerActor.actorId) : signerActor.actorName;
        const toParamName = hostActor.actorNameFallback ? shortId(hostActor.actorId) : hostActor.actorName;
        rawEntries.push({
          at: snap.body.at,
          category: 'membership',
          action: 'host.transfer',
          ...signerActor,
          targetKind: 'device',
          targetId: snap.body.host,
          targetLabel: hostActor.actorName,
          summary: `Host transferred from ${signerActor.actorName} (${fromFp}) to ${hostActor.actorName} (${toFp})`,
          params: {
            fromName: fromParamName,
            ...(signerActor.actorNameFallback ? { fromNameFallback: 1 } : {}),
            fromFp,
            toName: toParamName,
            ...(hostActor.actorNameFallback ? { toNameFallback: 1 } : {}),
            toFp,
            version: snap.body.version,
          },
          verification,
          ...(includeProofs ? { proof: baseProof } : {}),
          _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:1:host`,
        });
      }

      // Newly added members / devices
      const reportedJoinedMembers = new Set<string>();
      for (const dev of snap.body.devices) {
        if (prevDevicesById.has(dev.id)) continue;
        const knownMemberName = dir.memberNames.get(dev.memberId);
        const memberSummaryName = knownMemberName ?? `Member ${shortId(dev.memberId)}`;
        const memberParamName = knownMemberName ?? shortId(dev.memberId);
        const devFp = safeDeviceFingerprint(dev.id) ?? shortId(dev.id);
        const knownOpName = dev.operatorId ? dir.memberNames.get(dev.operatorId) : undefined;
        const opParamName = dev.operatorId ? (knownOpName ?? shortId(dev.operatorId)) : undefined;
        if (!prevMembers.has(dev.memberId) && !reportedJoinedMembers.has(dev.memberId)) {
          reportedJoinedMembers.add(dev.memberId);
          const roleNote = dev.role === 'agent'
            ? opParamName ? `agent operated by ${opParamName}` : 'agent'
            : 'person';
          rawEntries.push({
            at: snap.body.at,
            category: 'membership',
            action: 'member.join',
            ...hostActor,
            targetKind: 'member',
            targetId: dev.memberId,
            targetLabel: memberSummaryName,
            summary: `${memberSummaryName} (${roleNote}) joined with device ${devFp} in roster v${snap.body.version}`,
            params: {
              memberName: memberParamName,
              ...(!knownMemberName ? { memberNameFallback: 1 } : {}),
              role: dev.role,
              ...(opParamName ? { operatorName: opParamName } : {}),
              ...(dev.operatorId && !knownOpName ? { operatorNameFallback: 1 } : {}),
              fp: devFp,
              version: snap.body.version,
            },
            verification,
            ...(includeProofs ? { proof: baseProof } : {}),
            _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:2:join:${dev.memberId}:${dev.id}`,
          });
        } else {
          rawEntries.push({
            at: snap.body.at,
            category: 'membership',
            action: 'device.add',
            ...hostActor,
            targetKind: 'device',
            targetId: dev.id,
            targetLabel: memberSummaryName,
            summary: `Added device ${devFp} for ${memberSummaryName} in roster v${snap.body.version}`,
            params: {
              memberName: memberParamName,
              ...(!knownMemberName ? { memberNameFallback: 1 } : {}),
              fp: devFp,
              version: snap.body.version,
            },
            verification,
            ...(includeProofs ? { proof: baseProof } : {}),
            _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:3:devadd:${dev.id}`,
          });
        }
      }

      // Removed or revoked devices
      const removedMembersReported = new Set<string>();
      for (const rem of snap.body.removed) {
        if (prevRemovedIds.has(rem.id)) continue;
        const prevDev = prevDevicesById.get(rem.id);
        const targetMemberId = prevDev?.memberId ?? latestDeviceTenure(dir, rem.id)?.memberId;
        const knownTargetName = targetMemberId ? dir.memberNames.get(targetMemberId) : undefined;
        const targetSummaryName = targetMemberId
          ? (knownTargetName ?? `Member ${shortId(targetMemberId)}`)
          : `Device ${shortId(rem.id)}`;
        const targetParamName = targetMemberId
          ? (knownTargetName ?? shortId(targetMemberId))
          : shortId(rem.id);
        const devFp = safeDeviceFingerprint(rem.id) ?? shortId(rem.id);
        const action = rem.revoked ? 'device.revoke' : 'device.remove';
        rawEntries.push({
          at: rem.at || snap.body.at,
          category: 'membership',
          action,
          ...hostActor,
          targetKind: 'device',
          targetId: rem.id,
          targetLabel: targetSummaryName,
          summary: `${rem.revoked ? 'Revoked' : 'Removed'} device ${devFp} (${targetSummaryName}) in roster v${snap.body.version}`,
          params: {
            memberName: targetParamName,
            ...(targetMemberId && !knownTargetName ? { memberNameFallback: 1 } : {}),
            ...(!targetMemberId ? { deviceNameFallback: 1 } : {}),
            fp: devFp,
            version: snap.body.version,
          },
          verification,
          ...(includeProofs ? { proof: baseProof } : {}),
          _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:4:rem:${rem.id}`,
        });
        if (targetMemberId && prevMembers.has(targetMemberId) && !currMembers.has(targetMemberId) && !removedMembersReported.has(targetMemberId)) {
          removedMembersReported.add(targetMemberId);
          rawEntries.push({
            at: rem.at || snap.body.at,
            category: 'membership',
            action: 'member.remove',
            ...hostActor,
            targetKind: 'member',
            targetId: targetMemberId,
            targetLabel: targetSummaryName,
            summary: `${targetSummaryName} left or was removed from roster v${snap.body.version}`,
            params: {
              memberName: targetParamName,
              ...(!knownTargetName ? { memberNameFallback: 1 } : {}),
              version: snap.body.version,
            },
            verification,
            ...(includeProofs ? { proof: baseProof } : {}),
            _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:5:mrem:${targetMemberId}`,
          });
        }
      }

      // Devices that disappeared from active list without appearing in `removed`
      for (const [devId, prevDev] of prevDevicesById) {
        if (currDevicesById.has(devId)) continue;
        if (snap.body.removed.some(r => r.id === devId)) continue;
        const knownTargetName = dir.memberNames.get(prevDev.memberId);
        const targetSummaryName = knownTargetName ?? `Member ${shortId(prevDev.memberId)}`;
        const targetParamName = knownTargetName ?? shortId(prevDev.memberId);
        const devFp = safeDeviceFingerprint(devId) ?? shortId(devId);
        rawEntries.push({
          at: snap.body.at,
          category: 'membership',
          action: 'device.remove',
          ...hostActor,
          targetKind: 'device',
          targetId: devId,
          targetLabel: targetSummaryName,
          summary: `Removed device ${devFp} (${targetSummaryName}) in roster v${snap.body.version}`,
          params: {
            memberName: targetParamName,
            ...(!knownTargetName ? { memberNameFallback: 1 } : {}),
            fp: devFp,
            version: snap.body.version,
          },
          verification,
          ...(includeProofs ? { proof: baseProof } : {}),
          _sortKey: `roster:${String(snap.body.version).padStart(8, '0')}:4:drop:${devId}`,
        });
      }
    }
  }

  // 3. Process Task ops.
  const tasksByTaskId = new Map<string, Array<{ body: TaskBody; signature?: string }>>();
  for (const op of input.taskOps ?? []) {
    if (op.body.roomId !== input.roomId) continue;
    const list = tasksByTaskId.get(op.body.taskId);
    if (list) list.push(op);
    else tasksByTaskId.set(op.body.taskId, [op]);
  }
  for (const list of tasksByTaskId.values()) {
    list.sort((a, b) => a.body.revision - b.body.revision || a.body.at - b.body.at || a.body.id.localeCompare(b.body.id));
    let prev: TaskBody | undefined;
    for (const op of list) {
      const b = op.body;
      const actor = resolveActor(dir, b.memberId, b.deviceId, undefined, b.at);
      const verification = await verifyOp(b.deviceId, b.memberId, b, op.signature, b.at);
      const titleShort = truncateText(b.title, 80);
      const stage = formatTaskStage(b);
      let action: string;
      let summary: string;
      let params: Record<string, string | number>;
      if (b.removed) {
        action = 'task.remove';
        summary = `Removed task "${titleShort}"`;
        params = { title: titleShort };
      } else if (b.revision === 1 || !prev) {
        action = 'task.create';
        const knownAssignee = b.assigneeId ? dir.memberNames.get(b.assigneeId) : undefined;
        const assigneeName = b.assigneeId ? (knownAssignee ?? shortId(b.assigneeId)) : '';
        const assignee = assigneeName ? ` → ${assigneeName}` : '';
        summary = `Created task "${titleShort}" [${stage}]${assignee}`;
        params = {
          title: titleShort,
          stage,
          ...(assigneeName ? { assignee: assigneeName } : {}),
          ...(b.assigneeId && !knownAssignee ? { assigneeFallback: 1 } : {}),
        };
      } else {
        action = 'task.update';
        const changes: string[] = [];
        const changeParams: Record<string, string | number> = {};
        const prevStage = formatTaskStage(prev);
        if (prevStage !== stage) {
          changes.push(`status ${prevStage} → ${stage}`);
          changeParams.prevStage = prevStage;
          changeParams.nextStage = stage;
        }
        if (prev.assigneeId !== b.assigneeId) {
          if (b.assigneeId) {
            const knownNext = dir.memberNames.get(b.assigneeId);
            const nextAssignee = knownNext ?? shortId(b.assigneeId);
            changes.push(`assignee → ${nextAssignee}`);
            changeParams.assigneeChange = nextAssignee;
            if (!knownNext) changeParams.assigneeFallback = 1;
          } else {
            changes.push('assignee → unassigned');
            changeParams.assigneeCleared = 1;
          }
        }
        if (prev.title !== b.title) {
          changes.push('renamed');
          changeParams.renamed = 1;
        }
        if (prev.notes !== b.notes) {
          changes.push('notes edited');
          changeParams.notesEdited = 1;
        }
        if (prev.issue !== b.issue) {
          changes.push(b.issue ? 'linked issue' : 'unlinked issue');
          changeParams.issueChange = b.issue ? 'linked' : 'unlinked';
        }
        if (prev.topicTag !== b.topicTag) {
          if (b.topicTag) {
            changes.push(`topic #${b.topicTag}`);
            changeParams.topicChange = b.topicTag;
          } else {
            changes.push('topic cleared');
            changeParams.topicCleared = 1;
          }
        }
        const detail = changes.length ? ` (${changes.join(', ')})` : ` (rev ${b.revision})`;
        summary = `Updated task "${titleShort}"${detail}`;
        params = {
          title: titleShort,
          stage,
          revision: b.revision,
          ...changeParams,
        };
      }
      rawEntries.push({
        at: b.at,
        category: 'tasks',
        action,
        ...actor,
        targetKind: 'task',
        targetId: b.taskId,
        targetLabel: titleShort,
        summary,
        params,
        verification,
        ...(includeProofs
          ? {
              proof: {
                kind: 'task',
                opId: b.id,
                ...(op.signature ? { signature: op.signature, signedPayloadJson: JSON.stringify(b) } : {}),
              },
            }
          : {}),
        _sortKey: `task:${b.taskId}:${String(b.revision).padStart(6, '0')}:${b.id}`,
      });
      prev = b;
    }
  }

  // 4. Process Decision + Vote ops.
  const decisionMeta = new Map<string, { question: string; options: Map<string, string> }>();
  for (const op of input.decisionOps ?? []) {
    if (op.body.roomId !== input.roomId) continue;
    if (op.body.kind === 'decision') {
      const key = `${op.body.createdBy}:${op.body.decisionId}`;
      const existing = decisionMeta.get(key);
      const optionsMap = existing?.options ?? new Map<string, string>();
      for (const opt of op.body.options) optionsMap.set(opt.id, opt.label);
      decisionMeta.set(key, { question: op.body.question, options: optionsMap });
    }
  }

  for (const op of input.decisionOps ?? []) {
    if (op.body.roomId !== input.roomId) continue;
    const b = op.body;
    const actor = resolveActor(dir, b.memberId, b.deviceId, undefined, b.at);
    const verification = await verifyOp(b.deviceId, b.memberId, b, op.signature, b.at);
    const dKey = `${b.createdBy}:${b.decisionId}`;
    const meta = decisionMeta.get(dKey);
    const qLabel = truncateText(b.kind === 'decision' ? b.question : (meta?.question ?? shortId(b.decisionId)), 80);

    if (b.kind === 'decision') {
      let action: string;
      let summary: string;
      let params: Record<string, string | number>;
      if (b.revision === 1) {
        action = 'decision.open';
        summary = `Opened ${b.mode} decision "${qLabel}" (${b.options.length} options)`;
        params = { question: qLabel, mode: b.mode, options: b.options.length };
      } else if (b.state === 'closed') {
        action = 'decision.close';
        const outcome = b.outcome;
        const winners = outcome?.optionIds.map(id => meta?.options.get(id) ?? id).join(', ') ?? '';
        const resultText = outcome
          ? outcome.result === 'decided'
            ? `decided: ${winners} (${outcome.voters}/${outcome.people} votes)`
            : outcome.result === 'draw'
              ? `draw: ${winners}`
              : 'no votes'
          : 'closed';
        summary = `Closed decision "${qLabel}" (${resultText})`;
        params = {
          question: qLabel,
          result: outcome?.result ?? 'closed',
          ...(winners ? { winners } : {}),
          ...(outcome ? { voters: outcome.voters, people: outcome.people } : {}),
        };
      } else if (b.state === 'withdrawn') {
        action = 'decision.withdraw';
        summary = `Withdrew decision "${qLabel}"`;
        params = { question: qLabel };
      } else {
        action = 'decision.revise';
        summary = `Revised decision "${qLabel}" (rev ${b.revision}, ${b.options.length} options)`;
        params = { question: qLabel, revision: b.revision, options: b.options.length };
      }
      rawEntries.push({
        at: b.at,
        category: 'decisions',
        action,
        ...actor,
        targetKind: 'decision',
        targetId: b.decisionId,
        targetLabel: qLabel,
        summary,
        params,
        verification,
        ...(includeProofs
          ? {
              proof: {
                kind: 'decision',
                opId: b.id,
                ...(op.signature ? { signature: op.signature, signedPayloadJson: JSON.stringify(b) } : {}),
              },
            }
          : {}),
        _sortKey: `decision:${b.decisionId}:${String(b.revision).padStart(6, '0')}:${b.id}`,
      });
    } else {
      const ids = b.optionIds?.length ? b.optionIds : b.optionId ? [b.optionId] : [];
      const choiceLabel = ids.length ? truncateText(ids.map(id => meta?.options.get(id) ?? id).join(', '), 50) : '';
      const action = actor.actorRole === 'agent' ? 'decision.advise' : 'decision.vote';
      const verb = actor.actorRole === 'agent' ? 'Advised' : 'Voted';
      const summary = choiceLabel
        ? `${verb} "${choiceLabel}" on "${qLabel}"`
        : `Cleared vote on "${qLabel}"`;
      rawEntries.push({
        at: b.at,
        category: 'decisions',
        action,
        ...actor,
        targetKind: 'decision',
        targetId: b.decisionId,
        targetLabel: qLabel,
        summary,
        params: { question: qLabel, ...(choiceLabel ? { choice: choiceLabel } : {}) },
        verification,
        ...(includeProofs
          ? {
              proof: {
                kind: 'vote',
                opId: b.id,
                ...(op.signature ? { signature: op.signature, signedPayloadJson: JSON.stringify(b) } : {}),
              },
            }
          : {}),
        _sortKey: `vote:${b.decisionId}:${String(b.revision).padStart(6, '0')}:${b.id}`,
      });
    }
  }

  // 5. Process Topic Curation ops.
  for (const op of input.topicCurationOps ?? []) {
    if (op.body.roomId !== input.roomId) continue;
    const b = op.body;
    const actor = resolveActor(dir, b.memberId, b.deviceId, undefined, b.at);
    const verification = await verifyOp(b.deviceId, b.memberId, b, op.signature, b.at);
    const reasonText = b.reason ? truncateText(b.reason, 60) : '';
    const reasonSuffix = reasonText ? ` — ${reasonText}` : '';
    let action: string;
    let targetKind: string;
    let targetId: string;
    let summary: string;
    let params: Record<string, string | number>;
    if (b.kind === 'topic-assign') {
      action = 'topic.assign';
      targetKind = b.targetKind;
      targetId = b.targetId;
      summary = b.topicTag
        ? `Assigned topic #${b.topicTag} to ${b.targetKind} ${shortId(b.targetId)}${reasonSuffix}`
        : `Cleared topic on ${b.targetKind} ${shortId(b.targetId)}${reasonSuffix}`;
      params = {
        targetKind: b.targetKind,
        targetId: shortId(b.targetId),
        ...(b.topicTag ? { tag: b.topicTag } : {}),
        ...(reasonText ? { reason: reasonText } : {}),
      };
    } else if (b.kind === 'topic-merge') {
      action = 'topic.merge';
      targetKind = 'topic';
      targetId = b.sourceTopic;
      summary = `Merged topic #${b.sourceTopic} into #${b.targetTopic}${reasonSuffix}`;
      params = {
        source: b.sourceTopic,
        target: b.targetTopic,
        ...(reasonText ? { reason: reasonText } : {}),
      };
    } else {
      action = 'topic.undo';
      targetKind = b.targetKind ?? 'topic';
      targetId = b.targetId ?? b.sourceTopic ?? b.id;
      const targetDisplay = b.sourceTopic ? `#${b.sourceTopic}` : shortId(targetId);
      summary = `Undid topic ${b.scope} on ${targetKind} ${targetDisplay}${reasonSuffix}`;
      params = {
        scope: b.scope,
        targetKind,
        target: targetDisplay,
        ...(reasonText ? { reason: reasonText } : {}),
      };
    }
    rawEntries.push({
      at: b.at,
      category: 'topics',
      action,
      ...actor,
      targetKind,
      targetId,
      summary,
      params,
      verification,
      ...(includeProofs
        ? {
            proof: {
              kind: 'topic-curation',
              opId: b.id,
              ...(op.signature ? { signature: op.signature, signedPayloadJson: JSON.stringify(b) } : {}),
            },
          }
        : {}),
      _sortKey: `topic:${b.kind}:${b.id}`,
    });
  }

  // 6. Process Room VFS tree ops and commits (when available).
  const hasVfs = (input.vfsCommits?.length ?? 0) > 0 || (input.vfsTreeOps?.length ?? 0) > 0;
  for (const op of input.vfsTreeOps ?? []) {
    if (op.roomId !== input.roomId) continue;
    const actor = resolveActor(dir, op.memberId, op.deviceId, undefined, op.at);
    const { cid, opHash, signature, verifiedByEngine, ...cleanTreeBody } = op;
    const verification: AuditVerification = verifiedByEngine === true
      ? 'verified'
      : await verifyOp(op.deviceId, op.memberId, cleanTreeBody, signature, op.at);
    let action: string;
    let summary: string;
    let targetLabel: string | undefined;
    let params: Record<string, string | number>;
    if (op.action.t === 'create') {
      action = 'doc.create';
      targetLabel = op.action.path;
      summary = `Created document ${op.action.path}`;
      params = { path: op.action.path };
    } else if (op.action.t === 'delete') {
      action = 'doc.delete';
      summary = `Deleted document ${shortId(op.nodeId)}`;
      params = { path: shortId(op.nodeId) };
    } else if (op.action.t === 'restore') {
      action = 'doc.restore';
      targetLabel = op.action.path;
      const p = op.action.path ?? shortId(op.nodeId);
      summary = `Restored document ${p}`;
      params = { path: p };
    } else {
      action = 'doc.move';
      targetLabel = op.action.path;
      summary = `Renamed document ${shortId(op.nodeId)} to ${op.action.path}`;
      params = { from: shortId(op.nodeId), path: op.action.path };
    }
    rawEntries.push({
      at: op.at,
      category: 'documents',
      action,
      ...actor,
      targetKind: 'document',
      targetId: op.nodeId,
      ...(targetLabel ? { targetLabel } : {}),
      summary,
      params,
      verification,
      ...(includeProofs
        ? {
            proof: {
              kind: 'vfs-tree-op',
              ...(opHash ? { hash: opHash } : {}),
              ...(cid ? { cid } : {}),
              ...(signature ? { signature, signedPayloadJson: JSON.stringify(cleanTreeBody) } : {}),
              deviceSeq: op.seq,
            },
          }
        : {}),
      _sortKey: `vfs-tree:${op.nodeId}:${op.deviceId}:${String(op.seq).padStart(8, '0')}`,
    });
  }

  for (const commit of input.vfsCommits ?? []) {
    const isHistory = isVfsHistoryEntry(commit);
    if (!isHistory && commit.roomId !== input.roomId) continue;
    const memberId = isHistory ? commit.authorMemberId : commit.memberId;
    const deviceId = isHistory ? commit.authorDeviceId : commit.deviceId;
    const docPath = commit.path ?? shortId(commit.nodeId);
    const actor = resolveActor(dir, memberId, deviceId, undefined, commit.at);
    let verification: AuditVerification;
    let cleanCommitJson: string | undefined;
    if (commit.verifiedByEngine === true) {
      verification = 'verified';
    } else if (isHistory) {
      // Never auto-verify an unattested history entry unless the caller confirms engine verification.
      verification = 'unverified';
    } else {
      const { cid: _cid, signature, verifiedByEngine: _vbe, ...cleanCommitBody } = commit;
      cleanCommitJson = signature ? JSON.stringify(cleanCommitBody) : undefined;
      verification = await verifyOp(deviceId, memberId, cleanCommitBody, signature, commit.at);
    }
    const isRevert = Boolean(commit.revertsCommit);
    const action = isRevert ? 'doc.revert' : 'doc.commit';
    const msgText = commit.message ? truncateText(commit.message, 80) : '';
    const msgSuffix = msgText ? `: ${msgText}` : '';
    const summary = isRevert
      ? `Reverted ${docPath} to commit ${shortId(commit.revertsCommit!)}${msgSuffix}`
      : `Committed ${docPath}${msgSuffix}`;
    rawEntries.push({
      at: commit.at,
      category: 'documents',
      action,
      ...actor,
      targetKind: 'document',
      targetId: commit.nodeId,
      targetLabel: docPath,
      summary,
      params: {
        path: docPath,
        ...(isRevert ? { targetCommit: shortId(commit.revertsCommit!) } : {}),
        ...(msgText ? { message: msgText } : {}),
      },
      verification,
      ...(includeProofs
        ? {
            proof: {
              kind: 'vfs-commit',
              opId: commit.commitId,
              ...(commit.cid ? { cid: commit.cid } : {}),
              ...(!isHistory && commit.contentSha256 ? { hash: commit.contentSha256 } : {}),
              ...(commit.signature ? { signature: commit.signature, ...(cleanCommitJson ? { signedPayloadJson: cleanCommitJson } : {}) } : {}),
            },
          }
        : {}),
      _sortKey: `vfs-commit:${commit.nodeId}:${commit.commitId}`,
    });
  }

  // 7. Process Retract ops -> moderation.
  const retractBodies: RetractBody[] = [];
  for (const op of input.retractOps ?? []) {
    if (op.body.roomId !== input.roomId) continue;
    retractBodies.push(op.body);
    const b = op.body;
    const actor = resolveActor(dir, b.memberId, b.deviceId, undefined, b.at);
    const verification = await verifyOp(b.deviceId, b.memberId, b, op.signature, b.at);
    const targetShort = shortId(b.target);
    rawEntries.push({
      at: b.at,
      category: 'moderation',
      action: 'message.retract',
      ...actor,
      targetKind: 'message',
      targetId: b.target,
      summary: `Retracted message ${targetShort}`,
      params: { targetId: targetShort },
      verification,
      ...(includeProofs
        ? {
            proof: {
              kind: 'retract',
              opId: b.id,
              ...(op.signature ? { signature: op.signature, signedPayloadJson: JSON.stringify(b) } : {}),
              ...(b.seq !== undefined ? { deviceSeq: b.seq } : {}),
            },
          }
        : {}),
      _sortKey: `retract:${b.target}:${b.id}`,
    });
  }

  // 8. Detect message equivocation evidence via analyzeHistory -> moderation.
  const roomMessages = (input.messages ?? []).filter(m => m.packet.body.roomId === input.roomId);
  if (roomMessages.length > 0) {
    const analysis = analyzeHistory(roomMessages as Parameters<typeof analyzeHistory>[0], retractBodies);
    if (analysis.equivocatingDevices.size > 0) {
      const byDeviceSeq = new Map<string, AuditMessageInput[]>();
      for (const m of roomMessages) {
        const b = m.packet.body;
        if (!analysis.equivocatingDevices.has(b.deviceId) || typeof b.seq !== 'number') continue;
        const key = `${b.deviceId}:${b.seq}`;
        const list = byDeviceSeq.get(key);
        if (list) list.push(m);
        else byDeviceSeq.set(key, [m]);
      }
      for (const [, list] of byDeviceSeq) {
        const distinctIds = [...new Set(list.map(m => m.packet.body.id))].sort();
        if (distinctIds.length < 2) continue;
        const sample = list[0]!.packet.body;
        const earliestAt = Math.min(...list.map(m => m.packet.body.at));
        const actor = resolveActor(dir, sample.memberId, sample.deviceId, undefined, earliestAt);
        const fp = safeDeviceFingerprint(sample.deviceId) ?? shortId(sample.deviceId);
        let verifiedCount = 0;
        for (const m of list) {
          if ((await verifyOp(m.packet.body.deviceId, m.packet.body.memberId, m.packet.body, m.packet.signature, m.packet.body.at)) === 'verified') {
            verifiedCount++;
          }
        }
        rawEntries.push({
          at: earliestAt,
          category: 'moderation',
          action: 'security.equivocation',
          ...actor,
          targetKind: 'device',
          targetId: sample.deviceId,
          targetLabel: actor.actorName,
          summary: `Equivocation detected: device ${fp} signed ${distinctIds.length} conflicting messages for seq ${sample.seq}`,
          params: { fp, count: distinctIds.length, seq: sample.seq! },
          verification: verifiedCount >= 2 ? 'verified' : 'unverified',
          ...(includeProofs
            ? {
                proof: {
                  kind: 'equivocation',
                  deviceSeq: sample.seq,
                  conflictingIds: distinctIds,
                },
              }
            : {}),
          _sortKey: `equivocation:${sample.deviceId}:${String(sample.seq).padStart(8, '0')}`,
        });
      }
      for (const m of roomMessages) {
        if (!m.conflict) continue;
        const b = m.packet.body, c = m.conflict.body;
        const earliestAt = Math.min(b.at, c.at);
        const actor = resolveActor(dir, b.memberId, b.deviceId, undefined, earliestAt);
        const fp = safeDeviceFingerprint(b.deviceId) ?? shortId(b.deviceId);
        const v1 = await verifyOp(b.deviceId, b.memberId, b, m.packet.signature, b.at);
        const v2 = await verifyOp(c.deviceId, c.memberId, c, m.conflict.signature, c.at);
        rawEntries.push({
          at: earliestAt,
          category: 'moderation',
          action: 'security.equivocation',
          ...actor,
          targetKind: 'device',
          targetId: b.deviceId,
          targetLabel: actor.actorName,
          summary: `Equivocation detected: device ${fp} signed 2 conflicting messages under id ${b.id}`,
          params: { fp, count: 2, ...(typeof b.seq === 'number' ? { seq: b.seq } : {}) },
          verification: v1 === 'verified' && v2 === 'verified' ? 'verified' : 'unverified',
          ...(includeProofs
            ? {
                proof: {
                  kind: 'equivocation',
                  ...(typeof b.seq === 'number' ? { deviceSeq: b.seq } : {}),
                  conflictingIds: [b.id],
                },
              }
            : {}),
          _sortKey: `equivocation-id:${b.deviceId}:${b.id}`,
        });
      }
    }
  }

  // 9. Optional chat messages (excluded by default per product policy).
  if (includeMessages) {
    for (const m of roomMessages) {
      const b = m.packet.body;
      const actor = resolveActor(dir, b.memberId, b.deviceId, undefined, b.at);
      const isStub = m.retracted === true;
      const verification: AuditVerification = isStub
        ? 'unverified'
        : await verifyOp(b.deviceId, b.memberId, b, m.packet.signature, b.at);
      const attachmentCount = (b.attachments?.length ?? 0) + (b.offers?.length ?? 0);
      const attachNote = attachmentCount > 0 ? ` [${attachmentCount} file${attachmentCount === 1 ? '' : 's'}]` : '';
      const topicNote = b.topicTag ? ` (#${b.topicTag})` : '';
      const preview = !isStub && b.text.trim() ? truncateText(b.text, 100) : '';
      const summary = isStub
        ? `Retracted message stub (${shortId(b.id)})`
        : preview
          ? `"${preview}"${attachNote}${topicNote}`
          : `Message${attachNote || ' (empty)'}${topicNote}`;
      const payloadJson = includeProofs && !isStub && m.packet.signature ? JSON.stringify(b) : undefined;
      const bodyHash = includeProofs ? await sha256Hex(JSON.stringify(b)) : undefined;
      rawEntries.push({
        at: b.at,
        category: 'messages',
        action: isStub ? 'message.retracted-stub' : 'message.post',
        ...actor,
        targetKind: 'message',
        targetId: b.id,
        summary,
        params: isStub
          ? { targetId: shortId(b.id) }
          : {
              ...(preview ? { preview } : {}),
              attachments: attachmentCount,
              ...(b.topicTag ? { topic: b.topicTag } : {}),
            },
        verification,
        ...(includeProofs
          ? {
              proof: {
                kind: 'message',
                opId: b.id,
                ...(m.packet.signature && !isStub ? { signature: m.packet.signature, ...(payloadJson ? { signedPayloadJson: payloadJson } : {}) } : {}),
                ...(bodyHash ? { hash: bodyHash } : {}),
                ...(b.seq !== undefined ? { deviceSeq: b.seq } : {}),
              },
            }
          : {}),
        _sortKey: `message:${b.deviceId}:${String(b.seq ?? 0).padStart(8, '0')}:${b.id}`,
      });
    }
  }

  // 10. Deterministic sort and 1-based sequencing.
  rawEntries.sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.category !== b.category) return a.category < b.category ? -1 : 1;
    if (a.action !== b.action) return a.action < b.action ? -1 : 1;
    if (a.actorId !== b.actorId) return a.actorId < b.actorId ? -1 : 1;
    if (a._sortKey !== b._sortKey) return a._sortKey < b._sortKey ? -1 : 1;
    return a.summary < b.summary ? -1 : a.summary > b.summary ? 1 : 0;
  });

  const entries: AuditEntry[] = rawEntries.map(({ _sortKey: _ignored, ...rest }, index) => ({
    seq: index + 1,
    ...rest,
  }));

  const earliestRoster = verifiedRosters[0];
  const latestRoster = verifiedRosters.at(-1);
  const coverage: AuditCoverage = {
    localOnly: true,
    rosterSnapshots: verifiedRosters.length,
    rosterChainContinuous,
    rosterReachesGenesis,
    ...(earliestRoster ? { earliestRosterVersion: earliestRoster.body.version } : {}),
    ...(latestRoster ? { latestRosterVersion: latestRoster.body.version } : {}),
    messagesTotal: roomMessages.length,
    messagesIncluded: includeMessages,
    messagesWindowed: roomMessages.length >= MAX_STORED_MESSAGES,
    tasksCompactedLikely: (input.taskOps?.length ?? 0) >= COMPACT_AT,
    decisionsCompactedLikely: (input.decisionOps?.length ?? 0) >= COMPACT_DECISIONS_AT,
    topicsCompactedLikely: (input.topicCurationOps?.length ?? 0) >= COMPACT_CURATION_AT,
    hasVfs,
    ...(input.vfsHistoryTruncated ? { vfsHistoryTruncated: true } : {}),
  };

  return {
    roomId: input.roomId,
    ...(input.roomTitle ? { roomTitle: input.roomTitle } : {}),
    entries,
    coverage,
    ...(latestRoster ? { rosterVersion: latestRoster.body.version } : {}),
    ...(latestRosterHash ? { rosterHash: latestRosterHash } : {}),
  };
}

function filterAndResequenceEntries(
  entries: readonly AuditEntry[],
  includeMessages: boolean,
): AuditEntry[] {
  if (includeMessages) return [...entries];
  const filtered: AuditEntry[] = [];
  for (const e of entries) {
    if (e.category === 'messages') continue;
    filtered.push({ ...e, seq: filtered.length + 1 });
  }
  return filtered;
}

/**
 * Exports a deterministic hash-chained JSONL audit log:
 * - Line 1: canonical manifest header (room, coverage, export options, optional roster chain proofs)
 * - Lines 2..N: canonical audit events each chained via `prevHash` -> `entryHash = SHA-256(...)`
 * - Final line: integrity footer with `eventCount`, `chainHash`, and optional ECDSA P-256 `signature`
 *
 * Enforces `includeMessages: false` by filtering out `messages` entries and re-sequencing `seq` so
 * the manifest flag and exported content can never disagree.
 */
export async function exportAuditJsonl(
  trail: AuditTrailResult,
  options: ExportAuditJsonlOptions = {},
): Promise<ExportAuditJsonlResult> {
  const exportedAt = options.exportedAt ?? Date.now();
  const includeMessages = options.includeMessages ?? trail.coverage.messagesIncluded;
  const includeProofs = options.includeProofs ?? false;
  const entries = filterAndResequenceEntries(trail.entries, includeMessages);
  const coverage: AuditCoverage = {
    ...trail.coverage,
    messagesIncluded: includeMessages,
  };

  const manifest = canonicalize({
    type: 'manifest' as const,
    v: AUDIT_TRAIL_VERSION,
    roomId: trail.roomId,
    ...(trail.roomTitle ? { roomTitle: trail.roomTitle } : {}),
    exportedAt,
    ...(options.exporterDeviceId ? { exporterDeviceId: options.exporterDeviceId } : {}),
    ...(options.exporterMemberId ? { exporterMemberId: options.exporterMemberId } : {}),
    includeMessages,
    includeProofs,
    ...(trail.rosterVersion !== undefined ? { rosterVersion: trail.rosterVersion } : {}),
    ...(trail.rosterHash ? { rosterHash: trail.rosterHash } : {}),
    coverage,
    ...(includeProofs && options.rosterChain?.length ? { rosterChain: options.rosterChain } : {}),
  });

  const manifestLine = canonicalJson(manifest);
  const lines: string[] = [manifestLine];
  let prevHash = await sha256Hex(`${JSONL_DOMAIN}|manifest|${manifestLine}`);

  for (const rawEntry of entries) {
    const entry = includeProofs ? rawEntry : omitProof(rawEntry);
    const entryCanonical = canonicalJson(entry);
    const entryHash = await sha256Hex(`${JSONL_DOMAIN}|event|${prevHash}|${entryCanonical}`);
    lines.push(canonicalJson({ type: 'event', ...entry, prevHash, entryHash }));
    prevHash = entryHash;
  }

  const footerBody = canonicalize({
    type: 'footer' as const,
    v: AUDIT_TRAIL_VERSION,
    roomId: trail.roomId,
    eventCount: entries.length,
    chainHash: prevHash,
    exportedAt,
    ...(options.exporterDeviceId ? { exporterDeviceId: options.exporterDeviceId } : {}),
  });

  const signature = options.sign ? await options.sign(footerBody) : undefined;
  const footer = signature ? canonicalize({ ...footerBody, signature }) : footerBody;
  lines.push(canonicalJson(footer));

  return {
    content: `${lines.join('\n')}\n`,
    chainHash: prevHash,
    eventCount: entries.length,
    signed: Boolean(signature),
  };
}

function omitProof(entry: AuditEntry): AuditEntry {
  if (!('proof' in entry)) return entry;
  const { proof: _proof, ...rest } = entry;
  return rest;
}

function isValidBase64Signature(sig: unknown): sig is string {
  if (typeof sig !== 'string' || sig.length !== BASE64_P256_SIG_LEN) return false;
  try {
    return unbase64(sig).byteLength === 64;
  } catch {
    return false;
  }
}

/**
 * Verifies the integrity and exporter signature of a JSONL audit export produced by `exportAuditJsonl`:
 * - Strips an optional leading UTF-8 BOM (`\uFEFF`) and accepts LF or CRLF line endings.
 * - Requires canonical JSON on every line (rejecting duplicate keys or non-canonical edits).
 * - Recomputes the full manifest + event SHA-256 hash chain and verifies footer `eventCount` and `chainHash`.
 * - Rejects malformed footer signatures.
 * - When `options.exporterPublicKey` is provided, FAILS CLOSED unless:
 *   1. Footer contains a valid ECDSA P-256 `signature`,
 *   2. `deviceId(exporterPublicKey)` matches `footer.exporterDeviceId` (and `manifest.exporterDeviceId` if present),
 *   3. The footer signature verifies cryptographically under `exporterPublicKey`.
 * - Without `options.exporterPublicKey`, reports `status: 'integrity-only'`, `signed: false`, `signatureVerified: false`.
 *
 * Note: This verifies the exporter device's signed snapshot and hash chain. Each event's `verification` label
 * reflects the exporter client's local conclusion, `manifest.exporterMemberId` is an unchecked exporter claim,
 * and optional embedded packet proofs (`--include-proofs` / `manifest.rosterChain`) are preserved as archival
 * data and are not independently re-verified here.
 */
export async function verifyAuditJsonl(
  jsonl: string,
  options: VerifyAuditJsonlOptions = {},
): Promise<VerifyAuditJsonlResult> {
  const withoutBom = jsonl.startsWith('\uFEFF') ? jsonl.slice(1) : jsonl;
  const rawLines = withoutBom.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (rawLines.length < 2) {
    return { ok: false, reason: 'Audit JSONL must contain at least a manifest and footer line.' };
  }

  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(rawLines[0]!) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'Malformed JSON in manifest line.' };
  }
  if (rawLines[0] !== canonicalJson(manifest)) {
    return { ok: false, reason: 'Non-canonical JSON in manifest line.' };
  }
  if (manifest.type !== 'manifest' || manifest.v !== AUDIT_TRAIL_VERSION || typeof manifest.roomId !== 'string') {
    return { ok: false, reason: 'Invalid manifest header.' };
  }
  const roomId = manifest.roomId;

  let prevHash = await sha256Hex(`${JSONL_DOMAIN}|manifest|${rawLines[0]!}`);
  const eventLines = rawLines.slice(1, -1);

  for (let i = 0; i < eventLines.length; i++) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(eventLines[i]!) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: `Malformed JSON at event line ${i + 2}.` };
    }
    if (eventLines[i] !== canonicalJson(parsed)) {
      return { ok: false, reason: `Non-canonical JSON at event line ${i + 2}.` };
    }
    if (parsed.type !== 'event') {
      return { ok: false, reason: `Expected event record at line ${i + 2}.` };
    }
    const { type: _type, prevHash: claimedPrev, entryHash: claimedHash, ...entryBody } = parsed;
    if (claimedPrev !== prevHash) {
      return { ok: false, reason: `Hash chain break at line ${i + 2}: prevHash mismatch.` };
    }
    const expectedHash = await sha256Hex(`${JSONL_DOMAIN}|event|${prevHash}|${canonicalJson(entryBody)}`);
    if (claimedHash !== expectedHash) {
      return { ok: false, reason: `Hash chain break at line ${i + 2}: entryHash mismatch.` };
    }
    prevHash = expectedHash;
  }

  const footerLine = rawLines.at(-1)!;
  let footer: Record<string, unknown>;
  try {
    footer = JSON.parse(footerLine) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'Malformed JSON in footer line.' };
  }
  if (footerLine !== canonicalJson(footer)) {
    return { ok: false, reason: 'Non-canonical JSON in footer line.' };
  }
  if (footer.type !== 'footer' || footer.v !== AUDIT_TRAIL_VERSION || footer.roomId !== roomId) {
    return { ok: false, reason: 'Invalid footer record.' };
  }
  if (footer.eventCount !== eventLines.length) {
    return { ok: false, reason: `Footer eventCount (${String(footer.eventCount)}) does not match ${eventLines.length} events.` };
  }
  if (footer.chainHash !== prevHash) {
    return { ok: false, reason: 'Footer chainHash mismatch.' };
  }

  if (footer.signature !== undefined && !isValidBase64Signature(footer.signature)) {
    return { ok: false, reason: 'Malformed footer signature.' };
  }

  const hasSignature = isValidBase64Signature(footer.signature);

  if (options.exporterPublicKey !== undefined) {
    if (!hasSignature) {
      return { ok: false, reason: 'Footer signature is missing (required when exporterPublicKey is provided).' };
    }
    let derivedId: string;
    try {
      derivedId = await deriveDeviceId(options.exporterPublicKey);
    } catch {
      return { ok: false, reason: 'Invalid exporterPublicKey.' };
    }
    if (typeof footer.exporterDeviceId !== 'string' || footer.exporterDeviceId !== derivedId) {
      return { ok: false, reason: 'Exporter public key does not match footer exporterDeviceId.' };
    }
    if (manifest.exporterDeviceId !== undefined && manifest.exporterDeviceId !== derivedId) {
      return { ok: false, reason: 'Exporter public key does not match manifest exporterDeviceId.' };
    }
    const { signature, ...footerBody } = footer;
    let sigOk = false;
    try {
      sigOk = await verify(options.exporterPublicKey, canonicalize(footerBody), signature as string);
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      return { ok: false, reason: 'Footer signature verification failed.' };
    }
    return {
      ok: true,
      roomId,
      eventCount: eventLines.length,
      chainHash: prevHash,
      status: 'verified',
      signed: true,
      signatureVerified: true,
    };
  }

  return {
    ok: true,
    roomId,
    eventCount: eventLines.length,
    chainHash: prevHash,
    status: 'integrity-only',
    signed: false,
    signatureVerified: false,
  };
}

/**
 * Neutralizes spreadsheet formula injection (OWASP CSV injection) across comma, semicolon (pt-BR/EU Excel),
 * and tab delimiters:
 * - Inserts a leading single quote (`'`) after any `;` or `\t` followed by optional spaces and `=`, `+`, `-`, `@`, `\t`, `\r`.
 * - Inserts a leading `'` at cell start if starting with `=`, `+`, `-`, `@`, `\t`, `\r` (or leading whitespace before `=`, `+`, `-`, `@`).
 * - RFC-4180 quotes cells containing `,`, `;`, `"`, `\n`, `\r`.
 */
export function escapeCsvCell(raw: string | number | undefined | null): string {
  if (raw === undefined || raw === null) return '';
  let text = String(raw);
  text = text.replace(FORMULA_AFTER_DELIM_RE, "$1'");
  if (FORMULA_START_RE.test(text)) {
    text = `'${text}`;
  }
  if (/[",;\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

/**
 * Encodes an `AuditProof` JSON cell for CSV export so it stays 100% valid, byte-exact JSON after `JSON.parse`
 * (preserving ECDSA verification over `signedPayloadJson`) while containing zero literal `;` or `\t` characters
 * that could trigger spreadsheet formula injection in semicolon/tab-delimited Excel locales.
 */
function escapeCsvProofCell(proof: AuditProof | undefined): string {
  if (!proof) return '';
  const json = canonicalJson(proof)
    .replaceAll(';', '\\u003b')
    .replaceAll('\t', '\\u0009');
  return `"${json.replaceAll('"', '""')}"`;
}

const CSV_BASE_COLUMNS = [
  'seq',
  'at',
  'isoTime',
  'category',
  'action',
  'actorId',
  'actorName',
  'actorRole',
  'operatorId',
  'operatorName',
  'deviceId',
  'deviceFingerprint',
  'targetKind',
  'targetId',
  'summary',
  'verification',
] as const;

/** Exports a formula-injection-safe RFC-4180 CSV representation of the audit trail. */
export function exportAuditCsv(
  trail: AuditTrailResult,
  options: ExportAuditCsvOptions = {},
): string {
  const includeMessages = options.includeMessages ?? trail.coverage.messagesIncluded;
  const includeProofs = options.includeProofs === true;
  const entries = filterAndResequenceEntries(trail.entries, includeMessages);
  const header = includeProofs ? [...CSV_BASE_COLUMNS, 'proof'] : [...CSV_BASE_COLUMNS];
  const rows: string[] = [header.join(',')];

  for (const e of entries) {
    const iso = Number.isFinite(e.at) ? new Date(e.at).toISOString() : '';
    const cells: Array<string | number | undefined> = [
      e.seq,
      e.at,
      iso,
      e.category,
      e.action,
      e.actorId,
      e.actorName,
      e.actorRole,
      e.operatorId,
      e.operatorName,
      e.deviceId,
      e.deviceFingerprint,
      e.targetKind,
      e.targetId,
      e.summary,
      e.verification,
    ];
    const encoded = cells.map(escapeCsvCell);
    if (includeProofs) {
      encoded.push(escapeCsvProofCell(e.proof));
    }
    rows.push(encoded.join(','));
  }

  return `${rows.join('\n')}\n`;
}
