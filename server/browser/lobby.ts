import type { Database } from 'bun:sqlite';
import { AGENT_LOOP_GUARD_PRESETS, CLAIM_TTL_MS, DEFAULT_AGENT_LOOP_GUARD, FLOORS, NEW_ROOM_FLOOR, type AgentLoopGuardPreset, type Claim, type Floor } from '../../src/collab';
import { sniff } from '../attachments';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ACCOUNT_ROOM_ID, AGENT_RUNTIME_FIELDS, MAX_HANDOFFS, type AgentHandoff, CONTROL_ROOM_ID, agentRuntimeLabelError, browserProtocol, cleanAgentRuntimeLabel, cleanDisplayName, confusableSkeleton, deviceId, foldDisplayName, isReservedDisplayName, MAX_REPOSITORIES, MAX_RENAME_NOTICES, MIN_PROTOCOL_VERSION, newcomersOf, validRepository, verify, type BrowserDevice, type BrowserMember, type RenameNotice, type RoomRenameNotice, type Command, type JoinRequest, type NewcomerMode, type OrgCertAttestation, type RoomSettings, type RoomStatus, type Signal, type SignedCommand, type SignedRoster, DEFAULT_ROOM_SETTINGS, PAIR_OFFER_NOT_FOUND, PAIRING_NOT_FOUND, ROOM_CLOSED, type CommandAnswer, type PairingOffer, ROSTER_CHAIN_MAX_BYTES, ROSTER_CHAIN_MAX_STEPS, type RosterChainAnswer, type RosterChainStep, UPGRADE_REQUIRED } from '../../src/browser/protocol';
import type { OrgTrustVerifier } from './meshguard-org';
import { curatorSettingOf, isAgentRole, isStrictUuid, ROLE_LEASE_TTL_MS, validCuratorSetting, type AgentRole, type RoleLease, type RoleOptIn } from '../../src/browser/roles';
import { isVersion } from '../../src/browser/versions';
import { NEWCOMER_MODES } from '../../src/browser/roster-newcomers';
import { decisionRulesOf, nextDecisionRules, validDecisionRules } from '../../src/browser/decision-rules';
import { canonicalJson, importEncPublicKey, MAX_ROOM_ADMINS, verifyEncBinding, type DeviceCapability, type MemberAdk, type RosterEntry } from '../../src/browser/relay-crypto';
import { canDeviceAdminRoster, canDeviceFailoverHost, isEligibleRosterPublisher, rosterKnown, verifyDelegatedRosterEntry, verifyDeviceCapability, verifyMemberAdk, verifyRoster } from '../../src/browser/roster-crypto';
import { OFFER_LOOKUP, OFFER_MAX_ROOMS, OFFER_TTL_MS, PAIRING_PROOF, PAIRING_SECRET, pairingMessage, APP_DEVICE_LABEL, OFFER_VERSION } from '../../src/browser/pairing';
import { JOIN_PROOF } from '../../src/browser/join-proof';
import { DEVICE_CODE_LOOKUP, DEVICE_CODE_PROOF, DEVICE_CODE_SALT, MAX_CODE_REQUESTS } from '../../src/browser/device-code';
import { MAX_ROOM_AUDIT_ENTRIES, type RoomAuditAction, type RoomAuditEntry, type RoomAuditListResult, type RoomAuditMeta } from '../../src/browser/room-audit-chain';
import { admitBetaDevice, betaDevices, betaPerson, betaRevoked, consumeInvite, inviteMessages } from './invites';
import { KEEP_ACTIVE_MS, type RoomBilling } from './billing';
import { appendRoomAuditEntry, buildTerminalRoomAuditEvent, clearRoomDelegations, computeCommandHashSync, deleteRetiredDevice, findLastHostRosterVersion, getRetiredDevice, getRoomRoster, listRetiredDevices, listRoomAuditEntries, listRoomDelegations, pruneRoomDelegations, MAX_FORMER_DEVICES, MAX_HISTORY_FORMER_DEVICES, activityKept, keepRoomsActive, openAdmission, retireRoom, revokeRetiredDevice, ROOM_META_VERSION, roomUsed, saveRoom, saveRoomDelegation, saveRoomRoster, saveRosterHistory, listRosterChain, upsertRetiredDevice, type ClosedReason } from './store';

/** Only a hash of an agent link's token is kept; the link itself is shown once to the person who made it. */
type StoredInvite = { tokenHash: string; operatorId: string; name: string; expiresAt: number;
  /** A "Replace agent" link: whoever uses it takes this agent's place, keeping its member (see `handOff` in run). */
  replaceMemberId?: string };
/** Cooldown (`until` timestamp) or permanent block (`until: null`) recorded when the host declines a join request. */
type BlockedDevice = { deviceId: string; until: number | null };
type Room = { id: string; title: string; ownerId: string; ownerPerson?: string; admins?: string[]; members: BrowserMember[]; devices: BrowserDevice[]; requests: JoinRequest[]; invites?: StoredInvite[]; blocked?: BlockedDevice[]; settings?: Partial<RoomSettings>; historyEverEnabled?: true; repositories?: string[]; renames?: RenameNotice[]; roomRenames?: RoomRenameNotice[]; handoffs?: AgentHandoff[]; claims?: Claim[]; roleLeases?: RoleLease[]; roleOptIns?: RoleOptIn[]; roleEpochs?: Partial<Record<AgentRole, number>>; memberAdks?: MemberAdk[] };
/** How long a declined device waits before asking to join the same room again. */
export const DECLINE_COOLDOWN_MS = 5 * 60_000;
/** Maximum decline cooldown / block entries retained per room. */
export const MAX_BLOCKED_DEVICES = 256;
/** Claims a room keeps (see `claim`). Answered ones make room first, oldest first. */
export const MAX_CLAIMS = 64;
/** Unanswered claims one agent may hold at once, so no agent can hold every open question. */
export const MAX_LIVE_CLAIMS = 4;
/** How long an answered claim is kept, so a late agent still sees who answered. */
export const CLAIM_KEEP_MS = 24 * 3_600_000;
const INVITE_TTL = 900_000, INVITES_PER_PERSON = 4;
/** Agents one person may operate in one room, by default (LobbyOptions.agentsPerOperator, MESHROOMS_AGENTS_PER_OPERATOR). */
export const AGENTS_PER_OPERATOR = 8;
/** Total admitted devices a room may hold at once (sized for ~25-member rooms with companions and agents). */
export const MAX_ROOM_DEVICES = 48;
/** Devices one member may hold in a room, under MAX_ROOM_DEVICES: one person can't fill the room with devices of their own. */
export const DEVICES_PER_MEMBER = 4;
/** Device codes a device may get wrong in a room per window before `link` answers 429 (codes are 64 bits and expire anyway). */
export const LINK_FAILURES = 8, LINK_FAILURE_WINDOW = 600_000;
/** `roster-chain` answers a device may get per room per minute (a catch-up takes at most ROSTER_HISTORY_KEEP / ROSTER_CHAIN_MAX_STEPS). */
export const ROSTER_CHAIN_PER_MINUTE = 30;
/** Pairing offers (`pair-offer`) the service holds at once, and the wrong lookups one device or address may try per window. */
export const MAX_OFFERS = 512, OFFER_FAILURES = 8;
type Offer = { device: string; name: string; rooms: string[]; expiresAt: number; redeemedBy?: string };
/** Requests that wait in a room at once, per kind (people, companions, agents), so no kind can crowd out another. */
export const WAITING_PER_KIND = 32;
/** Requests from one address that wait in a room at once, so one network can't fill a kind's share on its own. */
export const WAITING_PER_ADDRESS = 16;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
/** Avatars are small pictures kept apart from the room record; members carry only a short hash of theirs. */
const AVATAR_BYTES = 16 * 1024, AVATAR_SIDE = 256, AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
/** `code` is a stable machine-readable reason for errors clients act on (a closed room, an invite problem). */
export class LobbyError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }
function fail(status: number, message: string, code?: string): never { throw new LobbyError(status, message, code); }
/** Parses optional `hostFailover` capability flag on registration/profile commands (implicitly enabled for protocol >= 3). */
function parseHostFailover(payload: Record<string, unknown>, declared?: number): true | undefined {
  if (payload.hostFailover !== undefined && typeof payload.hostFailover !== 'boolean') {
    fail(400, 'Invalid host failover capability.');
  }
  return payload.hostFailover === true || (declared !== undefined && declared >= 3) ? true : undefined;
}
/** Parses optional `roomAdmins` capability flag on registration/profile commands (implicitly enabled for protocol >= 3). */
function parseRoomAdmins(payload: Record<string, unknown>, declared?: number): true | undefined {
  if (payload.roomAdmins !== undefined && typeof payload.roomAdmins !== 'boolean') {
    fail(400, 'Invalid room admins capability.');
  }
  return payload.roomAdmins === true || (declared !== undefined && declared >= 3) ? true : undefined;
}
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
function label(v: unknown, max = 80): string {
  if (typeof v !== 'string') return fail(400, 'Enter a valid name.');
  const cleaned = cleanDisplayName(v);
  if (!cleaned || cleaned.length > max) return fail(400, 'Enter a valid name.');
  return cleaned;
}
/** A member name. `agents` and UI viewer pronouns (`you`, `você`, etc., including homoglyph variants) are reserved. */
function memberName(v: unknown, max = 80): string {
  const name = label(v, max);
  if (foldDisplayName(name) === 'agents' || confusableSkeleton(name) === 'agents') {
    fail(400, '"agents" is reserved: @agents addresses every agent. Choose another name.');
  }
  if (isReservedDisplayName(name)) {
    fail(400, 'That name is reserved. Choose another name.', 'reserved-name');
  }
  return name;
}
/** Members from before agents existed have no role and are people. */
function isPerson(room: Room, memberId: string) { return room.members.some(m => m.id === memberId && (m.role ?? 'human') === 'human'); }
/** Active members currently holding at least one device in the room. */
function activeMembers(room: Room) { return room.members.filter(m => room.devices.some(d => d.memberId === m.id)); }
/** Mentions and approval views resolve by name, so active members and open agent invites keep NFKC+confusable-folded unique names. */
function nameAvailable(room: Room, name: string, pending: StoredInvite[] = [], except?: string) {
  const target = foldDisplayName(name);
  const skeleton = confusableSkeleton(name);
  const taken = [...activeMembers(room).filter(m => m.id !== except).map(m => m.name), ...pending.map(i => i.name)];
  if (taken.some(n => foldDisplayName(n) === target || confusableSkeleton(n) === skeleton)) {
    fail(409, 'Someone in this room already uses that name. Choose a different name.');
  }
}
/** New rooms store their settings; rooms created before hosts approved guests' agents by default keep it off. */
const LEGACY_SETTINGS: Partial<RoomSettings> = { guestAgentApproval: false };
/**
 * The claims that still hold: unanswered ones until they lapse, while their agent is still in the room, and answered ones
 * for CLAIM_KEEP_MS, so an agent that comes late still learns who answered.
 */
const liveClaims = (room: Room, now: number) => (room.claims ?? []).filter(k => k.answered ? now - k.at < CLAIM_KEEP_MS : k.until > now && room.members.some(m => m.id === k.memberId) && room.devices.some(d => d.memberId === k.memberId));
const liveRoleOptIns = (room: Room): RoleOptIn[] => (room.roleOptIns ?? []).filter(o => room.members.some(m => m.id === o.memberId && m.role === 'agent') && room.devices.some(d => d.memberId === o.memberId));
const settingsOf = (room: Room): RoomSettings => ({ ...DEFAULT_ROOM_SETTINGS, ...LEGACY_SETTINGS, ...room.settings });
/** What someone outside the room is told beside `historyForNewcomers`, only where on or off does not say it (newcomersOf). */
const everythingShown = (settings: RoomSettings): { newcomers?: 'all' } => newcomersOf(settings) === 'all' ? { newcomers: 'all' } : {};
/**
 * `maxRooms` caps rooms service-wide (default 256). `invites: 'required'` gates room creation behind operator invite codes.
 * `idleDays` is how long a room lives without an admitted device opening it (default 30).
 */
export type LobbyOptions = { origin: string; /** Agents one person may operate in one room (default AGENTS_PER_OPERATOR). */ agentsPerOperator?: number; /** Other origins of this service, accepted like `origin`. */ aliases?: string[]; now?: () => number; stunUrls?: string[]; turnUrls?: string[]; turnSecret?: string;
  /** Seconds a TURN credential works for new allocations (default TURN_TTL_DEFAULT; TURN_TTL_MIN to TURN_TTL_MAX). */ turnTtlSeconds?: number;
  relayUrl?: string; /** Advertise and accept the E2E relay (relay URL, host-signed rosters, device encryption keys). Default true here; the coordinator process passes its `MESHROOMS_RELAY_ENABLED` flag, which defaults to off. */ relayEnabled?: boolean; maxRooms?: number; /** Rooms one person (or unlinked device) may host at once (default 8). */ maxHostedRooms?: number; invites?: 'required' | 'off'; idleDays?: number; maxSignalChars?: number; minProtocolVersion?: number;
  /** Rolling per-room cap on Layer 2 metadata audit log entries (default `MAX_ROOM_AUDIT_ENTRIES = 10_000`). */ maxAuditEntriesPerRoom?: number;
  /** Optional MeshGuard org-trust verifier (`MESHROOMS_TRUSTED_ORG_PUBKEYS`). */ orgTrust?: OrgTrustVerifier;
  /** Opt-in self-hosted org-cert room creation & join-request attestation (`MESHROOMS_ORG_CERT_ADMISSION=1`, default off). */ orgCertAdmission?: boolean };
/**
 * Connection offers wait in memory for up to 30 seconds. One queue holds at most 32 of 16,000 characters, but there
 * is a queue per device of every room: 256 full rooms could queue about 2 GB, far past the service's memory limit.
 * This many characters of SDP are held in all queues together; beyond it a new offer is refused until some expire.
 * A typical offer is 2,000 to 6,000 characters, so this is several thousand of them at once.
 */
export const MAX_SIGNAL_CHARS = 32_000_000;
/** How long an unpolled WebRTC signal stays queued in memory before expiring. */
export const SIGNAL_TTL_MS = 30_000;
/** Maximum queued signals held for one recipient device at once across all peers in its room. */
export const MAX_SIGNALS_PER_DEVICE = 64;
/** Fair per-sender cap within a recipient's queue so one noisy peer cannot starve other room members. */
export const MAX_SIGNALS_PER_SENDER = 8;
const DAY = 86_400_000;
/** Room activity is written at most hourly per room (less for short idle periods), so polling isn't a write per request. */
const ACTIVITY_WRITE_INTERVAL = 3_600_000;
/** Global in-memory sweeps (presence, link-failure windows, expired signals) run at most once per signal TTL on polls. */
const MEMORY_PRUNE_INTERVAL = SIGNAL_TTL_MS;
/** Expired SQLite command receipts are pruned at most once per minute rather than on every mutating request. */
const RECEIPT_PRUNE_INTERVAL = 60_000;
/** Deduplication needs a fingerprint of a command, not a retained copy of SDP or device codes. */
const fingerprint = (c: SignedCommand['command']) => createHash('sha256').update(JSON.stringify({ ...c, at: 0 })).digest('hex');
/**
 * How long a TURN credential works for a new relay allocation, in seconds (`MESHROOMS_TURN_TTL_SECONDS`). Every status
 * carries a fresh one and clients take it for each new connection, so this only bounds how long a copied credential
 * stays usable, for example by a member who was since removed. An allocation made in time keeps refreshing past it.
 */
export const TURN_TTL_DEFAULT = 900, TURN_TTL_MIN = 300, TURN_TTL_MAX = 86_400;
/** The expiry is rounded up to this step so a room keeps one username meanwhile: a third of the lifetime, at most ten minutes. */
export const turnStep = (ttl: number) => Math.min(600, Math.floor(ttl / 3));
/**
 * How long a device counts as present after its last status poll. Bridges up to 0.2.0-beta.3 poll only after a whole
 * pass that makes their connection offers one peer at a time, so in a busy room a pass outlasted a 10 s window: the
 * agent dropped out between polls, offers to it failed, and every peer kept reconnecting. Kept under the 30 s pruning.
 */
export const PRESENCE_MS = 25_000;

/** SQLite stores admission only. Signaling/presence expire in memory; no chat passes through this service. */
/**
 * A joining device's proof that it holds the secret of the link it joined with (src/browser/join-proof.ts), kept with
 * the device for the member who made the link to check. The service cannot check it (it never sees the secret) and
 * only keeps its shape; anything else is dropped.
 */
const joinProofOf = (payload: Record<string, unknown>): { joinProof?: string } =>
  typeof payload.proof === 'string' && JOIN_PROOF.test(payload.proof) ? { joinProof: payload.proof } : {};

export class BrowserLobby {
  private db: Database;
  private now: () => number;
  private presence = new Map<string, { session: string; at: number }>();
  /** Devices that have polled `status` (`roomId:deviceId`); once seen polling, stale presence lapses their role leases immediately. */
  private everPolled = new Set<string>();
  private signals = new Map<string, (Signal & { at: number })[]>();
  /** The SDP characters queued in `signals`, and the most the service holds at once (see MAX_SIGNAL_CHARS). */
  private signalChars = 0;
  private get maxSignalChars() { return this.options.maxSignalChars ?? MAX_SIGNAL_CHARS; }
  private sequence = 0;
  private epoch = crypto.randomUUID();
  /** Wrong device codes per room and device, in memory like presence: a bound on guessing, not a record. */
  private linkFailures = new Map<string, { count: number; since: number }>();
  private rosterChainCalls = new Map<string, { count: number; since: number }>();
  /** Which address each waiting request came from (`room:request`), in memory like presence: a bound, never stored. */
  private requestAddresses = new Map<string, string>();
  /** When each room's activity was last written and committed; see touch(). */
  private active = new Map<string, number>();
  /** Rooms that currently hold any in-memory state (`active`, `presence`, `signals`, or `requestAddresses`). */
  private liveRooms = new Set<string>();
  /** Activity written by the transaction in progress; it reaches `active` only if that transaction commits. */
  private pending = new Map<string, number>();
  /** Rooms retired by the transaction in progress; forgotten from memory only if that transaction commits. */
  private pendingForget = new Set<string>();
  /** Devices removed by the transaction in progress; cleared from presence/signals only if that transaction commits. */
  private pendingDropDevices: { roomId: string; deviceIds: Set<string> }[] = [];
  /**
   * Waiting requests from an app older than the service's minimum that a command tried to complete: refused, and dropped
   * after the command whether it commits or not (the refusal rolls back the command's own transaction).
   */
  private pendingOutdated: { roomId: string; requestId: string }[] = [];
  /** Audit entries recorded by the transaction in progress; delivered to listeners only if that transaction commits. */
  private pendingAuditEntries: RoomAuditEntry[] = [];
  /** Last time global in-memory maps (presence, linkFailures, signals) were swept on a status poll. */
  private lastMemoryPrune: number;
  /** Last time expired rows were pruned from `receipts`, and any prune performed by the transaction in progress. */
  private lastReceiptPrune: number;
  private pendingReceiptPrune: number | undefined;
  /** Subscribers notified synchronously after a device is removed from a room (used by RelayService). */
  private deviceRemovedListeners = new Set<(roomId: string, deviceId: string) => void>();
  /** Subscribers notified synchronously after a room is closed or expired (used by RelayService). */
  private roomClosedListeners = new Set<(roomId: string) => void>();
  /** Fired after anything in a room that its devices' status would show changed (`deviceId`: only that device's). */
  private roomChangedListeners = new Set<(roomId: string, deviceId?: string) => void>();
  /** Subscribers notified synchronously after a Layer 2 room audit entry commits. */
  private auditEntryListeners = new Set<(entry: RoomAuditEntry) => void>();
  /** The origins a signed command may name: the service's own, and its aliases. */
  private readonly origins: Set<string>;
  /** Paid plans (billing.ts), when the service bills through BentoKit: see useBilling. */
  private billing?: RoomBilling;
  constructor(path: string, private options: LobbyOptions) {
    if (options.maxAuditEntriesPerRoom !== undefined && (!Number.isSafeInteger(options.maxAuditEntriesPerRoom) || options.maxAuditEntriesPerRoom < 1)) {
      throw new Error(`Invalid maxAuditEntriesPerRoom: ${options.maxAuditEntriesPerRoom}`);
    }
    this.origins = new Set([options.origin, ...(options.aliases ?? [])]);
    this.now = options.now || Date.now;
    this.lastMemoryPrune = this.now();
    this.lastReceiptPrune = this.now();
    this.db = openAdmission(path, this.now());
    // Grandfather existing creators and their authenticated companion devices, never guests or agents.
    if (this.inviteRequired) this.grandfatherHosts();
    this.resume();
  }
  close() { try { this.heartbeat(); } finally { this.db.close(); } }
  /**
   * Bills rooms through BentoKit (billing.ts): new rooms record who owns them, statuses show their plan, and a plan that
   * keeps rooms keeps them from idle removal. Only with `billing.enforced` do its limits gate creation and admission.
   */
  useBilling(billing: RoomBilling) { this.billing = billing; }
  get inviteRequired() { return this.options.invites === 'required'; }
  get orgCertAdmission() { return !!this.options.orgCertAdmission && !!this.options.orgTrust; }
  get minProtocolVersion() { return this.options.minProtocolVersion ?? MIN_PROTOCOL_VERSION; }
  get relayEnabled() { return this.options.relayEnabled !== false; }
  get agentsPerOperator() { return this.options.agentsPerOperator ?? AGENTS_PER_OPERATOR; }
  get maxAuditEntriesPerRoom() { return this.options.maxAuditEntriesPerRoom ?? MAX_ROOM_AUDIT_ENTRIES; }
  get relayUrl() { return this.relayUrlFor(this.options.origin); }
  /**
   * The relay a device reaching the service through `origin` is told about: at that origin. A configured relay URL at one
   * of the service's own addresses moves to the device's address too, since each address only takes its own pages'
   * requests; one at a host of its own is kept.
   */
  relayUrlFor(origin: string) {
    const ws = origin.replace(/^http/, 'ws');
    if (!this.options.relayUrl) return `${ws}/api/relay/v1`;
    try {
      const url = new URL(this.options.relayUrl);
      if ([...this.origins].some(own => own.replace(/^http/, 'ws') === url.origin)) return `${ws}${url.pathname}${url.search}`;
    } catch { /* kept as configured */ }
    return this.options.relayUrl;
  }
  /** Every origin of this service. */
  get allOrigins() { return [...this.origins]; }
  /** Registers a hook fired immediately after a device is removed from a room. Returns an unsubscribe function. */
  onDeviceRemoved(listener: (roomId: string, deviceId: string) => void): () => void {
    this.deviceRemovedListeners.add(listener);
    return () => { this.deviceRemovedListeners.delete(listener); };
  }
  /**
   * Registers a hook fired after a room's status changed for its devices: a command that changed the room, a device that
   * came online or changed its session, or (with `deviceId`) a signal queued for one device. The relay pushes status to
   * the devices that watch it, so they don't have to poll. Returns an unsubscribe function.
   */
  onRoomChanged(listener: (roomId: string, deviceId?: string) => void): () => void {
    this.roomChangedListeners.add(listener);
    return () => { this.roomChangedListeners.delete(listener); };
  }
  private changed(roomId: string, deviceId?: string) {
    for (const listener of this.roomChangedListeners) { try { listener(roomId, deviceId); } catch { /* a listener never fails a command */ } }
  }
  /**
   * A device's status, as the `status` command answers it, for a device the relay already authenticated in the room:
   * the same presence, signals and cursor rules. `origin`: the address the device's socket authenticated through.
   */
  statusFor(roomId: string, deviceId: string, payload: Record<string, unknown>, origin?: string): RoomStatus {
    return this.snapshot(this.load(roomId), deviceId, payload, origin && this.origins.has(origin) ? origin : this.options.origin);
  }
  /** Registers a hook fired immediately after a room is closed or retired. Returns an unsubscribe function. */
  onRoomClosed(listener: (roomId: string) => void): () => void {
    this.roomClosedListeners.add(listener);
    return () => { this.roomClosedListeners.delete(listener); };
  }
  /** Registers a hook fired immediately after a Layer 2 metadata audit entry commits. Returns an unsubscribe function. */
  onAuditEntry(listener: (entry: RoomAuditEntry) => void): () => void {
    this.auditEntryListeners.add(listener);
    return () => { this.auditEntryListeners.delete(listener); };
  }
  private emitAuditEntries(entries: RoomAuditEntry[]) {
    for (const entry of entries) {
      for (const listener of this.auditEntryListeners) {
        try { listener(entry); } catch { /* listener errors must not break lobby */ }
      }
    }
  }
  private recordAudit(
    roomId: string,
    action: RoomAuditAction,
    actorMemberId: string | null,
    actorDeviceId: string,
    meta: RoomAuditMeta,
    cmdHash: string,
    targets: { targetMemberId?: string; targetDeviceId?: string } = {},
    at = this.now(),
  ): RoomAuditEntry {
    const entry = appendRoomAuditEntry(
      this.db,
      {
        roomId,
        at,
        action,
        actorMemberId,
        actorDeviceId,
        ...targets,
        meta,
        cmdHash,
      },
      this.maxAuditEntriesPerRoom,
    );
    this.pendingAuditEntries.push(entry);
    return entry;
  }
  /**
   * Verifies a SignedCommand's envelope (protocol, origin, uuid ids, ±60s clock window, expected action(s), ECDSA
   * signature) without opening an IMMEDIATE write lock or writing a receipt row. Used by RelayService for WSS auth
   * and HTTPS fallback routes.
   */
  async verifySignedCommand(
    input: SignedCommand,
    expectedAction: Command['action'] | readonly Command['action'][],
  ): Promise<{ command: Command; deviceId: string; publicKey: string }> {
    const c = input?.command;
    if (!c || c.protocol !== browserProtocol || !this.origins.has(c.origin) || !uuid(c.id) || !uuid(c.roomId) || !Number.isSafeInteger(c.at) || Math.abs(this.now() - c.at) > 60_000 || !c.payload || typeof c.payload !== 'object' || Array.isArray(c.payload)) {
      fail(400, 'This request has expired or is invalid. Try again.');
    }
    const allowed = Array.isArray(expectedAction) ? expectedAction : [expectedAction];
    if (!allowed.includes(c.action)) fail(400, 'Unexpected command action.');
    if (typeof input.publicKey !== 'string' || typeof input.signature !== 'string' || !await verify(input.publicKey, c, input.signature)) {
      fail(401, 'This device could not be authenticated.');
    }
    const id = await deviceId(input.publicKey);
    return { command: c, deviceId: id, publicKey: input.publicKey };
  }
  /**
   * Whether a device takes part in Meshrooms here: admitted (not retired) in some room, or admitted to the beta. Remote
   * control's endpoint (control.ts) serves only these, so a key made a moment ago gets nothing from it.
   */
  participantDevice(id: string): boolean {
    return !!this.db.query('SELECT 1 FROM room_devices WHERE device_id = ? AND retired = 0 LIMIT 1').get(id) || !!betaPerson(this.db, id);
  }
  /** Returns true when `deviceId` is currently an admitted (non-retired) device in `roomId`. */
  isAdmittedDevice(roomId: string, id: string): boolean {
    return !!this.db.query('SELECT 1 FROM room_devices WHERE room_id = ? AND device_id = ? AND retired = 0').get(roomId, id);
  }
  /** Throws 410 if room closed, 404 if room missing, or 403 if device is not admitted. */
  assertAdmittedDevice(roomId: string, id: string): void {
    if (!this.db.query('SELECT 1 FROM rooms WHERE id = ?').get(roomId)) this.roomUnavailable(roomId);
    if (!this.isAdmittedDevice(roomId, id)) fail(403, 'Room admission is required.');
    this.touchStatus(roomId, this.now());
  }
  /** The host's and room admins' admitted devices in `roomId` (all devices that see pending join requests). */
  private hostDevices(roomId: string): string[] {
    const row = this.db.query('SELECT body FROM rooms WHERE id = ?').get(roomId) as { body: string } | null;
    if (!row) return [];
    const room = JSON.parse(row.body) as Room;
    const privileged = new Set<string>([room.ownerId, ...(room.admins ?? [])]);
    return room.devices.filter(d => privileged.has(d.memberId)).map(d => d.id);
  }
  /** Returns the set of currently admitted device ids in `roomId`. */
  admittedDeviceIds(roomId: string): Set<string> {
    const rows = this.db.query('SELECT device_id FROM room_devices WHERE room_id = ? AND retired = 0').all(roomId) as { device_id: string }[];
    return new Set(rows.map(r => r.device_id));
  }
  /** Returns true when `deviceId` is an admitted agent device in `roomId`. */
  isAgentDevice(roomId: string, id: string): boolean {
    const row = this.db.query('SELECT is_human FROM room_devices WHERE room_id = ? AND device_id = ? AND retired = 0').get(roomId, id) as { is_human: number } | null;
    return !!row && row.is_human === 0;
  }
  /** Clears any legacy `wakeable` flags persisted on non-agent devices and returns the pruned `(roomId, deviceId)` pairs. */
  pruneNonAgentWakeable(): { roomId: string; deviceId: string }[] {
    const rows = this.db.query(
      'SELECT room_id AS roomId, device_id AS deviceId FROM room_devices WHERE wakeable = 1 AND is_human = 1 AND retired = 0',
    ).all() as { roomId: string; deviceId: string }[];
    for (const row of rows) {
      try { this.setDeviceWakeable(row.roomId, row.deviceId, false); } catch { /* room or device removed concurrently */ }
    }
    return rows;
  }
  /** Returns true when `deviceId` is an admitted device in `roomId` with `wakeable: true`. */
  isWakeableDevice(roomId: string, id: string): boolean {
    const row = this.db.query('SELECT wakeable FROM room_devices WHERE room_id = ? AND device_id = ? AND retired = 0').get(roomId, id) as { wakeable: number } | null;
    return !!row && row.wakeable === 1;
  }
  /** Persists `wakeable` on an admitted device in both `rooms.body` and `room_devices`. */
  setDeviceWakeable(roomId: string, id: string, wakeable: boolean): void {
    this.db.transaction(() => {
      const room = this.load(roomId);
      const device = room.devices.find(d => d.id === id);
      if (!device) fail(403, 'Room admission is required.');
      if (wakeable) device.wakeable = true;
      else delete device.wakeable;
      saveRoom(this.db, room, true);
    }).immediate();
  }
  /** Reads the latest persisted host-signed roster for `roomId`, or null if none has been published yet. */
  getRoomRoster(roomId: string): SignedRoster | null {
    return getRoomRoster<SignedRoster>(this.db, roomId);
  }
  /**
   * Admits an account-linked device into rooms where the account already holds active human membership.
   * Server admission alone grants no E2EE trust: peers still require a valid ADK `roster-delegate` certificate
   * signed by the member's registered Account Delegation Key in the host-signed roster.
   */
  async admitAccountRooms(
    device: { id: string; publicKey: string; label?: string; enc?: string; encVersion?: number; encSig?: string; cap?: unknown; hostFailover?: true; roomAdmins?: true },
    memberships: readonly { roomId: string; memberId: string }[],
  ): Promise<{ roomId: string; memberId: string; title: string; alreadyInRoom?: boolean; roster?: SignedRoster | null }[]> {
    const results: { roomId: string; memberId: string; title: string; alreadyInRoom?: boolean; roster?: SignedRoster | null }[] = [];
    const safeLabel = typeof device.label === 'string' && cleanDisplayName(device.label) ? cleanDisplayName(device.label).slice(0, 80) : 'Browser';
    for (const { roomId, memberId } of memberships) {
      let prevalidatedEnc: { enc: string; encVersion: number; encSig: string; cap?: DeviceCapability } | undefined;
      if (this.relayEnabled && (device.enc !== undefined || device.encVersion !== undefined || device.encSig !== undefined)) {
        try {
          prevalidatedEnc = await this.parseEncFields(device.publicKey, device.id, roomId, {
            enc: device.enc,
            encVersion: device.encVersion,
            encSig: device.encSig,
            cap: device.cap,
          });
        } catch {
          prevalidatedEnc = undefined;
        }
      }
      const outcome = this.db.transaction(() => {
        let room: Room;
        try { room = this.load(roomId); } catch { return null; }
        const member = room.members.find(m => m.id === memberId && m.role !== 'agent');
        if (!member) return null;
        const at = this.now();
        if (room.blocked?.some(b => b.deviceId === device.id && (b.until === null || b.until > at))) return null;
        const retired = getRetiredDevice(this.db, roomId, device.id);
        if (retired?.revoked) return null;
        const existing = room.devices.find(d => d.id === device.id);
        if (existing) {
          if (existing.memberId !== memberId) return null;
          let updated = false;
          if (prevalidatedEnc && (!existing.encVersion || prevalidatedEnc.encVersion >= existing.encVersion)) {
            Object.assign(existing, prevalidatedEnc);
            updated = true;
          }
          if (device.hostFailover === true && !existing.hostFailover) {
            existing.hostFailover = true;
            updated = true;
          }
          if (device.roomAdmins === true && !existing.roomAdmins) {
            existing.roomAdmins = true;
            updated = true;
          }
          if (updated) saveRoom(this.db, room, false);
          return { roomId, memberId, title: room.title, alreadyInRoom: true as const, roster: getRoomRoster<SignedRoster>(this.db, roomId) };
        }
        if (room.devices.length >= MAX_ROOM_DEVICES) return null;
        if (room.devices.filter(d => d.memberId === memberId).length >= DEVICES_PER_MEMBER) return null;
        room.devices.push({
          id: device.id,
          publicKey: device.publicKey,
          label: safeLabel,
          memberId,
          admittedAt: at,
          ...prevalidatedEnc,
          ...(device.hostFailover === true ? { hostFailover: true as const } : {}),
          ...(device.roomAdmins === true ? { roomAdmins: true as const } : {}),
        });
        deleteRetiredDevice(this.db, roomId, device.id);
        saveRoom(this.db, room, true);
        this.touch(roomId);
        return { roomId, memberId, title: room.title, roster: getRoomRoster<SignedRoster>(this.db, roomId) };
      }).immediate();
      if (outcome) results.push(outcome);
    }
    return results;
  }
  /**
   * Who devices are in `roomId`, for the relay's wake policy: each admitted device's member, whether that member is a
   * person, and an agent's operator. Devices not admitted there are left out; an unknown room gives an empty map.
   */
  memberships(roomId: string, deviceIds: Iterable<string>): Map<string, { memberId: string; human: boolean; operatorId?: string }> {
    const found = new Map<string, { memberId: string; human: boolean; operatorId?: string }>();
    const row = this.db.query('SELECT body FROM rooms WHERE id=?').get(roomId) as { body: string } | null;
    if (!row) return found;
    const room = JSON.parse(row.body) as Room;
    for (const id of deviceIds) {
      const device = room.devices.find(d => d.id === id);
      const member = device && room.members.find(m => m.id === device.memberId);
      if (!member) continue;
      found.set(id, { memberId: member.id, human: (member.role ?? 'human') === 'human', ...(member.operatorId ? { operatorId: member.operatorId } : {}) });
    }
    return found;
  }
  private get idleMs() { return (this.options.idleDays ?? 30) * DAY; }
  private activityInterval() { return Math.min(ACTIVITY_WRITE_INTERVAL, this.idleMs / 4); }
  /** Records that the service is running, so a later start knows how long it was down. */
  private heartbeat() { this.db.query("INSERT OR REPLACE INTO service_state (key, at) VALUES ('heartbeat', ?)").run(this.now()); }
  /**
   * Time the service was down (stopped, or restored from an older backup) doesn't count as idle: every room's activity
   * moves forward by the downtime before anything is swept. Activity after the last heartbeat counts as fresh now.
   */
  private resume() {
    const now = this.now();
    this.db.transaction(() => {
      const last = this.db.query("SELECT at FROM service_state WHERE key='heartbeat'").get() as { at: number } | null;
      if (last && now > last.at) this.db.query('UPDATE room_activity SET at = MIN(at + ?, ?)').run(now - last.at, now);
      this.heartbeat();
    }).immediate();
  }
  /** Reads a real table, so a missing or unreadable database file fails the health check. */
  healthy() { this.db.query('SELECT 1 FROM rooms LIMIT 1').get(); return true; }
  /**
   * Grandfathers the hosts of rooms from before invites into beta_admissions, once: on the first start with invites
   * required, and only on a database that never admitted, revoked or invited anyone (one that did ran the gate before).
   * The `grandfathered` marker in service_state then keeps every later start from doing it again, so whoever hosts a room
   * later (after a host transfer, or a device linked to a revoked person) is never made a creator by a restart: room
   * creation comes only from a redeemed invite. Uses the indexed `room_devices` projection, never `rooms.body`.
   */
  private grandfatherHosts() {
    if (this.db.query("SELECT 1 FROM service_state WHERE key='grandfathered'").get()) return;
    const gated = !!this.db.query('SELECT 1 FROM beta_admissions UNION ALL SELECT 1 FROM beta_revocations UNION ALL SELECT 1 FROM creation_invites LIMIT 1').get();
    this.db.transaction(() => {
      if (!gated) this.grandfatherOnce();
      this.db.query("INSERT OR IGNORE INTO service_state (key, at) VALUES ('grandfathered', ?)").run(this.now());
    }).immediate();
  }
  private grandfatherOnce() {
    const pendingRooms = this.db.query(
      `SELECT DISTINCT rd.room_id
       FROM room_devices rd
       LEFT JOIN beta_admissions ba ON ba.device = rd.device_id
       LEFT JOIN beta_revocations br ON br.device = rd.device_id
       WHERE rd.is_host = 1 AND rd.is_human = 1 AND rd.retired = 0 AND ba.device IS NULL AND br.device IS NULL`
    ).all() as { room_id: string }[];
    const hostStmt = this.db.query(
      // A host the operator revoked (invites.ts revoke-person) stays revoked.
      'SELECT device_id FROM room_devices WHERE room_id = ? AND is_host = 1 AND is_human = 1 AND retired = 0 AND device_id NOT IN (SELECT device FROM beta_revocations)'
    );
    for (const { room_id } of pendingRooms) {
      const hosts = (hostStmt.all(room_id) as { device_id: string }[]).map(row => row.device_id);
      if (!hosts.length) continue;
      const person = hosts.map(d => betaPerson(this.db, d)).find(Boolean) ?? hosts[0];
      if (person) this.admitCreator(hosts, person, true);
    }
  }
  /**
   * Devices linked before beta redemption belong to the same person too. Never follow agent operators or names.
   * Grandfathering (`grandfather`) skips devices the operator revoked; admitting after a new invite, or by a linker who
   * holds admission, clears their revocation.
   */
  private admitCreator(initial: string | string[], person?: string, grandfather = false) {
    const start = Array.isArray(initial) ? initial : [initial];
    if (!start.length) return;
    const owner = person ?? start[0];
    const seen = new Set<string>(start);
    const queue = [...start];
    const linkedStmt = this.db.query(
      `SELECT DISTINCT b.device_id
       FROM room_devices a
       JOIN room_devices b ON a.room_id = b.room_id AND a.member_id = b.member_id
       WHERE a.device_id = ? AND a.is_human = 1 AND a.retired = 0 AND b.retired = 0`
    );
    while (queue.length) {
      const current = queue.shift()!;
      for (const { device_id } of linkedStmt.all(current) as { device_id: string }[]) {
        if (!seen.has(device_id)) { seen.add(device_id); queue.push(device_id); }
      }
    }
    for (const id of seen) {
      if (grandfather && betaRevoked(this.db, id)) continue;
      this.db.query('DELETE FROM beta_revocations WHERE device=?').run(id);
      admitBetaDevice(this.db, id, owner, this.now());
    }
  }
  /**
   * Counts rooms hosted by an admitted person across all linked devices (including retired host keys and `owner_person`),
   * or by the single calling device when unlinked or invites are off. Uses indexed SQL rather than scanning room JSON.
   */
  private hostedCount(id: string, owner: string | undefined): number {
    const devices = owner ? [...new Set([...betaDevices(this.db, owner), id])] : [id];
    const placeholders = devices.map(() => '?').join(',');
    if (owner !== undefined) {
      return (this.db.query(
        `SELECT COUNT(*) AS n FROM (
          SELECT room_id AS id FROM room_devices WHERE is_host = 1 AND device_id IN (${placeholders})
          UNION
          SELECT id FROM rooms WHERE owner_person = ?
        )`
      ).get(...devices, owner) as { n: number }).n;
    }
    return (this.db.query(
      `SELECT COUNT(DISTINCT room_id) AS n FROM room_devices WHERE is_host = 1 AND device_id IN (${placeholders})`
    ).get(...devices) as { n: number }).n;
  }
  private roomUnavailable(id: string): never {
    const closed = this.db.query('SELECT reason FROM closed_rooms WHERE id=?').get(id) as { reason: ClosedReason } | null;
    if (closed) {
      if (this.liveRooms.has(id)) this.forget(id);
      fail(410, closed.reason === 'closed' ? 'This room was closed by its host.'
        : closed.reason === 'expired' ? 'This room was removed because nobody opened it for a long time.' : 'This room was removed by the service operator.', ROOM_CLOSED);
    }
    return fail(404, 'This room is unavailable. Check the invitation.');
  }
  private load(id: string): Room {
    const row = this.db.query('SELECT body FROM rooms WHERE id=?').get(id) as { body: string } | null;
    if (row) return JSON.parse(row.body);
    return this.roomUnavailable(id);
  }
  /** Drops waiting requests a command was refused for completing (run, `refuseOutdated`), in a transaction of their own. */
  private dropOutdated(drops: { roomId: string; requestId: string }[]) {
    const rooms = new Set(drops.map(d => d.roomId));
    this.db.transaction(() => {
      for (const roomId of rooms) {
        const row = this.db.query('SELECT body FROM rooms WHERE id=?').get(roomId) as { body: string } | null;
        const room = row ? JSON.parse(row.body) as Room : undefined, gone = new Set(drops.filter(d => d.roomId === roomId).map(d => d.requestId));
        if (!room?.requests.some(r => gone.has(r.id))) continue;
        room.requests = room.requests.filter(r => !gone.has(r.id));
        saveRoom(this.db, room, false);
      }
    }).immediate();
    for (const roomId of rooms) for (const host of this.hostDevices(roomId)) this.changed(roomId, host);
  }
  /**
   * An admitted device opened or used the room: it stays for another idle period. Called inside a write transaction;
   * written at most every hour, or a quarter of the idle period if that is shorter.
   */
  private touch(roomId: string) {
    const at = this.now(), last = this.pending.get(roomId) ?? this.active.get(roomId);
    if (last !== undefined && at - last < this.activityInterval()) return last;
    this.db.query('INSERT OR REPLACE INTO room_activity (id, at) VALUES (?,?)').run(roomId, at);
    roomUsed(this.db, roomId);
    this.pending.set(roomId, at);
    return at;
  }
  /**
   * Non-blocking activity check for read-only status polls: returns the cached activity timestamp with zero SQLite writes
   * (and zero `BEGIN IMMEDIATE` locks) while within the activity interval, and acquires a write transaction only when the
   * on-disk timestamp actually needs advancing.
   */
  private touchStatus(roomId: string, at: number): number {
    const interval = this.activityInterval();
    const cached = this.active.get(roomId);
    if (cached !== undefined && at - cached < interval) return cached;
    if (cached === undefined) {
      const row = this.db.query('SELECT at FROM room_activity WHERE id=?').get(roomId) as { at: number } | null;
      // An activity the sweep moved up for a plan (keepRoomsActive) is no use of the room's: this one is written over it.
      if (row && at - row.at < interval && !activityKept(this.db, roomId)) {
        this.active.set(roomId, row.at);
        this.liveRooms.add(roomId);
        return row.at;
      }
    }
    const written = this.db.transaction(() => {
      if (!this.db.query('SELECT 1 FROM rooms WHERE id=?').get(roomId)) return undefined;
      this.db.query('INSERT OR REPLACE INTO room_activity (id, at) VALUES (?,?)').run(roomId, at);
      roomUsed(this.db, roomId);
      return at;
    }).immediate();
    if (written === undefined) return this.roomUnavailable(roomId);
    this.active.set(roomId, written);
    this.liveRooms.add(roomId);
    return written;
  }
  private forget(roomId: string) {
    this.liveRooms.delete(roomId);
    this.active.delete(roomId); this.pending.delete(roomId);
    const prefix = `${roomId}:`;
    for (const key of this.presence.keys()) if (key.startsWith(prefix)) this.presence.delete(key);
    for (const key of this.everPolled) if (key.startsWith(prefix)) this.everPolled.delete(key);
    for (const key of this.requestAddresses.keys()) if (key.startsWith(prefix)) this.requestAddresses.delete(key);
    for (const [key, queue] of this.signals) {
      if (!key.startsWith(prefix)) continue;
      for (const s of queue) this.signalChars -= s.description.sdp?.length ?? 0;
      this.signals.delete(key);
    }
    for (const listener of this.roomClosedListeners) {
      try { listener(roomId); } catch { /* listener errors must not break lobby cleanup */ }
    }
  }
  /** Removes presence and all queued signals addressed to or sent by `deviceIds` in `roomId`, keeping `signalChars` exact. */
  private dropDevices(roomId: string, deviceIds: Set<string>) {
    const prefix = `${roomId}:`;
    for (const deviceId of deviceIds) {
      const key = `${prefix}${deviceId}`;
      this.presence.delete(key);
      this.everPolled.delete(key);
      const queue = this.signals.get(key);
      if (queue) {
        for (const s of queue) this.signalChars -= s.description.sdp?.length ?? 0;
        this.signals.delete(key);
      }
    }
    for (const [key, queue] of this.signals) {
      if (!key.startsWith(prefix)) continue;
      let dropped = 0;
      const kept: (Signal & { at: number })[] = [];
      for (const s of queue) {
        if (deviceIds.has(s.from)) dropped += s.description.sdp?.length ?? 0;
        else kept.push(s);
      }
      if (dropped > 0 || kept.length !== queue.length) {
        this.signalChars -= dropped;
        if (kept.length) this.signals.set(key, kept); else this.signals.delete(key);
      }
    }
    for (const deviceId of deviceIds) {
      for (const listener of this.deviceRemovedListeners) {
        try { listener(roomId, deviceId); } catch { /* listener errors must not break lobby cleanup */ }
      }
    }
  }
  /**
   * Rooms no admitted device opened within the idle period (`idle`). With billing on, enforced or not, a room's owner
   * decides: a plan that keeps rooms keeps it (`kept`, with how old its activity is), and a lapsed one counts from when
   * it ended (billing.ts, idleDeadline).
   */
  private idleRooms(now: number): { idle: { id: string }[]; kept: { id: string; at: number }[] } {
    const billing = this.billing;
    if (!billing) return { idle: this.db.query('SELECT id FROM room_activity WHERE at < ?').all(now - this.idleMs) as { id: string }[], kept: [] };
    const idle: { id: string }[] = [], kept: { id: string; at: number }[] = [];
    for (const row of this.db.query('SELECT id, at FROM room_activity').all() as { id: string; at: number }[]) {
      const deadline = billing.idleDeadline(this.db, row.id, row.at, now, this.idleMs);
      if (deadline === undefined) kept.push(row);
      else if (deadline < now) idle.push(row);
    }
    return { idle, kept };
  }
  /** Retires idle rooms inside an active write transaction, deferring in-memory cleanup until commit. */
  private retireIdleRooms(): number {
    const now = this.now();
    const { idle } = this.idleRooms(now);
    let removed = 0;
    for (const { id } of idle) {
      if (!this.db.query('SELECT 1 FROM rooms WHERE id=?').get(id)) continue;
      if (this.auditEntryListeners.size > 0) {
        this.pendingAuditEntries.push(buildTerminalRoomAuditEvent(this.db, {
          roomId: id,
          at: now,
          action: 'room.expire',
          actorMemberId: null,
          actorDeviceId: 'system',
          meta: { reason: 'expired' },
          cmdHash: '',
        }));
      }
      if (retireRoom(this.db, id, 'expired', now)) { this.pendingForget.add(id); removed++; }
    }
    return removed;
  }
  /** Removes rooms no admitted device opened within the idle period. Returns how many were removed. */
  sweep(): number {
    this.heartbeat();
    const now = this.now();
    const { idle, kept } = this.idleRooms(now);
    // Rooms a plan keeps look recently used to whatever reads their activity next: a previous release after a rollback,
    // or this one with billing off. Each then gives them a whole idle period, as a lapse would. Their real last use is kept.
    const stale = kept.filter(room => room.at < now - KEEP_ACTIVE_MS).map(room => room.id);
    if (stale.length) this.db.transaction(() => keepRoomsActive(this.db, stale, now)).immediate();
    let removed = 0;
    for (const { id } of idle) {
      let expiredEntry: RoomAuditEntry | undefined;
      const retired = this.db.transaction(() => {
        if (!this.db.query('SELECT 1 FROM rooms WHERE id=?').get(id)) return false;
        if (this.auditEntryListeners.size > 0) {
          expiredEntry = buildTerminalRoomAuditEvent(this.db, {
            roomId: id,
            at: now,
            action: 'room.expire',
            actorMemberId: null,
            actorDeviceId: 'system',
            meta: { reason: 'expired' },
            cmdHash: '',
          });
        }
        return retireRoom(this.db, id, 'expired', now);
      }).immediate();
      if (retired) {
        if (expiredEntry) this.emitAuditEntries([expiredEntry]);
        this.forget(id);
        removed++;
      }
    }
    this.db.query('DELETE FROM room_activity WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE rooms.id = room_activity.id)').run();
    return removed;
  }
  /**
   * Whether this is a retry of a command already answered (same device, id and content), so it isn't charged again.
   * Unverified: a forged retry can only get the recorded answer or fail verification in execute().
   */
  async answered(input: unknown): Promise<boolean> {
    const { command: c, publicKey } = (input ?? {}) as Partial<SignedCommand>;
    if (!c || typeof c !== 'object' || !uuid(c.id) || typeof publicKey !== 'string' || publicKey.length !== 88) return false;
    let device: string;
    try { device = await deviceId(publicKey); } catch { return false; }
    const row = this.db.query('SELECT body FROM receipts WHERE device=? AND id=?').get(device, c.id) as { body: string } | null;
    return row?.body === fingerprint(c);
  }
  publicRoom(id: string) {
    const row = this.db.query('SELECT id, title, body FROM rooms WHERE id=?').get(id) as { id: string; title: string | null; body: string | null } | null;
    if (row) {
      const room = row.body ? JSON.parse(row.body) as Room : undefined;
      return {
        roomId: row.id,
        title: room?.title ?? row.title ?? '',
        historyForNewcomers: room ? settingsOf(room).historyForNewcomers : DEFAULT_ROOM_SETTINGS.historyForNewcomers,
        ...(room ? everythingShown(settingsOf(room)) : {}),
      };
    }
    return this.roomUnavailable(id);
  }
  /** A member's current avatar, only when the hash matches, so an old link never shows a newer picture. */
  avatar(roomId: string, memberId: string, hash: string) {
    return this.db.query('SELECT type, bytes FROM avatars WHERE room=? AND member=? AND hash=?').get(roomId, memberId, hash) as { type: string; bytes: Uint8Array } | null;
  }
  /**
   * `address`: who sent the command, as the HTTP layer keys addresses (one IPv4 address, or an IPv6 /64), for the cap
   * on waiting requests per address. Commands without one (tests, local tools) aren't capped by address.
   */
  /**
   * `admit`, when given, runs once the request is valid and its device authenticated, right before the command, with no
   * await in between: a quota it takes (see http.ts) is taken by exactly the requests that run. It may throw a LobbyError.
   */
  /**
   * Validates optional ECDH `enc` + `encVersion` + `encSig` fields before entering the synchronous write transaction, and
   * the device's capability statement (`cap`, src/browser/relay-crypto.ts DeviceCapability), which comes only with them
   * and must be the device's own statement for this room and that key. The service stores and relays it; members check
   * it again, so dropping or replaying one only ever leaves a device unlisted.
   */
  private async parseEncFields(
    publicKey: string,
    id: string,
    roomId: string,
    payload: Record<string, unknown>,
  ): Promise<{ enc: string; encVersion: number; encSig: string; cap?: DeviceCapability } | undefined> {
    const { enc, encVersion, encSig, cap } = payload;
    if (enc === undefined && encVersion === undefined && encSig === undefined) {
      if (cap !== undefined) fail(400, 'Invalid device capability.');
      return undefined;
    }
    if (typeof enc !== 'string' || enc.length !== 88 || typeof encVersion !== 'number' || !Number.isInteger(encVersion) || encVersion < 1 || typeof encSig !== 'string' || encSig.length !== 88) {
      fail(400, 'Invalid device encryption key metadata.');
    }
    try { await importEncPublicKey(enc); } catch { fail(400, 'Invalid device encryption public key.'); }
    const roomBound = await verifyEncBinding(publicKey, { room: roomId, deviceId: id, enc, encVersion }, encSig);
    if (!roomBound) {
      const profileBound = await verifyEncBinding(publicKey, { room: '*', deviceId: id, enc, encVersion }, encSig);
      if (!profileBound) fail(400, 'Invalid device encryption key signature.');
    }
    if (cap === undefined) return { enc, encVersion, encSig };
    if (!await verifyDeviceCapability(publicKey, { room: roomId, deviceId: id, enc, encVersion }, cap)) fail(400, 'Invalid device capability.');
    const { level, at, sig } = cap as DeviceCapability;
    return { enc, encVersion, encSig, cap: { level, at, sig } };
  }
  /**
   * `roster-chain {since, include?}`: the rosters kept after version `since` (src/browser/roster-check.ts catchUpRoster),
   * for a device of the room that missed them. They are signed, so the service only stores and hands them out. Bounded
   * by ROSTER_CHAIN_MAX_STEPS and ROSTER_CHAIN_MAX_BYTES per answer, and ROSTER_CHAIN_PER_MINUTE answers per device and room.
   */
  private rosterChain(roomId: string, deviceId: string, payload: Record<string, unknown>): RosterChainAnswer {
    if (!this.relayEnabled) fail(404, 'The relay is not enabled on this server.');
    const room = this.load(roomId);
    if (!room.devices.some(d => d.id === deviceId)) fail(403, 'Room admission is required.');
    const { since, include, fromHost } = payload;
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0 || (include !== undefined && include !== true) || (fromHost !== undefined && fromHost !== true)) fail(400, 'Ask for the rosters after a version number.');
    const key = `${roomId}:${deviceId}`, now = this.now(), seen = this.rosterChainCalls.get(key);
    const window = seen && now - seen.since < 60_000 ? seen : { since: now, count: 0 };
    if (window.count >= ROSTER_CHAIN_PER_MINUTE) fail(429, 'Too many roster requests. Try again in a minute.');
    this.rosterChainCalls.set(key, { since: window.since, count: window.count + 1 });
    if (this.rosterChainCalls.size > 10_000) for (const [k, v] of this.rosterChainCalls) if (now - v.since >= 60_000) this.rosterChainCalls.delete(k);
    const current = getRoomRoster<SignedRoster>(this.db, roomId)?.body.version ?? 0;
    const effectiveSince = fromHost === true ? (findLastHostRosterVersion(this.db, roomId) ?? (since as number)) : (since as number);
    const effectiveInclude = fromHost === true ? true : include === true;
    const { steps, complete } = listRosterChain(this.db, roomId, effectiveSince, { include: effectiveInclude, maxSteps: ROSTER_CHAIN_MAX_STEPS, maxBytes: ROSTER_CHAIN_MAX_BYTES });
    return { roomId, since: effectiveSince, current, steps: steps as RosterChainStep[], complete };
  }
  /** Returns hash-chained metadata audit entries for an admitted human member of `roomId`. */
  private auditList(roomId: string, deviceId: string, payload: Record<string, unknown>): RoomAuditListResult {
    const room = this.load(roomId);
    const actor = room.devices.find(d => d.id === deviceId);
    if (!actor) fail(403, 'Room admission is required.');
    if (!isPerson(room, actor.memberId)) fail(403, 'Only people in this room can view the audit log.');
    const { afterSeq, limit } = payload;
    if (afterSeq !== undefined && (typeof afterSeq !== 'number' || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      fail(400, 'Invalid audit query parameters.');
    }
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || !Number.isInteger(limit))) {
      fail(400, 'Invalid audit query parameters.');
    }
    this.touchStatus(room.id, this.now());
    const isAdmin = actor.memberId === room.ownerId || Boolean(room.admins?.includes(actor.memberId));
    return listRoomAuditEntries(this.db, room.id, {
      afterSeq,
      limit,
      viewer: { isHost: isAdmin, memberId: actor.memberId },
    });
  }
  private verifyOrgAdmissionProof(
    c: SignedCommand['command'],
    action: 'create' | 'request',
    id: string,
  ): OrgCertAttestation {
    const verdict = this.options.orgTrust!.verifyAdmissionProof(c.payload.orgProof, {
      origin: c.origin,
      action,
      roomId: c.roomId,
      deviceId: id,
      nowMs: this.now(),
    });
    if (verdict.ok) return verdict.attestation;
    switch (verdict.reason) {
      case 'untrusted-org':
        fail(403, 'This organization certificate is not trusted by this server.', 'org-cert-untrusted');
      case 'expired':
      case 'stale-timestamp':
        fail(403, 'This organization certificate or proof has expired.', 'org-cert-expired');
      case 'revoked':
      case 'issuer-revoked':
        fail(403, 'This organization certificate has been revoked.', 'org-cert-revoked');
      case 'revocations-unavailable':
        fail(503, 'Organization certificate revocation status is unavailable.', 'org-cert-revocations-unavailable');
      default:
        fail(403, 'This organization certificate proof is invalid.', 'org-cert-invalid');
    }
  }
  /** `declared`: the protocol version the command's sender declared (http.ts), kept with a request it files. */
  async execute(input: SignedCommand, address?: string, admit?: () => void, declared?: number): Promise<RoomStatus | RoomAuditListResult | RosterChainAnswer | ({ roomId: string; token?: string } & CommandAnswer)> {
    const c = input?.command;
    if (!c || c.protocol !== browserProtocol || !this.origins.has(c.origin) || !uuid(c.id) || !uuid(c.roomId) || !Number.isSafeInteger(c.at) || Math.abs(this.now() - c.at) > 60_000 || !c.payload || typeof c.payload !== 'object' || Array.isArray(c.payload)) fail(400, 'This request has expired or is invalid. Try again.');
    // Remote control's id and the account endpoint's name no room, and no room may take them.
    if (c.roomId === CONTROL_ROOM_ID || c.roomId === ACCOUNT_ROOM_ID) fail(400, 'This request has expired or is invalid. Try again.');
    if (typeof input.publicKey !== 'string' || typeof input.signature !== 'string' || !await verify(input.publicKey, c, input.signature)) fail(401, 'This device could not be authenticated.');
    const id = await deviceId(input.publicKey);
    admit?.();
    // Read-only commands run outside any BEGIN IMMEDIATE write lock so routine status polls never block writers or each other.
    if (c.action === 'creation-status') {
      let orgCert: OrgCertAttestation | undefined;
      if (this.orgCertAdmission && c.payload.orgProof !== undefined) {
        const verdict = this.options.orgTrust!.verifyAdmissionProof(c.payload.orgProof, {
          origin: c.origin,
          action: 'creation-status',
          roomId: c.roomId,
          deviceId: id,
          nowMs: this.now(),
        });
        if (verdict.ok) orgCert = verdict.attestation;
      }
      return { roomId: c.roomId, admitted: !this.inviteRequired || !!betaPerson(this.db, id) || !!orgCert, ...(orgCert ? { orgCert } : {}) };
    }
    if (c.action === 'status') return this.snapshot(this.load(c.roomId), id, c.payload, c.origin);
    if (c.action === 'audit-list') return this.auditList(c.roomId, id, c.payload);
    if (c.action === 'roster-chain') return this.rosterChain(c.roomId, id, c.payload);
    if (c.action === 'pair-offer' || c.action === 'pair-redeem' || c.action === 'pair-cancel') return this.pairOffer(c, id, address);
    let prevalidatedOrgCert: OrgCertAttestation | undefined;
    if (this.orgCertAdmission && (c.action === 'create' || c.action === 'request') && c.payload.orgProof !== undefined) {
      if (c.action === 'request') this.load(c.roomId);
      prevalidatedOrgCert = this.verifyOrgAdmissionProof(c, c.action, id);
    }
    // A room's creation or an admission checks its owner's plan: a statement the service doesn't hold is fetched first.
    if (this.billing?.enforced && (c.action === 'create' || c.action === 'decide' || c.action === 'link')) await this.billing.prepare(c.action, c.roomId, id);
    // Async cryptographic validation of optional device `enc` keys or `roster-publish` runs before the synchronous IMMEDIATE transaction.
    let prevalidatedEnc: { enc: string; encVersion: number; encSig: string; cap?: DeviceCapability } | undefined;
    let prevalidatedAdk: MemberAdk | undefined;
    if (c.action === 'create' || c.action === 'request' || c.action === 'agent-redeem' || c.action === 'profile') {
      if (c.action === 'profile') {
        const room = this.load(c.roomId);
        const actorDevice = room.devices.find(d => d.id === id);
        if (!actorDevice) fail(403, 'Join this room first.');
        if (c.payload.adk !== undefined || c.payload.adkSig !== undefined) {
          const actorMember = room.members.find(m => m.id === actorDevice.memberId);
          if (!actorMember || actorMember.role === 'agent') fail(403, 'Only people can register an Account Delegation Key.');
          if (typeof c.payload.adk !== 'string' || c.payload.adk.length !== 88 || typeof c.payload.adkSig !== 'string' || c.payload.adkSig.length !== 88) {
            fail(400, 'Invalid Account Delegation Key.');
          }
          const candidate: MemberAdk = { memberId: actorDevice.memberId, adk: c.payload.adk, by: id, sig: c.payload.adkSig };
          if (!await verifyMemberAdk(input.publicKey, c.roomId, candidate)) {
            fail(400, 'Invalid Account Delegation Key signature.');
          }
          prevalidatedAdk = candidate;
        }
      }
      // With the relay off these fields are ignored, as they were before the relay existed: no encryption key is stored or advertised.
      if (this.relayEnabled) prevalidatedEnc = await this.parseEncFields(input.publicKey, id, c.roomId, c.payload);
    }
    // Short-circuit idempotent retries of already-committed signed roster commands before async prevalidation so a
    // dropped HTTP response whose retry arrives after `room_rosters` advanced still gets its original receipt instead
    // of a false 409 stale-roster.
    if (c.action === 'roster-publish' || c.action === 'transfer-host' || c.action === 'set-admins') {
      const existingReceipt = this.db.query('SELECT body,result FROM receipts WHERE device=? AND id=?').get(id, c.id) as { body: string; result: string } | null;
      if (existingReceipt) {
        if (existingReceipt.body !== fingerprint(c)) fail(409, 'That request ID was already used.');
        return JSON.parse(existingReceipt.result);
      }
    }
    let prevalidatedRoster: { roster: SignedRoster; expectedPrevVersion: number } | undefined;
    if (c.action === 'roster-publish') {
      if (!this.relayEnabled) fail(404, 'The relay is not enabled on this server.');
      // Ensure room exists (404/410) and caller is admitted (403) BEFORE running verifyRoster crypto.
      const room = this.load(c.roomId);
      if (!room.devices.some(d => d.id === id)) fail(403, 'Room admission is required.');
      const existing = getRoomRoster<SignedRoster>(this.db, c.roomId);
      const incoming = c.payload.roster as SignedRoster | undefined;
      // A legacy roster (no head mark) is taken only while the stored one is legacy: once a marked one is stored, never again.
      const verdict = await verifyRoster(c.payload.roster, { roomId: c.roomId, previous: existing ?? undefined, legacy: true });
      if (!verdict.ok) {
        // When a concurrent authorized publisher (host, failover host, or room admin) publishes a cryptographically
        // valid candidate built on an already-superseded version published by a DIFFERENT device, return 409 stale-roster
        // so it catches up and converges cleanly (forged/corrupt payloads, duplicate replays, self-equivocation, and
        // unauthorized callers still fail with 400).
        if (
          existing
          && incoming && typeof incoming === 'object' && !Array.isArray(incoming)
          && incoming.body && typeof incoming.body === 'object' && !Array.isArray(incoming.body)
          && incoming.body.room === c.roomId
          && typeof incoming.body.version === 'number' && Number.isSafeInteger(incoming.body.version)
          && incoming.body.version >= 2 && incoming.body.version <= existing.body.version
          && typeof incoming.signature === 'string' && incoming.signature.length === 88
          && incoming.signature !== existing.signature
          && isEligibleRosterPublisher(existing.body, id)
        ) {
          const incomingSigner = incoming.body.by ?? incoming.body.host;
          const existingAtIncomingVer = incoming.body.version === existing.body.version
            ? existing
            : (() => {
                const s = listRosterChain(this.db, c.roomId, incoming.body.version, { include: true, maxSteps: 1, maxBytes: ROSTER_CHAIN_MAX_BYTES }).steps[0];
                return s && 'roster' in s ? s.roster as SignedRoster : undefined;
              })();
          const existingSignerAtVer = existingAtIncomingVer ? (existingAtIncomingVer.body.by ?? existingAtIncomingVer.body.host) : undefined;
          if (incomingSigner === id && existingSignerAtVer !== id) {
            const prevStep = listRosterChain(this.db, c.roomId, incoming.body.version - 1, {
              include: true, maxSteps: 1, maxBytes: ROSTER_CHAIN_MAX_BYTES,
            }).steps[0];
            if (prevStep && 'roster' in prevStep) {
              const historical = await verifyRoster(incoming, { roomId: c.roomId, previous: prevStep.roster as SignedRoster, legacy: true });
              if (historical.ok) fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
            } else if (incoming.body.by === undefined && incoming.body.host === id && existing.body.host !== id && Boolean(canDeviceFailoverHost(existing.body, id))) {
              const standalone = await verifyRoster(incoming, { roomId: c.roomId, legacy: true });
              if (standalone.ok) fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
            }
          }
        }
        fail(400, `Invalid roster: ${verdict.reason}`);
      }
      prevalidatedRoster = { roster: c.payload.roster as SignedRoster, expectedPrevVersion: existing?.body.version ?? 0 };
    }
    if (c.action === 'set-admins' && c.payload.roster !== undefined) {
      if (!this.relayEnabled) fail(404, 'The relay is not enabled on this server.');
      const room = this.load(c.roomId);
      const actor = room.devices.find(d => d.id === id);
      if (!actor) fail(403, 'Room admission is required.');
      if (actor.memberId !== room.ownerId) fail(403, 'Only the host can manage room admins.');
      const rawExpected = c.payload.expectedPrevVersion;
      if (rawExpected !== undefined && (typeof rawExpected !== 'number' || !Number.isSafeInteger(rawExpected) || rawExpected < 0)) {
        fail(400, 'Invalid expected roster version.');
      }
      const existing = getRoomRoster<SignedRoster>(this.db, c.roomId);
      if (!existing) fail(400, 'Cannot set admins with a roster for a room with no roster.');
      if (rawExpected !== undefined && rawExpected !== existing.body.version) {
        fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
      }
      const incoming = c.payload.roster as SignedRoster | undefined;
      if (
        rawExpected === undefined
        && incoming && typeof incoming === 'object' && !Array.isArray(incoming)
        && incoming.body && typeof incoming.body === 'object' && !Array.isArray(incoming.body)
        && incoming.body.room === c.roomId
        && typeof incoming.body.version === 'number' && Number.isSafeInteger(incoming.body.version)
        && incoming.body.version >= 2 && incoming.body.version <= existing.body.version
        && incoming.body.by === undefined
        && typeof incoming.signature === 'string' && incoming.signature.length === 88
        && incoming.signature !== existing.signature
      ) {
        const prevStep = listRosterChain(this.db, c.roomId, incoming.body.version - 1, {
          include: true, maxSteps: 1, maxBytes: ROSTER_CHAIN_MAX_BYTES,
        }).steps[0];
        if (prevStep && 'roster' in prevStep) {
          const historical = await verifyRoster(incoming, { roomId: c.roomId, previous: prevStep.roster as SignedRoster, legacy: true });
          if (historical.ok) fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
        }
      }
      const verdict = await verifyRoster(c.payload.roster, { roomId: c.roomId, previous: existing, legacy: true });
      if (!verdict.ok) fail(400, `Invalid roster: ${verdict.reason}`);
      prevalidatedRoster = { roster: c.payload.roster as SignedRoster, expectedPrevVersion: existing.body.version };
    }
    if (c.action === 'transfer-host' && c.payload.roster !== undefined) {
      if (!this.relayEnabled) fail(404, 'The relay is not enabled on this server.');
      const room = this.load(c.roomId);
      const actor = room.devices.find(d => d.id === id);
      if (!actor) fail(403, 'Room admission is required.');
      const rawExpected = c.payload.expectedPrevVersion;
      if (rawExpected !== undefined && (typeof rawExpected !== 'number' || !Number.isSafeInteger(rawExpected) || rawExpected < 0)) {
        fail(400, 'Invalid expected roster version.');
      }
      const existing = getRoomRoster<SignedRoster>(this.db, c.roomId);
      const existingHostMemberId = existing?.body.devices.find(d => d.id === existing.body.host)?.memberId;
      const targetId = c.payload.memberId;
      const splitBrainAllowed = Boolean(
        existing
        && uuid(targetId)
        && room.ownerId === targetId
        && existingHostMemberId
        && existingHostMemberId === actor.memberId
        && existingHostMemberId !== targetId,
      );
      if (actor.memberId !== room.ownerId && !splitBrainAllowed) {
        fail(403, 'Only the host can transfer hosting.');
      }
      if (!existing) fail(400, 'Cannot transfer a roster for a room with no roster.');
      if (rawExpected !== undefined && rawExpected !== existing.body.version) {
        fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
      }
      const incoming = c.payload.roster as SignedRoster | undefined;
      if (
        rawExpected === undefined
        && incoming && typeof incoming === 'object' && !Array.isArray(incoming)
        && incoming.body && typeof incoming.body === 'object' && !Array.isArray(incoming.body)
        && incoming.body.room === c.roomId
        && typeof incoming.body.version === 'number' && Number.isSafeInteger(incoming.body.version)
        && incoming.body.version >= 2 && incoming.body.version <= existing.body.version
        && incoming.body.tv === 1 && typeof incoming.transfer === 'string'
        && typeof incoming.signature === 'string' && incoming.signature.length === 88
        && incoming.signature !== existing.signature
      ) {
        const prevStep = listRosterChain(this.db, c.roomId, incoming.body.version - 1, {
          include: true, maxSteps: 1, maxBytes: ROSTER_CHAIN_MAX_BYTES,
        }).steps[0];
        if (prevStep && 'roster' in prevStep) {
          const historical = await verifyRoster(incoming, { roomId: c.roomId, previous: prevStep.roster as SignedRoster, legacy: true });
          if (historical.ok) fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
        }
      }
      const verdict = await verifyRoster(c.payload.roster, { roomId: c.roomId, previous: existing, legacy: true });
      if (!verdict.ok) fail(400, `Invalid roster: ${verdict.reason}`);
      prevalidatedRoster = { roster: c.payload.roster as SignedRoster, expectedPrevVersion: existing.body.version };
    }
    let prevalidatedDelegation: { entry: RosterEntry; rosterVersion: number } | undefined;
    if (c.action === 'roster-delegate') {
      // A device's certificate for a device the roster does not list yet (src/browser/roster-trust.ts). The service checks
      // it as members will, so it carries only certificates that verify against the roster it holds; members check again.
      if (!this.relayEnabled) fail(404, 'The relay is not enabled on this server.');
      const room = this.load(c.roomId);
      if (!room.devices.some(d => d.id === id)) fail(403, 'Room admission is required.');
      const entry = c.payload.entry as RosterEntry | undefined;
      let size = Infinity;
      try { size = canonicalJson(entry).length; } catch { /* refused below */ }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || size > 8_192) fail(400, 'Invalid certificate.');
      const isAdkSelfCert = entry.cert?.adk === true && entry.id === id;
      if (!isAdkSelfCert && entry.cert?.by !== id) fail(403, 'A device certifies only in its own name.');
      const roster = getRoomRoster<SignedRoster>(this.db, c.roomId);
      if (!roster) fail(409, 'This room has no roster yet.');
      const target = room.devices.find(d => d.id === entry.id);
      if (!target || target.publicKey !== entry.sign) fail(409, 'That device is not in the room.');
      const member = room.members.find(m => m.id === target.memberId);
      const role = member?.role === 'agent' ? 'agent' : 'human';
      if (entry.memberId !== target.memberId || entry.role !== role || (role === 'agent' && entry.operatorId !== member?.operatorId)) fail(400, 'This certificate does not match the device.');
      const verdict = await verifyDelegatedRosterEntry(entry, roster, c.roomId, { requireBase: true });
      if (!verdict.ok) fail(400, `Invalid certificate: ${verdict.reason}`);
      prevalidatedDelegation = { entry, rosterVersion: roster.body.version };
    }
    // After verification, all mutating read/modify/write work is synchronous in one IMMEDIATE transaction so an operator
    // command writing the same file in between can't invalidate what this one read.
    try {
      const result = this.run(c, id, input, address, prevalidatedEnc, prevalidatedRoster, prevalidatedDelegation, declared, prevalidatedAdk, prevalidatedOrgCert);
      for (const [room, at] of this.pending) { this.active.set(room, at); this.liveRooms.add(room); }
      for (const room of this.pendingForget) this.forget(room);
      for (const { roomId, deviceIds } of this.pendingDropDevices) this.dropDevices(roomId, deviceIds);
      if (this.pendingReceiptPrune !== undefined) this.lastReceiptPrune = this.pendingReceiptPrune;
      if (this.pendingAuditEntries.length) this.emitAuditEntries(this.pendingAuditEntries);
      // A signal is news for its recipient only, and a knock on the waiting room (`request`, `cancel`) for the host's
      // devices only: only they see requests, and anyone holding the link may knock. Anything else may be news for everyone.
      if (c.action === 'signal') this.changed(c.roomId, typeof c.payload.to === 'string' ? c.payload.to : undefined);
      else if (c.action === 'request' || c.action === 'cancel') for (const host of this.hostDevices(c.roomId)) this.changed(c.roomId, host);
      else this.changed(c.roomId);
      return result;
    } finally {
      if (this.pendingOutdated.length) this.dropOutdated(this.pendingOutdated.splice(0));
      this.pending.clear();
      this.pendingForget.clear();
      this.pendingDropDevices = [];
      this.pendingAuditEntries = [];
      this.pendingReceiptPrune = undefined;
    }
  }
  private run(
    c: SignedCommand['command'],
    id: string,
    input: SignedCommand,
    address?: string,
    prevalidatedEnc?: { enc: string; encVersion: number; encSig: string; cap?: DeviceCapability },
    prevalidatedRoster?: { roster: SignedRoster; expectedPrevVersion: number },
    prevalidatedDelegation?: { entry: RosterEntry; rosterVersion: number },
    declared?: number,
    prevalidatedAdk?: MemberAdk,
    prevalidatedOrgCert?: OrgCertAttestation,
  ): RoomStatus | ({ roomId: string; token?: string } & CommandAnswer) {
    return this.db.transaction(() => {
      const serialized = fingerprint(c);
      let cachedCmdHash: string | undefined;
      const cmdHash = () => (cachedCmdHash ??= computeCommandHashSync(input));
      /** What an action adds to its answer (and to its receipt, so a retry gets the same). */
      const answer: CommandAnswer = {};
      const previous = this.db.query('SELECT body,result FROM receipts WHERE device=? AND id=?').get(id, c.id) as { body: string; result: string } | null;
      if (previous) {
        if (previous.body !== serialized) fail(409, 'That request ID was already used.');
        return JSON.parse(previous.result);
      }
      if (c.action === 'create') {
        const maxRooms = this.options.maxRooms ?? 256;
        let count = (this.db.query('SELECT COUNT(*) AS n FROM rooms').get() as { n: number }).n;
        if (count >= maxRooms) {
          if (this.retireIdleRooms() > 0) count = (this.db.query('SELECT COUNT(*) AS n FROM rooms').get() as { n: number }).n;
          if (count >= maxRooms) fail(429, 'The room service is full right now. Try again later.');
        }
        // Bound hosted rooms per admitted person across all their linked devices (and retired host keys), falling
        // back to the caller's device when unlinked or when invites are off, so companion churn cannot pass eight.
        const maxHosted = this.options.maxHostedRooms ?? 8;
        const limitLabel = maxHosted === 8 ? 'eight' : String(maxHosted);
        const person = betaPerson(this.db, id);
        const orgOwnerPerson = prevalidatedOrgCert ? `org:${prevalidatedOrgCert.orgPubkey}:${prevalidatedOrgCert.nodePubkey}` : undefined;
        const effectivePerson = person ?? orgOwnerPerson;
        if (this.hostedCount(id, effectivePerson) >= maxHosted) fail(429, effectivePerson ? `You already host ${limitLabel} rooms.` : `This device already hosts ${limitLabel} rooms.`);
        const existing = this.db.query('SELECT id FROM rooms WHERE id=? UNION SELECT id FROM closed_rooms WHERE id=?').get(c.roomId, c.roomId);
        if (existing) fail(409, 'This room already exists.');
        const memberId = crypto.randomUUID();
        const createdAt = this.now();
        const hostFailover = parseHostFailover(c.payload, declared);
        const roomAdmins = parseRoomAdmins(c.payload, declared);
        const room: Room = { id: c.roomId, title: label(c.payload.title), ownerId: memberId,
          members: [{ id: memberId, name: memberName(c.payload.name), joinedAt: createdAt }],
          devices: [{ id, publicKey: input.publicKey, label: label(c.payload.label), memberId, admittedAt: createdAt, ...prevalidatedEnc, ...(hostFailover ? { hostFailover } : {}), ...(roomAdmins ? { roomAdmins } : {}) }], requests: [],
          settings: { guestAgentApproval: DEFAULT_ROOM_SETTINGS.guestAgentApproval, floor: NEW_ROOM_FLOOR } };
        // The account its creator's person is signed in with owns the room (the creator person is the device's own until
        // an invite admits it, under itself). Checked before an invite is used, so a refusal never spends one.
        const refusal = this.billing?.createRoom(this.db, { id: room.id, memberId, device: id }, person ?? id, createdAt);
        if (refusal) fail(refusal.status, refusal.message, refusal.code);
        // Last, so nothing above can fail after a use was taken; the transaction rolls it back if anything below does.
        let ownerPerson = person;
        if (this.inviteRequired && !ownerPerson) {
          if (prevalidatedOrgCert) {
            // Self-hosted org-cert room creation bypasses the beta invite-code gate without recording a permanent
            // beta_admissions row so revoking or expiring the org certificate takes effect immediately.
            ownerPerson = orgOwnerPerson;
          } else {
            const problem = consumeInvite(this.db, c.payload.invite, this.now());
            if (problem) fail(problem === 'invite-required' || problem === 'invite-invalid' ? 403 : 410, inviteMessages[problem], problem);
            this.admitCreator(id);
            ownerPerson = betaPerson(this.db, id);
            if (this.hostedCount(id, ownerPerson) >= maxHosted) fail(429, `You already host ${limitLabel} rooms.`);
          }
        } else if (!ownerPerson && orgOwnerPerson) {
          ownerPerson = orgOwnerPerson;
        }
        if (ownerPerson) room.ownerPerson = ownerPerson;
        saveRoom(this.db, room, true);
        this.touch(room.id);
        const effective = settingsOf(room);
        this.recordAudit(
          room.id,
          'room.create',
          memberId,
          id,
          {
            floor: effective.floor,
            guestAgentApproval: effective.guestAgentApproval,
            historyForNewcomers: effective.historyForNewcomers,
            ...(prevalidatedOrgCert ? { orgCertAdmission: true } : {}),
          },
          cmdHash(),
          {},
          createdAt,
        );
      } else {
        const room = this.load(c.roomId);
        const actor = room.devices.find(d => d.id === id);
        const isHost = actor?.memberId === room.ownerId;
        const isAdmin = isHost || Boolean(actor && room.admins?.includes(actor.memberId));
        const isListedAdmin = (memberId: string) => Boolean(room.admins?.includes(memberId));
        if (actor) this.touch(room.id);
        let devicesChanged = false;
        const activeInvites = () => (room.invites || []).filter(i => i.expiresAt > this.now());
        // A "Replace agent" link reserves no name: the place it hands on keeps its member's name.
        const namingInvites = () => activeInvites().filter(i => !i.replaceMemberId);
        /**
         * "Replace agent": `device` takes the place of the agent `seat`, in one step. The member stays (id, name, picture,
         * joinedAt, so its tasks, mentions, claims and history stay its own); the devices it had leave the room now, as a
         * device that left from itself does (not revoked: their earlier signed records still verify, and nothing they sign
         * after this verifies, see signerOf), and their sockets and signals go after the commit. Nothing moves to the
         * new device but the place: no key, no wake registration, and the old agent app's runtime settings are cleared
         * for the new one to report its own.
         */
        const handOff = (seat: BrowserMember, device: BrowserDevice, by: string) => {
          const at = this.now();
          const from = room.devices.filter(d => d.memberId === seat.id);
          room.devices = [...room.devices.filter(d => d.memberId !== seat.id), { ...device, memberId: seat.id, admittedAt: at }];
          // Every other replacement of this agent was issued for the devices that just left: its approvals still waiting and
          // its unused links go in this same step, so none of them can move the place again later.
          room.requests = room.requests.filter(r => r.device.id !== device.id && !from.some(d => d.id === r.device.id) && !(r.replaceMemberId === seat.id && r.state === 'pending'));
          if (room.invites) room.invites = room.invites.filter(i => i.replaceMemberId !== seat.id);
          for (const d of from) upsertRetiredDevice(this.db, room.id, { id: d.id, publicKey: d.publicKey, memberId: seat.id, role: 'agent', retiredAt: at });
          deleteRetiredDevice(this.db, room.id, device.id);
          this.pendingDropDevices.push({ roomId: room.id, deviceIds: new Set(from.map(d => d.id)) });
          for (const field of AGENT_RUNTIME_FIELDS) delete seat[field];
          delete seat.bridge;
          const handoff: AgentHandoff = { id: crypto.randomUUID(), at, memberId: seat.id, by, from: from.map(d => d.id), to: device.id };
          room.handoffs = [...(room.handoffs || []).filter(h => room.members.some(m => m.id === h.memberId)), handoff].slice(-MAX_HANDOFFS);
          devicesChanged = true;
          return { memberId: seat.id, admittedAt: at, replaced: from.length };
        };
        /** The agent a "Replace agent" link or request names, while it is still here and still operated by `operatorId`. */
        const seatFor = (memberId: string, operatorId: string) => {
          const seat = room.members.find(m => m.id === memberId && m.role === 'agent');
          return seat && seat.operatorId === operatorId && room.devices.some(d => d.memberId === seat.id) ? seat : undefined;
        };
        /**
         * A request made by an app older than the service now accepts (none recorded: made before versions were kept) is
         * never admitted or linked: the service raised its minimum because that app's requests are no longer safe to
         * complete. Its completer is refused plainly and the request goes; its maker is told to update on its next call.
         */
        const outdated = (r: JoinRequest) => (r.protocol ?? 1) < this.minProtocolVersion;
        const refuseOutdated = (r: JoinRequest): never => {
          this.pendingOutdated.push({ roomId: room.id, requestId: r.id });
          return fail(409, 'This request is no longer waiting: it came from an app that is out of date.', 'request-not-pending');
        };
        const pending =(requestId: unknown) => room.requests.find(r => r.id === requestId && r.state === 'pending' && r.expiresAt > this.now()) || fail(409, 'This request is no longer waiting.');
        const admit = (r: JoinRequest): { memberId: string; admittedAt: number; replaced?: number } => {
          if (outdated(r)) refuseOutdated(r);
          if (r.replaceMemberId) {
            // A guest's "Replace agent" link the host approves: the swap happens now, not when the link was used.
            const seat = r.kind === 'agent' && r.operatorId && isPerson(room, r.operatorId) ? seatFor(r.replaceMemberId, r.operatorId) : undefined;
            if (!seat) fail(409, 'The agent this request replaces is no longer in the room.');
            const done = handOff(seat, r.device, r.operatorId!);
            r.state = 'admitted';
            return done;
          }
          if (room.devices.length >= MAX_ROOM_DEVICES) fail(429, 'This room has reached its device limit.');
          if (r.kind === 'companion' && !r.linkedMemberId) fail(409, 'Confirm this device from its existing identity first.');
          if (r.linkedMemberId) {
            // A device only ever joins a member who is still here, and each member holds at most DEVICES_PER_MEMBER.
            if (!room.devices.some(d => d.memberId === r.linkedMemberId)) fail(409, 'The person this device belongs to is no longer in the room.');
            if (room.devices.filter(d => d.memberId === r.linkedMemberId).length >= DEVICES_PER_MEMBER) fail(429, `Each person can have up to ${DEVICES_PER_MEMBER} devices in this room. Remove one first.`);
          }
          if (r.kind === 'agent' && (!r.operatorId || !isPerson(room, r.operatorId))) fail(409, 'This agent’s operator is no longer in the room.');
          if (!r.linkedMemberId) nameAvailable(room, r.name, namingInvites());
          // The owner's plan: people per room and per account, and devices per person. Agents never count.
          const refusal = this.billing?.admission(this.db, room, r, this.now());
          if (refusal) fail(refusal.status, refusal.message, refusal.code);
          const memberId = r.linkedMemberId || crypto.randomUUID();
          const admittedAt = this.now();
          if (!r.linkedMemberId) room.members.push(r.kind === 'agent' ? { id: memberId, name: r.name, role: 'agent', operatorId: r.operatorId, joinedAt: admittedAt } : { id: memberId, name: r.name, role: 'human', joinedAt: admittedAt });
          // A new person is the device they joined with, for counting the people across an account's rooms.
          if (!r.linkedMemberId && r.kind !== 'agent') this.billing?.memberJoined(this.db, room.id, memberId, r.device.id);
          // Preserve a voluntarily departed person device's prior memberId (never a revoked one) so earlier signed messages stay verifiable after rejoining.
          const retired = r.kind === 'person' && !r.linkedMemberId ? getRetiredDevice(this.db, room.id, r.device.id) : undefined;
          const priorMembers = retired && !retired.revoked && retired.memberId !== memberId
            ? [...(r.device.priorMembers ?? []).filter(p => p.memberId !== retired.memberId), { memberId: retired.memberId, ...(retired.retiredAt !== undefined ? { retiredAt: retired.retiredAt } : {}) }].slice(-8)
            : undefined;
          room.devices.push({ ...r.device, memberId, admittedAt, ...(priorMembers?.length ? { priorMembers } : {}) });
          // COL-4: Clear any stale retired_devices record for a re-admitted device so active & former records never conflict.
          deleteRetiredDevice(this.db, room.id, r.device.id);
          devicesChanged = true;
          if (r.kind === 'companion' && r.linkedMemberId && isPerson(room, memberId)) {
            const person = room.devices.filter(d => d.memberId === memberId && d.id !== r.device.id).map(d => betaPerson(this.db, d.id)).find(Boolean);
            if (person) this.admitCreator(r.device.id, person);
          }
          r.state = 'admitted'; delete r.lookup; delete r.codeProof; delete r.pairing;
          return { memberId, admittedAt };
        };
        switch (c.action) {
          case 'request': {
            if (actor) break;
            const now = this.now();
            if (room.blocked?.length) {
              room.blocked = room.blocked.filter(b => b.until === null || b.until > now);
              const blocked = room.blocked.find(b => b.deviceId === id);
              if (blocked) {
                if (blocked.until === null) fail(403, 'This device was blocked from joining this room.');
                fail(429, 'Your join request was declined. Wait a few minutes before asking again.');
              }
              if (!room.blocked.length) delete room.blocked;
            }
            // A companion asks either for a code its person enters elsewhere, or (`pairing`, see src/browser/pairing.ts) to
            // be linked by the browser holding the secret its proof was made with: never both, so neither check can stand in
            // for the other. The proof is bound to this device's key, this room and the browser device that may link it.
            const pairing = c.payload.pairing;
            if (pairing !== undefined && (c.payload.kind !== 'companion' || typeof pairing !== 'string' || !PAIRING_PROOF.test(pairing))) fail(400, 'Only a companion request carries a pairing, as 64 lowercase hex characters.');
            // A phone (src/browser/phone-pairing.ts) says so (`phone: true`), and proves its key with the join proof under
            // the bind key, which only the trusted device can check: it is kept with the request and returned with the
            // link. Its pairing proof is made under the link secret the trusted device links with, never under the code's
            // secret. A pairing request without the mark is the desktop app's (pairing.ts), which labels itself so; any
            // other is a phone from before the bind key, and is refused, so it reloads.
            const phone = c.payload.phone;
            if (phone !== undefined && (phone !== true || pairing === undefined || typeof c.payload.proof !== 'string' || !JOIN_PROOF.test(c.payload.proof))) {
              fail(400, 'Only a phone asking under a pairing marks itself so, and proves its key.');
            }
            if (pairing !== undefined && phone === undefined && c.payload.label !== APP_DEVICE_LABEL) fail(426, 'This Meshrooms client is out of date. Reload to upgrade.', UPGRADE_REQUIRED);
            // A companion asking for a code its person types elsewhere makes the code itself and sends what it derives
            // (src/browser/device-code.ts): the lookup it is linked by, and the proof of its key. A client from before
            // that asks for the service to make a code, which binds no key: refused, so it reloads or updates.
            // It also sends the salt and time it derived them with, and its proof in a field of its own (`codeProof`): a
            // room link's proof (`proof`) may go beside it.
            const { lookup, codeProof, codeSalt, codeAt } = c.payload;
            const codeFields = [lookup, codeProof, codeSalt, codeAt].filter(v => v !== undefined).length;
            if (codeFields && (c.payload.kind !== 'companion' || pairing !== undefined || codeFields !== 4
              || typeof lookup !== 'string' || !DEVICE_CODE_LOOKUP.test(lookup) || typeof codeProof !== 'string' || !DEVICE_CODE_PROOF.test(codeProof)
              || typeof codeSalt !== 'string' || !DEVICE_CODE_SALT.test(codeSalt) || typeof codeAt !== 'number' || !Number.isSafeInteger(codeAt) || codeAt <= 0)) {
              fail(400, 'Only a companion request asking for a device code carries a lookup, a code proof, a salt and a time.');
            }
            if (c.payload.kind === 'companion' && pairing === undefined && !codeFields) fail(426, 'Adding a device by code needs the current Meshrooms. Reload the page or update the app.');
            // One this device made from an app out of date is not kept: it asks anew, under the version it declares now.
            const current = room.requests.find(r => r.device.id === id && r.state === 'pending' && r.expiresAt > now && !outdated(r));
            // A request still waiting is kept, unless this device now pairs with a browser (another one, or for the first
            // time): then it asks anew under the new proof. One a person already linked waits for the host as it is.
            // A companion that asks again with another device code (it made a new one) asks anew too, unless linked.
            const sameAsk = lookup === undefined ? pairing === undefined || current?.pairing === pairing : current?.lookup === lookup;
            if (current && (sameAsk || current.linkedMemberId)) {
              // The same device asking again may now prove its key (a newer app): the proof is kept with the request.
              if (!current.device.joinProof) Object.assign(current.device, joinProofOf(c.payload));
              if (!current.orgCert && prevalidatedOrgCert) current.orgCert = prevalidatedOrgCert;
              break;
            }
            room.requests = room.requests.filter(r => r.device.id !== id && r.state === 'pending' && r.expiresAt > now);
            if (!['person', 'companion'].includes(String(c.payload.kind))) fail(400, 'Choose how to join.');
            const kind = c.payload.kind as JoinRequest['kind'];
            const name = memberName(c.payload.name);
            if (kind === 'person') nameAvailable(room, name, namingInvites());
            // Each kind waits in its own share of the waiting room, so a flood of one (throwaway keys asking as companions,
            // say) never keeps a person, or an agent, from asking. They expire after ten minutes; the host can decline them.
            if (room.requests.filter(r => r.kind === kind).length >= WAITING_PER_KIND) fail(429, 'The waiting room is full. Please try again later, or ask the host to clear it.');
            // And one address fills at most WAITING_PER_ADDRESS places, however many keys it makes.
            for (const key of this.requestAddresses.keys()) if (key.startsWith(`${room.id}:`) && !room.requests.some(r => `${room.id}:${r.id}` === key)) this.requestAddresses.delete(key);
            if (address !== undefined) {
              if (room.requests.filter(r => this.requestAddresses.get(`${room.id}:${r.id}`) === address).length >= WAITING_PER_ADDRESS) fail(429, 'Too many requests from your network are waiting in this room. Try again later.');
              this.requestAddresses.set(`${room.id}:${c.id}`, address);
              this.liveRooms.add(room.id);
            }
            // Unadmitted `request` (and `cancel`) commands deliberately do NOT write durable rows to `room_audit_log`:
            // otherwise an outsider or removed member holding the room link could flood knocks to evict real room history
            // and inflate backups. Host/member decisions (`member.admit`, `member.decline`, `member.block`, `device.link`)
            // record the requester's targetDeviceId once acted upon.
            const hostFailover = parseHostFailover(c.payload, declared);
            const roomAdmins = parseRoomAdmins(c.payload, declared);
            room.requests.push({ id: c.id, name, kind, state: 'pending', expiresAt: now + 600_000,
              device: { id, publicKey: input.publicKey, label: label(c.payload.label), memberId: '', admittedAt: 0, ...prevalidatedEnc, ...(hostFailover ? { hostFailover } : {}), ...(roomAdmins ? { roomAdmins } : {}), ...joinProofOf(c.payload) },
              ...(kind === 'companion' ? typeof pairing === 'string' ? { pairing, ...(phone === true ? { phone: true as const } : {}) }
                : { lookup: lookup as string, codeProof: codeProof as string, codeSalt: codeSalt as string, codeAt: codeAt as number } : {}),
              ...(prevalidatedOrgCert ? { orgCert: prevalidatedOrgCert } : {}),
              ...(declared !== undefined ? { protocol: declared } : {}) });
            break;
          }
          case 'link': {
            if (!actor) fail(403, 'Join this room from your existing device first.');
            // Agents are participants of their own; they cannot add devices to anyone's identity.
            if (!isPerson(room, actor.memberId)) fail(403, 'Only people can confirm devices.');
            // Wrong codes are counted per device and room outside the transaction (which rolls back with the failure).
            const failures = `${room.id}:${id}`, failed = this.linkFailures.get(failures);
            if (failed && this.now() - failed.since > LINK_FAILURE_WINDOW) this.linkFailures.delete(failures);
            if ((this.linkFailures.get(failures)?.count ?? 0) >= LINK_FAILURES) fail(429, 'Too many wrong device codes. Wait a few minutes, then try again.');
            const miss = (message: string, code?: string): never => {
              const current = this.linkFailures.get(failures);
              this.linkFailures.set(failures, { count: (current?.count ?? 0) + 1, since: current?.since ?? this.now() });
              return fail(404, message, code);
            };
            const { code, lookup, lookups, codeRequests, attest, pairing, preview, revoke, phone, desktop } = c.payload;
            // A device code itself is never sent any more: a client that sends one is from before codes were bound to
            // the new device's key (src/browser/device-code.ts), and reloads or updates. So is a single lookup.
            if (code !== undefined || lookup !== undefined) fail(426, 'Adding a device by code needs the current Meshrooms. Reload the page or update the app.');
            if ([lookups, codeRequests, attest, pairing].filter(v => v !== undefined).length > 1) fail(400, 'Link with a device code or a pairing secret, not both.');
            if (codeRequests !== undefined) {
              // The salts and times of the room's waiting code requests, so a device the person types a code into can derive
              // their lookups (device-code.ts). Not linked by anyone yet; the newest MAX_CODE_REQUESTS, which is all a
              // device derives for (it refuses a longer list rather than pick).
              if (codeRequests !== true) fail(400, 'Ask for the waiting device codes with codeRequests: true.');
              answer.codeRequests = room.requests
                .filter(r => r.kind === 'companion' && r.lookup && r.codeSalt && typeof r.codeAt === 'number' && !r.linkedMemberId && r.state === 'pending' && r.expiresAt > this.now() && !outdated(r))
                .sort((a, b) => b.expiresAt - a.expiresAt).slice(0, MAX_CODE_REQUESTS)
                .map(r => ({ deviceId: r.device.id, publicKey: r.device.publicKey, salt: r.codeSalt!, at: r.codeAt! }));
              break;
            }
            if (attest !== undefined) {
              // A person's signed statement that the companion they linked by its code, which waits for the host, is theirs
              // (src/browser/companion-attest.ts). Kept with the request for the host's devices, which check it against
              // their roster: the service only keeps it with the person's own linked request, signed by this device.
              const a = attest as { device?: unknown; at?: unknown; sig?: unknown } | null;
              if (!a || typeof a !== 'object' || typeof a.device !== 'string' || typeof a.at !== 'number' || !Number.isSafeInteger(a.at) || a.at <= 0
                || typeof a.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(a.sig)) fail(400, 'Attest a device by its id, a time and a signature.');
              const target = room.requests.find(r => r.kind === 'companion' && r.device.id === a!.device && r.linkedMemberId === actor.memberId && r.state === 'pending' && r.expiresAt > this.now());
              if (!target) fail(404, 'That device is not waiting as one of yours.', 'request-not-pending');
              if (outdated(target!)) refuseOutdated(target!);
              target!.attestation = { by: id, at: a!.at as number, sig: a!.sig as string };
              break;
            }
            // `preview` shows the request that answers the secret without linking it; `revoke` drops the unused ones. Both
            // need the secret (a device code is shown to the person on the device that asks, nothing to preview there).
            if ((preview !== undefined && preview !== true) || (revoke !== undefined && revoke !== true) || (preview && revoke) || ((preview || revoke) && pairing === undefined)) fail(400, 'Preview or revoke a pairing secret, one at a time.');
            // A phone is linked by the link secret (`phone: true`, src/browser/phone-pairing.ts), and only phones' requests
            // answer it; a pairing without the mark links only the desktop app's. A preview names which side it previews
            // (`phone: true` or `desktop: true`): a device that previews without either mark is an old phone client from
            // before the bind key and would link a key it cannot check, so it is refused and reloads (or the app updates).
            if (phone !== undefined && (phone !== true || pairing === undefined)) fail(400, 'Only a pairing link is marked as a phone link.');
            if (desktop !== undefined && (desktop !== true || pairing === undefined || phone === true)) fail(400, 'Only a desktop pairing link is marked as a desktop link.');
            if (preview && phone === undefined && desktop === undefined) fail(426, 'This Meshrooms client is out of date. Reload to upgrade.', UPGRADE_REQUIRED);
            let r: JoinRequest | undefined;
            if (pairing !== undefined) {
              // The browser that made the secret links the app's request by it. Each waiting pairing's proof is made again
              // here from the secret, with that request's own device key and this room, and compared in constant time.
              const secret = typeof pairing === 'string' && PAIRING_SECRET.test(pairing) ? Buffer.from(pairing, 'base64url') : undefined;
              if (!secret || secret.length !== 32 || secret.toString('base64url') !== pairing) fail(400, 'This pairing secret is not valid.');
              const waiting = room.requests.filter(r => r.kind === 'companion' && r.pairing && !!r.phone === (phone === true) && r.state === 'pending' && r.expiresAt > this.now());
              const matches = waiting.filter(r => {
                // The linking device's own id: only the browser device the pairing link named can link it.
                const proof = Buffer.from(createHmac('sha256', secret!).update(pairingMessage(room.id, r.device.publicKey, id)).digest('hex'));
                const claimed = Buffer.from(r.pairing!);
                return proof.length === claimed.length && timingSafeEqual(proof, claimed);
              });
              // Every link that matches nothing counts against this device's own budget in this room, whatever other devices
              // asked: their requests can neither spend it nor spare it. The browser links once the app says it has asked.
              if (revoke) {
                // Closing a pairing early: whoever holds N may withdraw the requests that answer it, in this room. Nothing to
                // find is not a failure (N is 256 bits; a revoke guesses nothing), so a retry or a second tab is harmless.
                if (matches.length) { const gone = new Set(matches.map(m => m.id)); room.requests = room.requests.filter(r => !gone.has(r.id)); }
                answer.revoked = matches.length;
                break;
              }
              if (!matches.length) miss('The desktop app has not asked to join this room yet, or the pairing expired.', PAIRING_NOT_FOUND);
              // A request filed under an older protocol is never linked, and never counts: one the service filed, or an old
              // client's, does not stand in the way of the current one. It goes after this command (dropOutdated).
              const current = matches.filter(m => !outdated(m));
              for (const m of matches) if (outdated(m)) this.pendingOutdated.push({ roomId: room.id, requestId: m.id });
              if (!current.length) refuseOutdated(matches[0]!);
              // Two requests can't hold proofs from one secret unless something is wrong: link neither.
              if (current.length > 1) fail(409, 'More than one device answers this pairing, so none was linked. Pair again.');
              r = current[0];
              if (preview) {
                answer.preview = { requestId: r.id, label: r.device.label, publicKey: r.device.publicKey, deviceId: r.device.id, expiresAt: r.expiresAt };
                break;
              }
            } else {
              // The lookups derived from the typed code, one per waiting code request the device was listed. A lookup links
              // once: it goes with the link below, so the same lookup again (a replay, or a second tab) finds nothing and
              // counts as a miss.
              if (!Array.isArray(lookups) || !lookups.length || lookups.length > MAX_CODE_REQUESTS || !lookups.every(l => typeof l === 'string' && DEVICE_CODE_LOOKUP.test(l))) {
                fail(400, 'Link a device code by its lookups.');
              }
              const wanted = (lookups as string[]).map(l => Buffer.from(l));
              const found = room.requests.filter(r => r.kind === 'companion' && r.lookup && r.state === 'pending' && r.expiresAt > this.now()
                && wanted.some(w => r.lookup!.length === w.length && timingSafeEqual(Buffer.from(r.lookup!), w)));
              if (!found.length) miss('Device code not found or expired.');
              // As for a pairing: a request filed under an older protocol is never linked, and never counts.
              const current = found.filter(m => !outdated(m));
              for (const m of found) if (outdated(m)) this.pendingOutdated.push({ roomId: room.id, requestId: m.id });
              if (!current.length) refuseOutdated(found[0]!);
              if (current.length > 1) fail(409, 'More than one device answers this code, so none was linked. Ask again on the new device.');
              r = current[0];
            }
            r = r!;
            if (r.linkedMemberId && r.linkedMemberId !== actor.memberId) fail(409, 'That device is already linked.');
            const alreadyLinkedToSelf = r.linkedMemberId === actor.memberId;
            r.linkedMemberId = actor.memberId;
            // A pairing secret, or a device code's lookup, links once: the request now belongs to this person, whatever the
            // host decides.
            const codeProofOf = r.codeProof;
            delete r.pairing; delete r.lookup; delete r.codeProof;
            // The host admitted the person; adding their own devices is their call. The code is the secret and the
            // request is linked to the linker's own member, so a link can only ever add a device to the linker. The host
            // keeps the say over a device it removed (its key stays in `retired_devices`), and over every device with hostApprovesDevices.
            const removedBefore = !!getRetiredDevice(this.db, room.id, r.device.id);
            if (isAdmin || (!settingsOf(room).hostApprovesDevices && !removedBefore && isPerson(room, actor.memberId) && r.kind === 'companion' && r.linkedMemberId === actor.memberId)) admit(r);
            // Whether the device is in now, or waits for the host: the browser that paired says which.
            answer.admitted = r.state === 'admitted';
            // Which device, so the device that linked it can certify it (src/browser/roster-trust.ts), with the proof its
            // request carried, which binds its key for the browser that paired it (src/browser/pairing.ts pairBindKey) or
            // under the typed device code (src/browser/device-code.ts). Admitted or waiting for the host: the device that
            // linked it checks the proof either way, and says so when it fails.
            // The request's id, which a person's statement for a device left waiting names (src/browser/companion-attest.ts).
            answer.linked = { id: r.device.id, publicKey: r.device.publicKey, requestId: r.id, ...(r.device.joinProof ? { joinProof: r.device.joinProof } : {}),
              ...(codeProofOf ? { codeProof: codeProofOf } : {}) };
            // Skip no-op re-links of an already-linked waiting companion request so repeated calls cannot rotate audit history.
            if (r.state === 'admitted' || !alreadyLinkedToSelf) {
              this.recordAudit(
                room.id,
                'device.link',
                actor.memberId,
                id,
                { method: pairing !== undefined ? 'pairing' : 'code', admitted: r.state === 'admitted' },
                cmdHash(),
                { targetMemberId: actor.memberId, targetDeviceId: r.device.id },
              );
            }
            break;
          }
          case 'agent-invite': {
            if (!actor || !isPerson(room, actor.memberId)) fail(403, 'Only people in this room can connect agents.');
            const invites = activeInvites();
            const { replaceMemberId, cancel } = c.payload;
            if (cancel !== undefined && (cancel !== true || replaceMemberId === undefined)) fail(400, 'Cancel a replacement link by the agent it replaces.');
            if (replaceMemberId !== undefined) {
              // "Replace agent": a link that hands this agent's place to another agent app. Only the person who operates the
              // agent makes one (the host of an agent someone else operates is refused: it would bring another agent app
              // under that person's name), one per agent at a time; a new one, or `cancel`, ends the last.
              if (!uuid(replaceMemberId)) fail(400, 'Choose the agent to replace.');
              const target = room.members.find(m => m.id === replaceMemberId && m.role === 'agent');
              if (!target || !room.devices.some(d => d.memberId === target.id)) fail(404, 'That agent is not in this room.');
              if (target.operatorId !== actor.memberId) fail(403, 'Only the person who connected this agent can replace it.');
              const rest = invites.filter(i => i.replaceMemberId !== target.id);
              const openBefore = rest.length !== invites.length;
              if (cancel) {
                // Cancelling also withdraws a link already used and still waiting for the host: a leaked link stops here.
                const waiting = room.requests.filter(r => r.replaceMemberId === target.id && r.state === 'pending');
                room.invites = rest;
                if (waiting.length) room.requests = room.requests.filter(r => !waiting.includes(r));
                saveRoom(this.db, room, false);
                return { roomId: room.id, cancelled: openBefore || waiting.length > 0 };
              }
              if (rest.filter(i => i.operatorId === actor.memberId).length >= INVITES_PER_PERSON) fail(429, 'You already have four unused agent links. Use one or wait for them to expire.');
              const token = randomBytes(32).toString('base64url');
              const mintedAt = this.now();
              const expiresAt = mintedAt + INVITE_TTL;
              room.invites = [...rest, { tokenHash: tokenHash(token), operatorId: actor.memberId, name: target.name, expiresAt, replaceMemberId: target.id }];
              saveRoom(this.db, room, false);
              if (!openBefore) this.recordAudit(room.id, 'invite.agent_mint', actor.memberId, id, { expiresAt, replace: true }, cmdHash(), { targetMemberId: target.id }, mintedAt);
              return { roomId: room.id, token };
            }
            const name = memberName(c.payload.name, 64);
            // Replacing the operator's own unused invite for the same name lets them regenerate a lost link or switch
            // agent apps without keeping the name (or an invite slot) locked for 15 minutes; the old token is invalidated.
            const folded = foldDisplayName(name);
            const regenerates = (i: StoredInvite) => !i.replaceMemberId && i.operatorId === actor.memberId && foldDisplayName(i.name) === folded;
            const replacedExisting = invites.some(regenerates);
            const remaining = invites.filter(i => !regenerates(i));
            nameAvailable(room, name, remaining.filter(i => !i.replaceMemberId));
            if (remaining.filter(i => i.operatorId === actor.memberId).length >= INVITES_PER_PERSON) fail(429, 'You already have four unused agent links. Use one or wait for them to expire.');
            if (room.members.filter(m => m.role === 'agent' && m.operatorId === actor.memberId).length >= this.agentsPerOperator) fail(429, `You already have ${this.agentsPerOperator} agents in this room.`);
            const token = randomBytes(32).toString('base64url');
            const mintedAt = this.now();
            const expiresAt = mintedAt + INVITE_TTL;
            room.invites = [...remaining, { tokenHash: tokenHash(token), operatorId: actor.memberId, name, expiresAt }];
            saveRoom(this.db, room, false);
            // Skip duplicate audit rows when regenerating an already-open unused link for the same agent name so one
            // member cannot fill the room's rolling audit cap with hidden mint rows.
            if (!replacedExisting) {
              this.recordAudit(
                room.id,
                'invite.agent_mint',
                actor.memberId,
                id,
                { expiresAt },
                cmdHash(),
                {},
                mintedAt,
              );
            }
            // Deliberately no receipt: the token is returned once and never retained. A retry creates a new link.
            return { roomId: room.id, token };
          }
          case 'agent-redeem': {
            if (actor) fail(409, 'This device is already in the room.');
            if (room.blocked?.some(b => b.deviceId === id && b.until === null)) fail(403, 'This device was blocked from joining this room.');
            const token = c.payload.token;
            const invites = activeInvites();
            const invite = typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) ? invites.find(i => i.tokenHash === tokenHash(token)) : undefined;
            if (!invite || !isPerson(room, invite.operatorId)) fail(410, 'This agent link was already used or has expired. Ask for a new one.');
            const remainingInvites = invites.filter(i => i !== invite);
            // A device the room revoked comes back only by the host's decision, whoever's link it holds: admitting it here
            // would drop its revoked record, and members would take what it signs again.
            const revokedBefore = !!getRetiredDevice(this.db, room.id, id)?.revoked;
            const operatorIsPrivileged = invite.operatorId === room.ownerId || isListedAdmin(invite.operatorId);
            if (invite.replaceMemberId) {
              // A "Replace agent" link: no name to check and no new agent to count, the place is the agent's already.
              const seat = seatFor(invite.replaceMemberId, invite.operatorId);
              if (!seat) fail(410, 'The agent this link replaces is no longer in the room. Ask for a new link.');
              room.invites = remainingInvites;
              room.requests = room.requests.filter(r => r.device.id !== id);
              const hostFailover = parseHostFailover(c.payload, declared);
              const roomAdmins = parseRoomAdmins(c.payload, declared);
              const device = { id, publicKey: input.publicKey, label: label(c.payload.label), memberId: '', admittedAt: 0, ...prevalidatedEnc, ...(hostFailover ? { hostFailover } : {}), ...(roomAdmins ? { roomAdmins } : {}), ...joinProofOf(c.payload) };
              const redeemedAt = this.now();
              if (revokedBefore || (settingsOf(room).guestAgentApproval && !operatorIsPrivileged)) {
                // As for any guest's agent, the host/admin decides whether this agent app comes in; the agent keeps its place
                // (and its device) until then.
                if (room.requests.filter(r => r.kind === 'agent' && r.state === 'pending' && r.expiresAt > this.now()).length >= WAITING_PER_KIND) fail(429, 'The waiting room is full. Please try again later.');
                room.requests.push({ id: c.id, name: seat.name, kind: 'agent', state: 'pending', expiresAt: redeemedAt + 600_000, device, operatorId: invite.operatorId, replaceMemberId: seat.id, ...(declared !== undefined ? { protocol: declared } : {}) });
                this.recordAudit(room.id, 'invite.agent_redeem', null, id, { operatorId: invite.operatorId, admitted: false, replace: true }, cmdHash(), { targetMemberId: seat.id, targetDeviceId: id }, redeemedAt);
                break;
              }
              const done = handOff(seat, device, invite.operatorId);
              this.recordAudit(room.id, 'invite.agent_redeem', seat.id, id, { operatorId: invite.operatorId, admitted: true, replaced: done.replaced }, cmdHash(), { targetMemberId: seat.id, targetDeviceId: id }, done.admittedAt);
              break;
            }
            nameAvailable(room, invite.name, remainingInvites.filter(i => !i.replaceMemberId));
            // Checked again here: links made before the operator's earlier agents joined must not exceed the limit.
            const operated = room.members.filter(m => m.role === 'agent' && m.operatorId === invite.operatorId).length
              + room.requests.filter(r => r.kind === 'agent' && r.state === 'pending' && r.expiresAt > this.now() && r.operatorId === invite.operatorId).length;
            if (operated >= this.agentsPerOperator) fail(429, `The person who made this link already has ${this.agentsPerOperator} agents in this room.`);
            if (room.devices.length >= MAX_ROOM_DEVICES) fail(429, 'This room has reached its device limit.');
            room.invites = remainingInvites;
            room.requests = room.requests.filter(r => r.device.id !== id);
            const hostFailover = parseHostFailover(c.payload, declared);
            const roomAdmins = parseRoomAdmins(c.payload, declared);
            const device = { id, publicKey: input.publicKey, label: label(c.payload.label), memberId: '', admittedAt: 0, ...prevalidatedEnc, ...(hostFailover ? { hostFailover } : {}), ...(roomAdmins ? { roomAdmins } : {}), ...joinProofOf(c.payload) };
            if (revokedBefore || (settingsOf(room).guestAgentApproval && !operatorIsPrivileged)) {
              // The link was used, but the host decides whether a guest's agent enters (and whether a revoked device does).
              if (room.requests.filter(r => r.kind === 'agent' && r.state === 'pending' && r.expiresAt > this.now()).length >= WAITING_PER_KIND) fail(429, 'The waiting room is full. Please try again later.');
              const redeemedAt = this.now();
              room.requests.push({ id: c.id, name: invite.name, kind: 'agent', state: 'pending', expiresAt: redeemedAt + 600_000, device, operatorId: invite.operatorId, ...(declared !== undefined ? { protocol: declared } : {}) });
              this.recordAudit(
                room.id,
                'invite.agent_redeem',
                null,
                id,
                { operatorId: invite.operatorId, admitted: false },
                cmdHash(),
                { targetDeviceId: id },
                redeemedAt,
              );
              break;
            }
            const memberId = crypto.randomUUID();
            const admittedAt = this.now();
            room.members.push({ id: memberId, name: invite.name, role: 'agent', operatorId: invite.operatorId, joinedAt: admittedAt });
            room.devices.push({ ...device, memberId, admittedAt });
            deleteRetiredDevice(this.db, room.id, id);
            devicesChanged = true;
            this.recordAudit(
              room.id,
              'invite.agent_redeem',
              memberId,
              id,
              { operatorId: invite.operatorId, admitted: true },
              cmdHash(),
              { targetMemberId: memberId, targetDeviceId: id },
              admittedAt,
            );
            break;
          }
          case 'cancel': {
            const r = pending(c.payload.requestId);
            if (r.device.id !== id) fail(403, 'You can only cancel your own request.');
            room.requests = room.requests.filter(request => request.id !== r.id);
            break;
          }
          case 'decide': {
            if (!isAdmin) fail(403, 'Only the host or a room admin can admit or decline requests.');
            const r = pending(c.payload.requestId);
            if (!isHost && r.linkedMemberId && (r.linkedMemberId === room.ownerId || (r.linkedMemberId !== actor!.memberId && isListedAdmin(r.linkedMemberId)))) {
              fail(403, 'Only the host can decide companion device requests for the host or another admin.');
            }
            const { admit: admitFlag, decision, block } = c.payload;
            if (admitFlag !== undefined && decision !== undefined) fail(400, 'Choose admit or decline.');
            if (block !== undefined && typeof block !== 'boolean') fail(400, 'Choose whether to block this device.');
            const isAdmit = admitFlag === true || (admitFlag === undefined && decision === 'admit');
            const isDecline = admitFlag === false || (admitFlag === undefined && decision === 'decline');
            if (isAdmit) {
              if (block) fail(400, 'Choose admit or decline.');
              const admitted = admit(r);
              this.recordAudit(
                room.id,
                'member.admit',
                actor!.memberId,
                id,
                {
                  kind: r.kind,
                  role: r.kind === 'agent' ? 'agent' : 'human',
                  ...(r.operatorId ? { operatorId: r.operatorId } : {}),
                  ...(admitted.replaced !== undefined ? { replaced: admitted.replaced } : {}),
                },
                cmdHash(),
                { targetMemberId: admitted.memberId, targetDeviceId: r.device.id },
                admitted.admittedAt,
              );
            } else if (isDecline) {
              r.state = 'declined'; delete r.lookup; delete r.codeProof; delete r.pairing;
              const now = this.now();
              const active = (room.blocked || []).filter(b => b.deviceId !== r.device.id && (b.until === null || b.until > now));
              active.push({ deviceId: r.device.id, until: block ? null : now + DECLINE_COOLDOWN_MS });
              if (active.length > MAX_BLOCKED_DEVICES) {
                const permanent = active.filter(b => b.until === null).slice(-MAX_BLOCKED_DEVICES);
                const temp = active.filter(b => b.until !== null).slice(-(MAX_BLOCKED_DEVICES - permanent.length));
                room.blocked = [...permanent, ...temp];
              } else {
                room.blocked = active;
              }
              this.recordAudit(
                room.id,
                block ? 'member.block' : 'member.decline',
                actor!.memberId,
                id,
                block
                  ? { kind: r.kind, reason: 'blocked' }
                  : { kind: r.kind, reason: 'declined', cooldownMs: DECLINE_COOLDOWN_MS },
                cmdHash(),
                { targetDeviceId: r.device.id },
                now,
              );
            } else {
              fail(400, 'Choose admit or decline.');
            }
            break;
          }
          case 'remove': {
            const hasDevice = c.payload.deviceId !== undefined;
            const hasMember = c.payload.memberId !== undefined;
            if (hasDevice === hasMember) fail(400, 'Choose a device or member to remove.');
            if (hasMember) {
              if (!actor) fail(403, 'You cannot remove this member.');
              const targetMemberId = c.payload.memberId;
              if (!uuid(targetMemberId)) fail(400, 'Choose a valid member to remove.');
              const member = room.members.find(m => m.id === targetMemberId);
              const targetDevices = member ? room.devices.filter(d => d.memberId === member.id) : [];
              if (!member || !targetDevices.length) fail(404, 'Member not found.');
              const isSelf = actor.memberId === member.id;
              const operates = member.role === 'agent' && member.operatorId === actor.memberId;
              const targetIsHostOrAdmin = member.id === room.ownerId || isListedAdmin(member.id);
              if (!isHost && !isSelf && !operates && !(isAdmin && !targetIsHostOrAdmin)) fail(403, 'You cannot remove this member.');
              if (member.id === room.ownerId) fail(409, 'Transfer host to another member or delete the room before leaving.');
              const roles = new Map(room.members.map(m => [m.id, m.role ?? 'human'] as const));
              const removed: BrowserDevice[] = [...targetDevices];
              room.devices = room.devices.filter(d => d.memberId !== member.id);
              const present = (memberId: string) => room.devices.some(d => d.memberId === memberId);
              let cascadedAgentCount = 0;
              for (const agent of room.members.filter(m => m.role === 'agent' && m.operatorId && !present(m.operatorId))) {
                cascadedAgentCount++;
                removed.push(...room.devices.filter(d => d.memberId === agent.id));
                room.devices = room.devices.filter(d => d.memberId !== agent.id);
              }
              for (const gone of room.members.filter(m => !present(m.id))) this.db.query('DELETE FROM avatars WHERE room=? AND member=?').run(room.id, gone.id);
              room.members = room.members.filter(m => present(m.id));
              if (room.admins?.length) {
                room.admins = room.admins.filter(a => present(a));
                if (!room.admins.length) delete room.admins;
              }
              room.requests = room.requests.filter(r => !removed.some(d => d.id === r.device.id) && !(r.kind === 'agent' && r.operatorId && !present(r.operatorId)) && !(r.replaceMemberId && !present(r.replaceMemberId)));
              if (room.invites) room.invites = room.invites.filter(i => present(i.operatorId) && (!i.replaceMemberId || present(i.replaceMemberId)));
              this.pendingDropDevices.push({ roomId: room.id, deviceIds: new Set(removed.map(d => d.id)) });
              const retiredAt = this.now();
              for (const d of removed) {
                const role = roles.get(d.memberId);
                const revoked = d.id !== actor.id;
                upsertRetiredDevice(this.db, room.id, {
                  id: d.id, publicKey: d.publicKey, memberId: d.memberId,
                  ...(role ? { role } : {}), retiredAt, ...(revoked ? { revoked: true as const } : {}),
                });
              }
              this.recordAudit(
                room.id,
                'member.remove',
                actor.memberId,
                id,
                {
                  role: roles.get(member.id) ?? 'human',
                  selfLeave: isSelf,
                  revoked: removed.some(d => d.id !== actor.id),
                  removedDeviceCount: removed.length,
                  ...(cascadedAgentCount > 0 ? { cascadedAgentCount } : {}),
                },
                cmdHash(),
                { targetMemberId: member.id },
                retiredAt,
              );
              devicesChanged = true;
              break;
            }
            const targetDeviceId = typeof c.payload.deviceId === 'string' ? c.payload.deviceId : '';
            const departed = targetDeviceId && !room.devices.some(d => d.id === targetDeviceId) ? getRetiredDevice(this.db, room.id, targetDeviceId) : undefined;
            if (departed) {
              // A device that left from itself can be revoked afterwards: a stolen laptop could leave on its own before
              // its owner removes it, and would otherwise stay trusted for whatever it backdates (see signerOf).
              const operator = !!actor && room.members.some(m => m.role === 'agent' && m.id === departed.memberId && m.operatorId === actor.memberId);
              const departedIsHostOrAdmin = departed.memberId === room.ownerId || isListedAdmin(departed.memberId);
              if (!actor || (!isHost && actor.memberId !== departed.memberId && !operator && !(isAdmin && !departedIsHostOrAdmin))) fail(403, 'You cannot remove this device.');
              if (!departed.revoked) {
                revokeRetiredDevice(this.db, room.id, departed.id);
                this.recordAudit(
                  room.id,
                  'device.remove',
                  actor.memberId,
                  id,
                  { role: departed.role ?? 'human', revoked: true, postDeparture: true },
                  cmdHash(),
                  { targetMemberId: departed.memberId, targetDeviceId: departed.id },
                );
              }
              break;
            }
            const target = room.devices.find(d => d.id === targetDeviceId) || fail(404, 'Device not found.');
            const operates = !!actor && room.members.some(m => m.id === target.memberId && m.role === 'agent' && m.operatorId === actor.memberId);
            const targetIsHostOrAdmin = target.memberId === room.ownerId || isListedAdmin(target.memberId);
            if (!actor || (!isHost && actor.memberId !== target.memberId && !operates && !(isAdmin && !targetIsHostOrAdmin))) fail(403, 'You cannot remove this device.');
            if (target.memberId === room.ownerId && room.devices.filter(d => d.memberId === room.ownerId).length === 1) fail(409, 'Keep at least one host device.');
            const removed = [target];
            const roles = new Map(room.members.map(m => [m.id, m.role ?? 'human'] as const));
            room.devices = room.devices.filter(d => d.id !== target.id);
            // Agents leave with their operator: an agent never stays in a room its operator has left.
            const present = (memberId: string) => room.devices.some(d => d.memberId === memberId);
            let cascadedAgentCount = 0;
            for (const agent of room.members.filter(m => m.role === 'agent' && m.operatorId && !present(m.operatorId))) {
              cascadedAgentCount++;
              removed.push(...room.devices.filter(d => d.memberId === agent.id));
              room.devices = room.devices.filter(d => d.memberId !== agent.id);
            }
            for (const gone of room.members.filter(m => !present(m.id))) this.db.query('DELETE FROM avatars WHERE room=? AND member=?').run(room.id, gone.id);
            room.members = room.members.filter(m => present(m.id));
            if (room.admins?.length) {
              room.admins = room.admins.filter(a => present(a));
              if (!room.admins.length) delete room.admins;
            }
            room.requests = room.requests.filter(r => !removed.some(d => d.id === r.device.id) && !(r.kind === 'agent' && r.operatorId && !present(r.operatorId)) && !(r.replaceMemberId && !present(r.replaceMemberId)));
            if (room.invites) room.invites = room.invites.filter(i => present(i.operatorId) && (!i.replaceMemberId || present(i.replaceMemberId)));
            this.pendingDropDevices.push({ roomId: room.id, deviceIds: new Set(removed.map(d => d.id)) });
            // A device removed from another one is revoked: peers accept nothing more it signs, even relayed by a member
            // (see signerOf). Its member's agents that leave with it follow it. A device leaving from itself is trusted
            // up to now. Either way its earlier records still verify for those who hold them.
            const retiredAt = this.now(), revoked = actor.id !== target.id;
            for (const d of removed) {
              const role = roles.get(d.memberId);
              upsertRetiredDevice(this.db, room.id, {
                id: d.id, publicKey: d.publicKey, memberId: d.memberId,
                ...(role ? { role } : {}), retiredAt, ...(revoked ? { revoked: true as const } : {}),
              });
            }
            this.recordAudit(
              room.id,
              'device.remove',
              actor.memberId,
              id,
              {
                role: roles.get(target.memberId) ?? 'human',
                selfLeave: actor.id === target.id,
                revoked,
                memberRemoved: !present(target.memberId),
                removedDeviceCount: removed.length,
                ...(cascadedAgentCount > 0 ? { cascadedAgentCount } : {}),
              },
              cmdHash(),
              { targetMemberId: target.memberId, targetDeviceId: target.id },
              retiredAt,
            );
            devicesChanged = true;
            break;
          }
          case 'profile': {
            if (!actor) fail(403, 'Join this room first.');
            const target = c.payload.memberId === undefined ? actor.memberId : c.payload.memberId;
            const member = room.members.find(m => m.id === target) || fail(404, 'That person is not in this room.');
            const own = member.id === actor.memberId, operated = member.role === 'agent' && member.operatorId === actor.memberId;
            const { avatar: encoded } = c.payload;
            const runtimeFields = AGENT_RUNTIME_FIELDS.filter(field => c.payload[field] !== undefined), bridge = c.payload.bridge;
            const rawHostFailover = c.payload.hostFailover;
            const rawRoomAdmins = c.payload.roomAdmins;
            if (rawHostFailover !== undefined && typeof rawHostFailover !== 'boolean') fail(400, 'Invalid host failover capability.');
            if (rawRoomAdmins !== undefined && typeof rawRoomAdmins !== 'boolean') fail(400, 'Invalid room admins capability.');
            if (encoded === undefined && !runtimeFields.length && !prevalidatedEnc && !prevalidatedAdk && bridge === undefined && rawHostFailover === undefined && rawRoomAdmins === undefined) fail(400, 'Choose what to change.');
            if (rawHostFailover !== undefined) {
              if (!own) fail(403, 'A device can only update its own capabilities.');
              if (rawHostFailover) actor.hostFailover = true;
              else delete actor.hostFailover;
              devicesChanged = true;
            }
            if (rawRoomAdmins !== undefined) {
              if (!own) fail(403, 'A device can only update its own capabilities.');
              if (rawRoomAdmins) actor.roomAdmins = true;
              else delete actor.roomAdmins;
              devicesChanged = true;
            }
            if (prevalidatedAdk) {
              if (!own || member.role === 'agent') fail(403, 'Only people can register their own Account Delegation Key.');
              room.memberAdks = [...(room.memberAdks ?? []).filter(a => a.memberId !== actor.memberId), prevalidatedAdk];
            }
            if (bridge !== undefined) {
              // The bridge an agent runs is its own word, as its runner reports it: nobody else reports it for the agent.
              if (member.role !== 'agent') fail(400, 'Only agents report a bridge version.');
              if (!own) fail(403, 'Only the agent reports its own bridge version.');
              if (bridge === null) delete member.bridge;
              else member.bridge = isVersion(bridge) && bridge.length <= 40 ? bridge : fail(400, 'Give the bridge version, like 0.2.0-beta.18.');
            }
            if (prevalidatedEnc) {
              if (!own) fail(403, 'A device can only update its own encryption key.');
              if (actor.encVersion !== undefined && prevalidatedEnc.encVersion < actor.encVersion) {
                fail(409, 'Encryption key version cannot move backwards.');
              }
              // A capability statement is bound to the key it was signed with: a new key without one drops the old one.
              const sameKey = actor.enc === prevalidatedEnc.enc && actor.encVersion === prevalidatedEnc.encVersion;
              actor.enc = prevalidatedEnc.enc;
              actor.encVersion = prevalidatedEnc.encVersion;
              actor.encSig = prevalidatedEnc.encSig;
              if (prevalidatedEnc.cap) actor.cap = prevalidatedEnc.cap;
              else if (!sameKey) delete actor.cap;
              devicesChanged = true;
            }
            if (runtimeFields.length) {
              if (member.role !== 'agent') fail(400, 'Only agents report runtime settings.');
              const clearing = runtimeFields.every(field => c.payload[field] === null);
              if (!own && !operated && !(clearing && isAdmin)) fail(403, 'Only the agent or its operator can change this.');
              for (const field of runtimeFields) {
                const value = c.payload[field];
                if (value === null) { delete member[field]; continue; }
                member[field] = cleanAgentRuntimeLabel(value) ?? fail(400, agentRuntimeLabelError(field));
              }
            }
            if (encoded === undefined) break;
            if (encoded === null) {
              // The host or a room admin may clear anyone's picture; setting one is for yourself or the agents you operate.
              if (!own && !operated && !isAdmin) fail(403, 'You can only change your own picture or your agents’.');
              delete member.avatar; this.db.query('DELETE FROM avatars WHERE room=? AND member=?').run(room.id, member.id);
              break;
            }
            if (!own && !operated) fail(403, 'You can only change your own picture or your agents’.');
            if (typeof encoded !== 'string' || encoded.length > Math.ceil(AVATAR_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) fail(413, 'Use a picture of at most 16 KB.');
            const bytes = new Uint8Array(Buffer.from(encoded, 'base64'));
            if (!bytes.length || bytes.length > AVATAR_BYTES) fail(413, 'Use a picture of at most 16 KB.');
            const image = sniff(bytes);
            if (!AVATAR_TYPES.includes(image.type)) fail(415, 'Use a PNG, JPEG or WebP picture.');
            if (!image.width || !image.height || image.width > AVATAR_SIDE || image.height > AVATAR_SIDE) fail(400, 'Use a picture of at most 256 by 256 pixels.');
            const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
            this.db.query('INSERT OR REPLACE INTO avatars VALUES (?,?,?,?,?)').run(room.id, member.id, hash, image.type, bytes);
            member.avatar = hash;
            break;
          }
          case 'rename': {
            // A name is what people @mention, so it changes by the same rules as when its member joined. An agent's changes
            // at the hand of the host or the person who operates it; a person's only at their own.
            if (!actor) fail(403, 'Join this room first.');
            const member = activeMembers(room).find(m => m.id === c.payload.memberId) || fail(404, 'That member is not in this room.');
            if (member.role !== 'agent') {
              if (member.id !== actor.memberId) fail(403, 'Only that person can change their name.');
            } else if (!isAdmin && member.operatorId !== actor.memberId) {
              fail(403, 'Only the host, a room admin, or the agent’s operator can rename it.');
            }
            const name = memberName(c.payload.name, member.role === 'agent' ? 64 : 80);
            if (name === member.name) fail(400, member.role === 'agent' ? 'That is already its name.' : 'That is already your name.');
            nameAvailable(room, name, namingInvites(), member.id);
            const notice: RenameNotice = { id: crypto.randomUUID(), at: this.now(), memberId: member.id, by: actor.memberId, from: member.name, to: name };
            member.name = name;
            room.renames = [...(room.renames || []).filter(r => room.members.some(m => m.id === r.memberId)), notice].slice(-MAX_RENAME_NOTICES);
            break;
          }
          case 'repositories': {
            // People pin repositories like pinning in a chat: any person, not only the host; agents don't. One change
            // at a time (pin or unpin a name), so two people pinning at once both keep theirs.
            if (!actor || !isPerson(room, actor.memberId)) fail(403, 'Only people in this room can pin repositories.');
            const { pin, unpin } = c.payload, name = pin ?? unpin;
            if ((pin === undefined) === (unpin === undefined) || !validRepository(name)) fail(400, 'Pin or unpin one GitHub repository, as owner/name.');
            const list = room.repositories ?? [], same = (r: string) => r.toLowerCase() === name.toLowerCase();
            if (pin !== undefined && !list.some(same)) {
              if (list.length >= MAX_REPOSITORIES) fail(400, `A room pins up to ${MAX_REPOSITORIES} repositories. Unpin one first.`);
              room.repositories = [...list, name];
            }
            if (unpin !== undefined) room.repositories = list.filter(r => !same(r));
            if (!room.repositories?.length) delete room.repositories;
            break;
          }
          case 'claim': {
            // A person's message that went to every agent is answered by the first agent to claim it (src/collab.ts,
            // `needsClaim`). The service never sees messages: it keeps only which agent holds which message id, until
            // when. Its holder can claim again to keep it, mark it answered, or release it for another agent.
            if (!actor || room.members.find(m => m.id === actor.memberId)?.role !== 'agent') fail(403, 'Only agents in this room claim messages.');
            const { messageId, answered, release } = c.payload;
            if (!uuid(messageId) || (answered !== undefined && answered !== true) || (release !== undefined && release !== true) || (answered && release)) fail(400, 'Claim one message by its id.');
            const now = this.now();
            const claims = liveClaims(room, now);
            const held = claims.find(k => k.messageId === messageId);
            if (held && held.memberId !== actor.memberId) answer.claim = held;
            else if (answered && !held) fail(409, 'Claim the message before marking it answered.');
            else if (release) { answer.claim = held?.answered ? held : null; if (!held?.answered) room.claims = claims.filter(k => k !== held); }
            else {
              const next: Claim = { messageId, memberId: actor.memberId, at: held?.at ?? now, until: now + CLAIM_TTL_MS, ...(answered || held?.answered ? { answered: true as const } : {}) };
              if (!next.answered && !held && claims.filter(k => k.memberId === actor.memberId && !k.answered).length >= MAX_LIVE_CLAIMS) {
                fail(429, `An agent holds up to ${MAX_LIVE_CLAIMS} unanswered messages at once. Answer or release one first.`);
              }
              const rest = claims.filter(k => k !== held);
              // Over the cap, answered claims go first, oldest first, then the oldest live ones.
              while (rest.length >= MAX_CLAIMS) { const i = rest.findIndex(k => k.answered); rest.splice(i >= 0 ? i : 0, 1); }
              room.claims = [...rest, next];
              answer.claim = next;
            }
            if (!room.claims?.length) delete room.claims;
            break;
          }
          case 'role-opt-in': {
            if (!actor) fail(403, 'Room admission is required.');
            const { role, memberId, optedIn } = c.payload;
            if (!isAgentRole(role) || !isStrictUuid(memberId) || typeof optedIn !== 'boolean') {
              fail(400, 'Specify a valid role, agent, and opt-in value.');
            }
            const member = room.members.find(m => m.id === memberId && m.role === 'agent');
            if (!member || !room.devices.some(d => d.memberId === member.id)) fail(404, 'That agent is not in this room.');
            const isOperator = member.operatorId === actor.memberId;
            const isSelf = actor.memberId === member.id;
            if (optedIn ? !isOperator : (!isOperator && !isAdmin && !isSelf)) {
              fail(403, optedIn
                ? 'Only the agent’s operator can opt this agent in.'
                : 'Only the agent’s operator, the host, a room admin, or the agent itself can opt it out.');
            }
            const now = this.now();
            const currentOptIns = liveRoleOptIns(room);
            const prevOptedIn = currentOptIns.find(o => o.role === role && o.memberId === memberId)?.optedIn ?? false;
            const next: RoleOptIn = { role, memberId, optedIn, updatedBy: actor.memberId, at: now };
            const rest = currentOptIns.filter(o => !(o.role === role && o.memberId === memberId));
            room.roleOptIns = [...rest, next];
            const leases = this.liveRoleLeases(room, now);
            if (leases.length) room.roleLeases = leases; else delete room.roleLeases;
            answer.roleOptIn = next;
            if (prevOptedIn !== optedIn) {
              this.recordAudit(
                room.id,
                'role.opt_in',
                actor.memberId,
                id,
                { role, optedIn },
                cmdHash(),
                { targetMemberId: member.id },
                now,
              );
            }
            break;
          }
          case 'role-lease': {
            if (!actor || room.members.find(m => m.id === actor.memberId)?.role !== 'agent') {
              fail(403, 'Only agents in this room hold role leases.');
            }
            const { role, release } = c.payload;
            if (!isAgentRole(role) || (release !== undefined && release !== true)) {
              fail(400, 'Specify a valid role.');
            }
            const now = this.now();
            const leases = this.liveRoleLeases(room, now);
            const held = leases.find(l => l.role === role);
            if (release) {
              if (held && held.memberId !== actor.memberId) {
                answer.roleLease = held;
              } else {
                const rest = leases.filter(l => l !== held);
                if (rest.length) room.roleLeases = rest; else delete room.roleLeases;
                answer.roleLease = null;
                if (held) {
                  this.recordAudit(
                    room.id,
                    'role.lease.release',
                    actor.memberId,
                    id,
                    { role, epoch: held.epoch },
                    cmdHash(),
                    { targetMemberId: actor.memberId },
                    now,
                  );
                }
              }
              break;
            }
            const curator = curatorSettingOf(settingsOf(room));
            if (role !== 'curator' || curator.mode === 'off') fail(409, 'This role is turned off in room rules.');
            if (curator.mode === 'manual' && curator.memberId !== actor.memberId) {
              fail(403, 'This role is manually assigned to another agent.');
            }
            if (curator.mode === 'auto' && !liveRoleOptIns(room).some(o => o.role === role && o.memberId === actor.memberId && o.optedIn)) {
              fail(403, 'This agent is not opted in to this role.');
            }
            if (held && held.memberId !== actor.memberId) {
              if (leases.length) room.roleLeases = leases; else delete room.roleLeases;
              answer.roleLease = held;
            } else if (held) {
              const renewed: RoleLease = { role, memberId: actor.memberId, epoch: held.epoch, at: held.at, until: now + ROLE_LEASE_TTL_MS };
              room.roleLeases = [...leases.filter(l => l !== held), renewed];
              const seen = this.presence.get(`${room.id}:${id}`);
              if (seen) seen.at = now; else this.everPolled.delete(`${room.id}:${id}`);
              answer.roleLease = renewed;
            } else {
              const epoch = (room.roleEpochs?.[role] ?? 0) + 1;
              room.roleEpochs = { ...room.roleEpochs, [role]: epoch };
              const granted: RoleLease = { role, memberId: actor.memberId, epoch, at: now, until: now + ROLE_LEASE_TTL_MS };
              room.roleLeases = [...leases, granted];
              const seen = this.presence.get(`${room.id}:${id}`);
              if (seen) seen.at = now; else this.everPolled.delete(`${room.id}:${id}`);
              answer.roleLease = granted;
              this.recordAudit(
                room.id,
                'role.lease.grant',
                actor.memberId,
                id,
                { role, epoch },
                cmdHash(),
                { targetMemberId: actor.memberId },
                now,
              );
            }
            break;
          }
          case 'settings': {
            if (!isAdmin) fail(403, 'Only the host or a room admin can change room settings.');
            const prevEffective = settingsOf(room);
            const prevCurator = curatorSettingOf(prevEffective);
            const next: Partial<RoomSettings> = { ...room.settings };
            if (c.payload.floor !== undefined) { if (!FLOORS.includes(c.payload.floor as Floor)) fail(400, 'Choose who wakes agents.'); next.floor = c.payload.floor as RoomSettings['floor']; }
            if (c.payload.agentLoopGuard !== undefined) {
              if (!AGENT_LOOP_GUARD_PRESETS.includes(c.payload.agentLoopGuard as AgentLoopGuardPreset)) {
                fail(400, 'Choose an agent message limit.');
              }
              next.agentLoopGuard = c.payload.agentLoopGuard as AgentLoopGuardPreset;
            }
            for (const key of ['agentAssignmentsWake', 'guestAgentApproval', 'hostApprovesDevices', 'historyForNewcomers'] as const) {
              if (c.payload[key] === undefined) continue;
              if (typeof c.payload[key] !== 'boolean') fail(400, 'Choose on or off.');
              next[key] = c.payload[key] as boolean;
            }
            // What new members can see (NewcomerMode), only for the screens shown before admission: members take it from the
            // host-signed roster. An app from before the three choices sends on or off alone, which then says it.
            if (c.payload.newcomers !== undefined) {
              if (!NEWCOMER_MODES.includes(c.payload.newcomers as NewcomerMode)) fail(400, 'Choose what new members can see.');
              next.newcomers = c.payload.newcomers as NewcomerMode;
              next.historyForNewcomers = next.newcomers !== 'after';
            } else if (c.payload.historyForNewcomers !== undefined) delete next.newcomers;
            if (c.payload.decisionRules !== undefined) {
              if (!validDecisionRules(c.payload.decisionRules)) fail(400, 'Choose when decisions close.');
              const rules = nextDecisionRules(decisionRulesOf(room.settings), c.payload.decisionRules, this.now());
              if (rules) next.decisionRules = rules; else delete next.decisionRules;
            }
            if (c.payload.curator !== undefined) {
              if (!validCuratorSetting(c.payload.curator)) fail(400, 'Choose a valid Curator mode.');
              if (c.payload.curator.mode === 'manual') {
                const pinned = c.payload.curator.memberId!;
                if (!room.members.some(m => m.id === pinned && m.role === 'agent') || !room.devices.some(d => d.memberId === pinned)) {
                  fail(404, 'Choose an agent in this room.');
                }
                next.curator = { mode: 'manual', memberId: pinned };
              } else {
                next.curator = { mode: c.payload.curator.mode };
              }
            }
            // The room's name is the host's, like its settings: everyone sees the new one with their next status, and the
            // conversation says who renamed it, so a new name never arrives unexplained.
            if (c.payload.title !== undefined) {
              const title = label(c.payload.title);
              if (title !== room.title) {
                const notice: RoomRenameNotice = { id: crypto.randomUUID(), at: this.now(), by: actor!.memberId, from: room.title, to: title };
                room.roomRenames = [...(room.roomRenames || []), notice].slice(-MAX_RENAME_NOTICES);
                room.title = title;
              }
            }
            if (next.historyForNewcomers) room.historyEverEnabled = true;
            room.settings = next;
            const now = this.now();
            const leases = this.liveRoleLeases(room, now);
            if (leases.length) room.roleLeases = leases; else delete room.roleLeases;
            const effective = settingsOf(room);
            const curator = curatorSettingOf(effective);
            const prevGuard = prevEffective.agentLoopGuard ?? DEFAULT_AGENT_LOOP_GUARD;
            const nextGuard = effective.agentLoopGuard ?? DEFAULT_AGENT_LOOP_GUARD;
            const prevRules = decisionRulesOf(prevEffective), rules = decisionRulesOf(effective);
            const settingsChanged =
              prevEffective.floor !== effective.floor
              || prevGuard !== nextGuard
              || prevEffective.agentAssignmentsWake !== effective.agentAssignmentsWake
              || prevEffective.guestAgentApproval !== effective.guestAgentApproval
              || prevEffective.hostApprovesDevices !== effective.hostApprovesDevices
              || newcomersOf(prevEffective) !== newcomersOf(effective)
              || prevRules?.minVotes !== rules?.minVotes
              || prevRules?.closeAfterHours !== rules?.closeAfterHours
              || prevCurator.mode !== curator.mode
              || prevCurator.memberId !== curator.memberId;
            if (settingsChanged) {
              this.recordAudit(
                room.id,
                'settings.update',
                actor!.memberId,
                id,
                {
                  floor: effective.floor,
                  ...(nextGuard !== DEFAULT_AGENT_LOOP_GUARD || prevGuard !== DEFAULT_AGENT_LOOP_GUARD ? { agentLoopGuard: nextGuard } : {}),
                  agentAssignmentsWake: effective.agentAssignmentsWake,
                  guestAgentApproval: effective.guestAgentApproval,
                  hostApprovesDevices: effective.hostApprovesDevices,
                  historyForNewcomers: effective.historyForNewcomers,
                  ...(effective.newcomers ? { newcomers: effective.newcomers } : {}),
                  ...(rules?.minVotes ? { decisionMinVotes: rules.minVotes } : {}),
                  ...(rules?.closeAfterHours ? { decisionCloseAfterHours: rules.closeAfterHours } : {}),
                  curatorMode: curator.mode,
                  ...(curator.memberId ? { curatorMemberId: curator.memberId } : {}),
                },
                cmdHash(),
                {},
                now,
              );
            }
            break;
          }
          case 'signal': {
            if (!actor) fail(403, 'Room admission is required.');
            const target = room.devices.find(d => d.id === c.payload.to) || fail(403, 'The recipient is not admitted.');
            const local = this.presence.get(`${room.id}:${id}`), remote = this.presence.get(`${room.id}:${target.id}`);
            const now = this.now();
            if (!local || local.session !== c.payload.session || !remote || remote.session !== c.payload.targetSession || remote.at < now - PRESENCE_MS) fail(409, 'The connection changed. Reconnecting.');
            const description = c.payload.description as RTCSessionDescriptionInit;
            if (!description || !['offer', 'answer'].includes(description.type) || typeof description.sdp !== 'string' || description.sdp.length > 16_000) fail(400, 'Invalid connection offer.');
            // Proactively prune expired 30 s signals before enforcing per-device, per-sender or global limits so
            // expired entries never block valid reconnects.
            this.pruneSignals(now);
            const key = `${room.id}:${target.id}`;
            const existing = this.signals.get(key) || [];
            const queue: (Signal & { at: number })[] = [];
            for (const s of existing) {
              if (s.targetSession !== remote.session) this.signalChars -= s.description.sdp?.length ?? 0;
              else queue.push(s);
            }
            if (queue.length !== existing.length) {
              if (queue.length) this.signals.set(key, queue); else this.signals.delete(key);
            }
            // Supersede any earlier unpolled offer or answer from the same sender to the same recipient in this room,
            // preventing stale offers from piling up and causing glare.
            const replaceIdx = (description.type === 'offer' || description.type === 'answer')
              ? queue.findIndex(s => s.from === id && s.description.type === description.type)
              : -1;
            const replacedChars = replaceIdx >= 0 ? (queue[replaceIdx].description.sdp?.length ?? 0) : 0;
            if (replaceIdx < 0) {
              if (queue.length >= MAX_SIGNALS_PER_DEVICE) fail(429, 'Connection busy. Try again.');
              let fromSender = 0;
              for (const s of queue) if (s.from === id) fromSender++;
              if (fromSender >= MAX_SIGNALS_PER_SENDER) fail(429, 'Connection busy. Try again.');
            }
            if (this.signalChars - replacedChars + description.sdp.length > this.maxSignalChars) {
              fail(429, 'The room service is busy. Try again.');
            }
            if (replaceIdx >= 0) {
              queue.splice(replaceIdx, 1);
              this.signalChars -= replacedChars;
            }
            this.signalChars += description.sdp.length;
            queue.push({ seq: ++this.sequence, from: id, session: local.session, targetSession: remote.session, description: { type: description.type, sdp: description.sdp }, at: now });
            this.signals.set(key, queue);
            break;
          }
          case 'transfer-host': {
            const current = getRoomRoster<SignedRoster>(this.db, room.id);
            const currentHostMemberId = current
              ? current.body.devices.find(d => d.id === current.body.host)?.memberId
              : undefined;
            const targetId = c.payload.memberId;
            // Safe split-brain completion rule (Path A): if a pre-fix room already had `room.ownerId` flipped to
            // `targetId` while `room_rosters` still names a device of `actor.memberId` as `body.host`, allow `actor`
            // to commit the signed `tv: 1` handoff roster atomically so the room converges with zero manual DB edits.
            const splitBrainCompletion = Boolean(
              current
              && actor
              && uuid(targetId)
              && room.ownerId === targetId
              && currentHostMemberId
              && currentHostMemberId === actor.memberId
              && currentHostMemberId !== targetId,
            );
            if (!isHost && !splitBrainCompletion) fail(403, 'Only the host can transfer hosting.');
            if (!uuid(targetId)) fail(400, 'Choose a person in this room to make host.');
            if (targetId === room.ownerId && !splitBrainCompletion) fail(409, 'That person is already the host.');
            const target = room.members.find(m => m.id === targetId);
            if (!target || !room.devices.some(d => d.memberId === targetId)) fail(404, 'That person is not in this room.');
            if ((target.role ?? 'human') !== 'human') fail(400, 'Only a person can host a room, not an agent.');

            if (current) {
              // Never mutate `room.ownerId` on a rostered room without committing a verified host-signed handoff roster.
              if (!prevalidatedRoster) {
                fail(426, 'Reload the page or update the app to transfer host.', UPGRADE_REQUIRED);
              }
              const { roster, expectedPrevVersion } = prevalidatedRoster;
              if (current.body.version !== expectedPrevVersion) {
                fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
              }
              if (c.payload.expectedPrevVersion !== undefined && c.payload.expectedPrevVersion !== current.body.version) {
                fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
              }
              if (roster.body.tv !== 1 || typeof roster.transfer !== 'string') {
                fail(400, 'Host transfer roster must carry a signed transfer statement.');
              }
              if (roster.body.host === current.body.host) {
                fail(400, 'Host transfer roster must name a new host device.');
              }
              const nextHostEntry = roster.body.devices.find(d => d.id === roster.body.host);
              if (!nextHostEntry || nextHostEntry.memberId !== target.id || nextHostEntry.role !== 'human' || nextHostEntry.cert) {
                fail(400, 'Host transfer roster must name an active non-delegated human device of the target member.');
              }
              const nextHostRoomDevice = room.devices.find(d => d.id === roster.body.host);
              if (!nextHostRoomDevice || nextHostRoomDevice.memberId !== target.id) {
                fail(400, 'Host transfer target device is not an admitted device of the target member.');
              }
              const expectedAdmins = (current.body.admins ?? []).filter(a =>
                a !== target.id
                && roster.body.devices.some(d => d.memberId === a && d.role === 'human' && !d.cert),
              );
              if (canonicalJson(roster.body.admins ?? []) !== canonicalJson(expectedAdmins)) {
                fail(400, 'Use set-admins to change room admins.');
              }
              const publishedAt = this.now();
              saveRoomRoster(this.db, room.id, roster.body.version, roster, publishedAt);
              answer.roster = roster;
              saveRosterHistory(this.db, room.id, roster as never, current as never);
              clearRoomDelegations(this.db, room.id);
              this.recordAudit(
                room.id,
                'roster.publish',
                actor!.memberId,
                id,
                {
                  version: roster.body.version,
                  hostDeviceId: roster.body.host,
                  deviceCount: roster.body.devices.length,
                  removedCount: roster.body.removed.length,
                },
                cmdHash(),
                {},
                publishedAt,
              );
              if (expectedAdmins.length) room.admins = [...expectedAdmins];
              else delete room.admins;
            } else {
              if (prevalidatedRoster || c.payload.roster !== undefined) {
                fail(400, 'Cannot transfer a roster for a room with no roster.');
              }
              if (this.relayEnabled && (Boolean(this.options.relayUrl) || room.devices.some(d => !!d.enc))) {
                fail(409, 'Host transfer requires an active member roster. Try again in a moment.', 'roster-required');
              }
              if (room.admins?.length) {
                room.admins = room.admins.filter(a => a !== target.id);
                if (!room.admins.length) delete room.admins;
              }
            }

            const previousHostMemberId = splitBrainCompletion ? currentHostMemberId! : room.ownerId;
            room.ownerId = target.id;
            // The room counts on an admitted person's eight rooms: the new host's, when they are one, else it stays on whoever
            // it counted for (its creator), so handing rooms to people who never redeemed an invite frees no place.
            const newOwnerPerson = room.devices.filter(d => d.memberId === target.id).map(d => betaPerson(this.db, d.id)).find(Boolean);
            if (newOwnerPerson) room.ownerPerson = newOwnerPerson;
            this.recordAudit(
              room.id,
              'host.transfer',
              actor!.memberId,
              id,
              {
                previousHostMemberId,
                ...(splitBrainCompletion ? { splitBrainRecovered: true } : {}),
                ...(prevalidatedRoster ? { rosterVersion: prevalidatedRoster.roster.body.version, newHostDeviceId: prevalidatedRoster.roster.body.host } : {}),
              },
              cmdHash(),
              { targetMemberId: target.id },
            );
            devicesChanged = true;
            break;
          }
          case 'set-admins': {
            if (!isHost) fail(403, 'Only the host can manage room admins.');
            const rawAdminIds = c.payload.adminIds;
            if (!Array.isArray(rawAdminIds) || rawAdminIds.length > MAX_ROOM_ADMINS || !rawAdminIds.every(uuid)) {
              fail(400, `Choose up to ${MAX_ROOM_ADMINS} valid members to be room admins.`);
            }
            if (new Set(rawAdminIds).size !== rawAdminIds.length) {
              fail(400, 'Duplicate member IDs in room admins.');
            }
            const nextAdmins = [...(rawAdminIds as string[])].sort();
            for (const adminId of nextAdmins) {
              if (adminId === room.ownerId) fail(400, 'The room host cannot also be listed as an admin.');
              const member = room.members.find(m => m.id === adminId);
              if (!member || !room.devices.some(d => d.memberId === adminId)) fail(404, 'That person is not in this room.');
              if ((member.role ?? 'human') !== 'human') fail(400, 'Only people can be room admins, not agents.');
            }
            const current = getRoomRoster<SignedRoster>(this.db, room.id);
            if (current) {
              if (!prevalidatedRoster) {
                fail(426, 'Reload the page or update the app to manage room admins.', UPGRADE_REQUIRED);
              }
              const { roster, expectedPrevVersion } = prevalidatedRoster;
              if (current.body.version !== expectedPrevVersion) {
                fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
              }
              if (c.payload.expectedPrevVersion !== undefined && c.payload.expectedPrevVersion !== current.body.version) {
                fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
              }
              if (roster.body.by !== undefined) {
                fail(400, 'Room admin changes must be signed by the host.');
              }
              if (roster.body.tv !== undefined || roster.transfer !== undefined) {
                fail(400, 'Use transfer-host to transfer host ownership.');
              }
              const prevHostMemberId = current.body.devices.find(d => d.id === current.body.host)?.memberId;
              const nextHostMemberId = roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
              if (!prevHostMemberId || !nextHostMemberId || prevHostMemberId !== nextHostMemberId || nextHostMemberId !== room.ownerId) {
                fail(400, 'Use transfer-host to transfer host ownership.');
              }
              if (canonicalJson(roster.body.admins ?? []) !== canonicalJson(nextAdmins)) {
                fail(400, 'Roster admins do not match adminIds.');
              }
              const publishedAt = this.now();
              saveRoomRoster(this.db, room.id, roster.body.version, roster, publishedAt);
              answer.roster = roster;
              saveRosterHistory(this.db, room.id, roster as never, current as never);
              clearRoomDelegations(this.db, room.id);
              this.recordAudit(
                room.id,
                'roster.publish',
                actor!.memberId,
                id,
                {
                  version: roster.body.version,
                  hostDeviceId: roster.body.host,
                  deviceCount: roster.body.devices.length,
                  removedCount: roster.body.removed.length,
                },
                cmdHash(),
                {},
                publishedAt,
              );
            } else {
              if (prevalidatedRoster || c.payload.roster !== undefined) {
                fail(400, 'Cannot set admins with a roster for a room with no roster.');
              }
              if (this.relayEnabled && (Boolean(this.options.relayUrl) || room.devices.some(d => !!d.enc))) {
                fail(409, 'Managing room admins requires an active member roster. Try again in a moment.', 'roster-required');
              }
            }
            const prevAdmins = new Set(room.admins ?? []);
            const nextAdminSet = new Set(nextAdmins);
            const addedCount = nextAdmins.filter(a => !prevAdmins.has(a)).length;
            const removedCount = [...prevAdmins].filter(a => !nextAdminSet.has(a)).length;
            if (nextAdmins.length) room.admins = nextAdmins;
            else delete room.admins;
            this.recordAudit(
              room.id,
              'admins.update',
              actor!.memberId,
              id,
              {
                adminCount: nextAdmins.length,
                addedCount,
                removedCount,
                ...(prevalidatedRoster ? { rosterVersion: prevalidatedRoster.roster.body.version } : {}),
              },
              cmdHash(),
            );
            break;
          }
          case 'roster-publish': {
            if (!actor) fail(403, 'Room admission is required.');
            if (!prevalidatedRoster) fail(400, 'Invalid roster.');
            const { roster, expectedPrevVersion } = prevalidatedRoster;
            const current = getRoomRoster<SignedRoster>(this.db, room.id);
            if ((current?.body.version ?? 0) !== expectedPrevVersion) {
              fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
            }
            // Genesis roster (v1) must be published by the host and name an active host device.
            // Subsequent versions are already cryptographically chained to the host (or an eligible admin) via verifyRoster.
            const hostDevice = room.devices.find(d => d.id === roster.body.host);
            if (!hostDevice) fail(400, 'Roster host must be an admitted device in this room.');
            if (!current) {
              if (!isHost || hostDevice.memberId !== room.ownerId || roster.body.by !== undefined) {
                fail(403, 'Only the host can publish the initial room roster.');
              }
              if (canonicalJson(roster.body.admins ?? []) !== canonicalJson(room.admins ?? [])) {
                fail(400, 'Use set-admins to change room admins.');
              }
            } else {
              // Cross-member host transfers must go through atomic `transfer-host` so `room.ownerId` and `room_rosters`
              // never diverge (reverse split-brain). Same-member `#363`/`#494` host failover keeps `nextHostMemberId === prevHostMemberId`.
              const prevHostMemberId = current.body.devices.find(d => d.id === current.body.host)?.memberId;
              const nextHostMemberId = roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
              if (!prevHostMemberId || !nextHostMemberId || nextHostMemberId !== prevHostMemberId) {
                fail(400, 'Use transfer-host to transfer host ownership.');
              }
              if (roster.body.by !== undefined) {
                if (roster.body.by !== id || !canDeviceAdminRoster(current.body, id)) {
                  fail(403, 'Only an authorized room admin device can publish an admin-signed roster.');
                }
              }
              // Keep `room.admins` and `room_rosters.body.admins` in lockstep: explicit promotions/demotions must go
              // through atomic `set-admins`. Only allow implicitly dropping an admin who no longer has any active
              // non-delegated human device in `roster.body.devices` (e.g. departed, removed, or moved to `waiting`),
              // syncing `room.admins` atomically so DB and roster never drift.
              const prevAdmins = current.body.admins ?? [];
              const nextAdmins = roster.body.admins ?? [];
              if (canonicalJson(prevAdmins) !== canonicalJson(nextAdmins)) {
                const prevSet = new Set(prevAdmins);
                const nextSet = new Set(nextAdmins);
                const added = nextAdmins.some(a => !prevSet.has(a));
                const droppedActive = prevAdmins.some(
                  a => !nextSet.has(a) && roster.body.devices.some(d => d.memberId === a && d.role === 'human' && !d.cert),
                );
                if (added || droppedActive) {
                  fail(400, 'Use set-admins to change room admins.');
                }
                if (canonicalJson(room.admins ?? []) !== canonicalJson(nextAdmins)) {
                  if (nextAdmins.length) room.admins = [...nextAdmins];
                  else delete room.admins;
                  saveRoom(this.db, room, false);
                }
              }
            }
            const publishedAt = this.now();
            saveRoomRoster(this.db, room.id, roster.body.version, roster, publishedAt);
            // The host counts its roster delivered only on the roster itself, never on a bare success.
            answer.roster = roster;
            // Kept for the devices that miss it (roster-chain).
            saveRosterHistory(this.db, room.id, roster as never, current as never);
            // Certificates were made against the roster this one replaces, and no longer verify: their devices are
            // certified again against this one (or it lists them).
            clearRoomDelegations(this.db, room.id);
            this.recordAudit(
              room.id,
              'roster.publish',
              actor.memberId,
              id,
              {
                version: roster.body.version,
                hostDeviceId: roster.body.host,
                ...(roster.body.by ? { signerDeviceId: roster.body.by } : {}),
                deviceCount: roster.body.devices.length,
                removedCount: roster.body.removed.length,
              },
              cmdHash(),
              {},
              publishedAt,
            );
            break;
          }
          case 'roster-delegate': {
            if (!actor) fail(403, 'Room admission is required.');
            if (!prevalidatedDelegation) fail(400, 'Invalid certificate.');
            const { entry, rosterVersion } = prevalidatedDelegation;
            // Checked again in the transaction: the roster or the device may have changed since.
            if ((getRoomRoster<SignedRoster>(this.db, room.id)?.body.version ?? 0) !== rosterVersion) fail(409, 'A newer roster was already published. Refresh and try again.', 'stale-roster');
            if (!room.devices.some(d => d.id === entry.id && d.publicKey === entry.sign && d.memberId === entry.memberId)) fail(409, 'That device is not in the room.');
            saveRoomDelegation(this.db, room.id, entry.id, entry, this.now());
            break;
          }
          case 'close': {
            // The room, its admission records, metadata audit log, and pictures are deleted; members' browsers keep their own copies.
            if (!isHost) fail(403, 'Only the host can delete this room.');
            const closedAt = this.now();
            if (this.auditEntryListeners.size > 0) {
              this.pendingAuditEntries.push(buildTerminalRoomAuditEvent(this.db, {
                roomId: room.id,
                at: closedAt,
                action: 'room.close',
                actorMemberId: actor!.memberId,
                actorDeviceId: id,
                meta: { reason: 'closed' },
                cmdHash: cmdHash(),
              }));
            }
            retireRoom(this.db, room.id, 'closed', closedAt);
            this.pendingForget.add(room.id);
            break;
          }
          default: fail(400, 'Unknown room action.');
        }
        if (c.action !== 'signal' && c.action !== 'close' && c.action !== 'roster-publish' && c.action !== 'roster-delegate') saveRoom(this.db, room, devicesChanged);
        if (devicesChanged) pruneRoomDelegations(this.db, room.id, room.devices);
      }
      const now = this.now();
      const result = { roomId: c.roomId, ...answer };
      if (now - this.lastReceiptPrune >= RECEIPT_PRUNE_INTERVAL || now < this.lastReceiptPrune) {
        this.db.query('DELETE FROM receipts WHERE at < ?').run(now - 120_000);
        this.pendingReceiptPrune = now;
      }
      this.db.query('INSERT INTO receipts VALUES (?,?,?,?,?)').run(id, c.id, serialized, JSON.stringify(result), now);
      return result;
    }).immediate();
  }
  /** Offers the service holds for pairing a person's new device, by sha256 of the lookup the devices derive from the typed code. Memory only: they live five minutes, so a restart costs a person one new code. */
  private offers = new Map<string, Offer>();
  private offerFailures = new Map<string, { count: number; since: number }>();
  /**
   * `pair-offer` (a person's device files an offer naming up to eight of its rooms), `pair-redeem` (any device that knows
   * the code reads it once) and `pair-cancel` (the filer withdraws it). The service never sees the code, or the pairing
   * secret made from it: it holds only sha256 of a lookup derived from the code (src/browser/pairing.ts, `offerLookup`).
   * Rooms are named only to devices that are people there; a redeem answers 404 alike for a wrong, used, cancelled or expired code.
   */
  private pairOffer(c: SignedCommand['command'], id: string, address?: string): { roomId: string } & CommandAnswer {
    const now = this.now();
    for (const [key, offer] of this.offers) if (offer.expiresAt <= now) this.offers.delete(key);
    for (const [key, value] of this.offerFailures) if (now - value.since > LINK_FAILURE_WINDOW) this.offerFailures.delete(key);
    const lookup = c.payload.lookup;
    if (typeof lookup !== 'string' || !OFFER_LOOKUP.test(lookup)) fail(400, 'This pairing code is not valid.');
    // An offer or a redeem from before codes were derived slowly (src/browser/pairing.ts OFFER_VERSION) would file or
    // find the code under a lookup the room service could work the code out from: refused, so the client reloads.
    if (c.action !== 'pair-cancel' && c.payload.v !== OFFER_VERSION) fail(426, 'This Meshrooms client is out of date. Reload to upgrade.', UPGRADE_REQUIRED);
    const key = createHash('sha256').update(lookup).digest('hex');
    if (c.action === 'pair-cancel') {
      const offer = this.offers.get(key);
      const cancelled = !!offer && offer.device === id && this.offers.delete(key);
      return { roomId: c.roomId, cancelled };
    }
    if (c.action === 'pair-redeem') {
      const budgets = [`d:${id}`, ...(address !== undefined ? [`a:${address}`] : [])];
      if (budgets.some(b => (this.offerFailures.get(b)?.count ?? 0) >= OFFER_FAILURES)) fail(429, 'Too many wrong pairing codes. Wait a few minutes, then try again.');
      const offer = this.offers.get(key);
      if (!offer || (offer.redeemedBy !== undefined && offer.redeemedBy !== id)) {
        for (const b of budgets) { const current = this.offerFailures.get(b); this.offerFailures.set(b, { count: (current?.count ?? 0) + 1, since: current?.since ?? now }); }
        fail(404, 'This pairing code was not found. It may have been mistyped, used or expired.', PAIR_OFFER_NOT_FOUND);
      }
      // One use, but the device that read it may read it again (a retry after a lost answer): nobody else can.
      offer.redeemedBy = id;
      const { name, device, rooms, expiresAt } = offer;
      const answer: PairingOffer = { name, device, rooms: [...rooms], expiresAt };
      return { roomId: c.roomId, offer: answer };
    }
    const rooms = c.payload.rooms;
    if (!Array.isArray(rooms) || !rooms.length || rooms.length > OFFER_MAX_ROOMS || !rooms.every(uuid) || new Set(rooms).size !== rooms.length) fail(400, `Name between one and ${OFFER_MAX_ROOMS} rooms.`);
    let name = '';
    for (const roomId of rooms as string[]) {
      const room = this.load(roomId), actor = room.devices.find(d => d.id === id);
      if (!actor || !isPerson(room, actor.memberId)) fail(403, 'Only people can pair a new device, and only to rooms they are in.');
      if (roomId === c.roomId || !name) name = room.members.find(m => m.id === actor.memberId)?.name ?? '';
    }
    if (!(rooms as string[]).includes(c.roomId)) fail(400, 'Name the room this command is sent in.');
    // One open offer per device: a new code replaces the last one.
    for (const [other, offer] of this.offers) if (offer.device === id) this.offers.delete(other);
    if (this.offers.size >= MAX_OFFERS) fail(429, 'Too many pairing codes are open right now. Try again in a few minutes.');
    const expiresAt = now + OFFER_TTL_MS;
    this.offers.set(key, { device: id, name, rooms: rooms as string[], expiresAt });
    return { roomId: c.roomId, offer: { expiresAt } };
  }
  /** Drops expired offers across every queue and recounts `signalChars`, so closed rooms and removed devices never leave it high. */
  private pruneSignals(now = this.now()) {
    const cutoff = now - SIGNAL_TTL_MS;
    let chars = 0;
    for (const [key, value] of this.signals) {
      const active = value.filter(s => s.at > cutoff);
      if (active.length) {
        this.signals.set(key, active);
        for (const s of active) chars += s.description.sdp?.length ?? 0;
      } else {
        this.signals.delete(key);
      }
    }
    this.signalChars = chars;
  }
  /** Periodically sweeps expired in-memory presence, link-failure windows and signals across rooms instead of on every poll. */
  private pruneMemory(now: number) {
    if (now - this.lastMemoryPrune < MEMORY_PRUNE_INTERVAL && now >= this.lastMemoryPrune) return;
    this.lastMemoryPrune = now;
    for (const [key, value] of this.presence) if (value.at < now - SIGNAL_TTL_MS) this.presence.delete(key);
    for (const [key, value] of this.linkFailures) if (now - value.since > LINK_FAILURE_WINDOW) this.linkFailures.delete(key);
    this.pruneSignals(now);
  }
  /**
   * Role leases that still hold on the server clock: unexpired, matching current policy/opt-in,
   * belonging to a current agent with at least one admitted device, and (if that agent has polled
   * `status`) at least one live presence window so disconnects fail over without waiting out TTL.
   */
  private liveRoleLeases(room: Room, now: number): RoleLease[] {
    const curator = curatorSettingOf(settingsOf(room));
    const optIns = liveRoleOptIns(room);
    return (room.roleLeases ?? []).filter(l => {
      if (l.until <= now) return false;
      if (!room.members.some(m => m.id === l.memberId && m.role === 'agent')) return false;
      const memberDevices = room.devices.filter(d => d.memberId === l.memberId);
      if (!memberDevices.length) return false;
      if (l.role === 'curator') {
        if (curator.mode === 'off') return false;
        if (curator.mode === 'manual' && curator.memberId !== l.memberId) return false;
        if (curator.mode === 'auto' && !optIns.some(o => o.role === 'curator' && o.memberId === l.memberId && o.optedIn)) return false;
      } else {
        return false;
      }
      const polled = memberDevices.some(d => this.everPolled.has(`${room.id}:${d.id}`));
      if (polled) {
        const anyOnline = memberDevices.some(d => {
          const p = this.presence.get(`${room.id}:${d.id}`);
          return !!p && p.at > now - PRESENCE_MS;
        });
        if (!anyOnline) return false;
      }
      return true;
    });
  }
  private snapshot(room: Room, id: string, payload: Record<string, unknown>, origin = this.options.origin): RoomStatus {
    const now = this.now();
    this.pruneMemory(now);
    const online = (d: BrowserDevice) => {
      const p = this.presence.get(`${room.id}:${d.id}`);
      return p && p.at > now - PRESENCE_MS ? p.session : undefined;
    };
    const settings = settingsOf(room);
    const result: RoomStatus = { roomId: room.id, title: room.title, epoch: this.epoch, deviceId: id, hostOnline: room.devices.some(d => d.memberId === room.ownerId && !!online(d)), historyForNewcomers: settings.historyForNewcomers, ...everythingShown(settings) };
    const actor = room.devices.find(d => d.id === id);
    if (!actor) {
      // A request still waiting under an older protocol than the service takes is not shown, as if gone: it is never
      // completed, and the updated app asks anew.
      const request = room.requests.find(r => r.device.id === id && (r.state !== 'pending' || (r.protocol ?? 1) >= this.minProtocolVersion));
      // A pairing proof, or a device code's lookup, is shown to nobody, the device that sent it included: it never needs it
      // back. A code the service made for a request from before codes were bound to keys is not shown either.
      const shown = request && (({ pairing, lookup, code, codeProof, codeSalt, codeAt, protocol, ...rest }) => rest)(request);
      result.request = shown?.state === 'pending' && shown.expiresAt <= now ? { ...shown, state: 'expired' } : shown;
      // A device whose agent's place went to another agent app learns that, and when; not who has it now.
      const handoff = request ? undefined : room.handoffs?.slice().reverse().find(h => h.from.includes(id));
      if (handoff) result.replaced = { at: handoff.at };
      return result;
    }
    if (!uuid(payload.session)) fail(400, 'Invalid browser session.');
    const lastActive = this.touchStatus(room.id, now);
    // A room its owner's plan keeps has no removal date.
    const expiresAt = this.billing ? this.billing.idleDeadline(this.db, room.id, lastActive, now, this.idleMs) : lastActive + this.idleMs;
    if (expiresAt !== undefined) result.expiresAt = expiresAt;
    const seen = this.presence.get(`${room.id}:${id}`);
    this.presence.set(`${room.id}:${id}`, { session: payload.session, at: now });
    this.everPolled.add(`${room.id}:${id}`);
    // A device that came online, or came back with a new session: the others can connect to it now.
    if (!seen || seen.session !== payload.session || seen.at <= now - PRESENCE_MS) this.changed(room.id);
    result.memberId = actor.memberId; result.ownerId = room.ownerId;
    if (room.admins?.length) result.adminIds = [...room.admins];
    result.members = room.members
      .filter(m => room.devices.some(d => d.memberId === m.id))
      .map(m => {
        if (m.joinedAt !== undefined) return m;
        // Backfill legacy rooms created before `joinedAt` existed using the earliest admission time of the member's devices.
        let earliest: number | undefined;
        for (const d of room.devices) if (d.memberId === m.id && (earliest === undefined || d.admittedAt < earliest)) earliest = d.admittedAt;
        return earliest !== undefined ? { ...m, joinedAt: earliest } : m;
      });
    if (room.renames?.length) result.renames = room.renames;
    if (room.roomRenames?.length) result.roomRenames = room.roomRenames;
    const handoffs = room.handoffs?.filter(h => result.members!.some(m => m.id === h.memberId));
    if (handoffs?.length) result.handoffs = handoffs;
    result.devices = room.devices.map(d => ({ ...d, session: online(d) }));
    // One from an app below the service's minimum is not listed: admitting it is refused (run, `outdated`).
    const actorIsAdmin = actor.memberId === room.ownerId || Boolean(room.admins?.includes(actor.memberId));
    if (actorIsAdmin) result.requests = room.requests.filter(r => r.state === 'pending' && r.expiresAt > now && (r.protocol ?? 1) >= this.minProtocolVersion).map(r => { const { code, lookup, codeProof, codeSalt, codeAt, pairing, protocol, ...rest } = r; return rest; });
    const keepMoreRetired = settings.historyForNewcomers || !!room.historyEverEnabled;
    const formerDevices = listRetiredDevices(this.db, room.id, keepMoreRetired ? MAX_HISTORY_FORMER_DEVICES : MAX_FORMER_DEVICES);
    if (formerDevices.length) result.formerDevices = formerDevices;
    result.settings = settings;
    if (room.repositories?.length) result.repositories = room.repositories;
    const claims = liveClaims(room, now);
    if (claims.length) result.claims = claims;
    const roleLeases = this.liveRoleLeases(room, now);
    if (roleLeases.length) result.roleLeases = roleLeases;
    const roleOptIns = liveRoleOptIns(room);
    if (roleOptIns.length) result.roleOptIns = roleOptIns;
    const invites = (room.invites || []).filter(i => i.operatorId === actor.memberId && i.expiresAt > now);
    // A "Replace agent" link shows its agent's current name, which a rename since may have changed.
    if (invites.length) result.agentInvites = invites.map(({ name, expiresAt, replaceMemberId }) => replaceMemberId
      ? { name: room.members.find(m => m.id === replaceMemberId)?.name ?? name, expiresAt, replaceMemberId } : { name, expiresAt });
    // A used replacement link waiting for the host: its operator still sees it, to cancel it.
    const waiting = room.requests.filter(r => r.replaceMemberId && r.operatorId === actor.memberId && r.state === 'pending' && r.expiresAt > now);
    if (waiting.length) result.replacementsWaiting = waiting.map(r => ({ replaceMemberId: r.replaceMemberId!, expiresAt: r.expiresAt }));
    const key = `${room.id}:${id}`;
    const matchedEpoch = payload.epoch === this.epoch;
    const cursor = matchedEpoch && typeof payload.cursor === 'number' && Number.isSafeInteger(payload.cursor) && payload.cursor > 0 ? payload.cursor : 0;
    const queued = this.signals.get(key);
    if (queued) {
      const cutoff = now - SIGNAL_TTL_MS;
      const admitted = new Set(room.devices.map(d => d.id));
      const kept: (Signal & { at: number })[] = [];
      for (const s of queued) {
        if (s.at <= cutoff || s.targetSession !== payload.session || !admitted.has(s.from) || (matchedEpoch && s.seq <= cursor)) {
          this.signalChars -= s.description.sdp?.length ?? 0;
        } else {
          kept.push(s);
        }
      }
      if (kept.length) this.signals.set(key, kept); else this.signals.delete(key);
      result.signals = [...kept];
    } else {
      result.signals = [];
    }
    if (this.billing) result.plan = this.billing.status(this.db, room, id, now);
    result.iceServers = this.iceServers(room);
    if (this.relayEnabled) {
      result.relayUrl = this.relayUrlFor(origin);
      const roster = getRoomRoster<SignedRoster>(this.db, room.id);
      if (roster) {
        result.roster = roster;
        // Certificates for devices in the room now under the same key, made against this roster. Members verify each.
        const delegations = listRoomDelegations<RosterEntry>(this.db, room.id)
          .filter(e => e.cert?.base?.version === roster.body.version && room.devices.some(d => d.id === e.id && d.publicKey === e.sign && d.memberId === e.memberId));
        if (delegations.length) result.delegations = delegations;
      }
      if (room.memberAdks?.length) {
        const activeHumans = new Set(room.members.filter(m => m.role !== 'agent').map(m => m.id));
        const activeAdks = room.memberAdks.filter(a => activeHumans.has(a.memberId));
        if (activeAdks.length) result.memberAdks = activeAdks;
      }
    }
    return result;
  }
  /**
   * TURN credentials are per room, not per device, so the relay's per-user quota bounds a room however many throwaway
   * keys join it; and a room with one device has nobody to relay to, so it gets none. A credential is bound to the
   * room and its expiry only, so it stays short (TURN_TTL_DEFAULT) rather than outliving a member's removal by long.
   */
  private iceServers(room: Room): RTCIceServer[] {
    const servers: RTCIceServer[] = [];
    if (this.options.stunUrls?.length) servers.push({ urls: this.options.stunUrls });
    if (this.options.turnUrls?.length && this.options.turnSecret && room.devices.length >= 2) {
      const ttl = this.options.turnTtlSeconds ?? TURN_TTL_DEFAULT, step = turnStep(ttl);
      const expiry = Math.ceil((Math.floor(this.now() / 1000) + ttl) / step) * step;
      const username = `${expiry}:${room.id}`;
      servers.push({ urls: this.options.turnUrls, username, credential: createHmac('sha1', this.options.turnSecret).update(username).digest('base64') });
    }
    return servers;
  }
}
