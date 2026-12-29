import type { MemberAdk, RosterEntry, SignedRoster } from './relay-crypto';
import type { AgentLoopGuardPreset, Claim, Floor } from '../collab';
import type { DecisionRules } from './decision-rules';
import type { CuratorSetting, RoleLease, RoleOptIn } from './roles';
export type { SignedRoster } from './relay-crypto';
/**
 * A roster in a `roster-chain` answer (src/browser/roster-check.ts catchUpRoster): whole, or a refresh that repeats the
 * roster before it (the same host, devices and removed list) with only a new version, time and signature. A refresh is
 * rebuilt from the roster before it and verified like any roster: it saves the room service sending the same entries again.
 */
/** Why a device did not take the new host its person vouched for (RoomSession.takeNewHost). Nothing changed in each case. */
export type TakeNewHostError =
  /** The room is not held on a change of host (anymore). */
  | 'not-held'
  /** No room link with a host pin was opened in this page load. */
  | 'no-link'
  /** The room link was opened more than 10 minutes ago. */
  | 'link-expired'
  /** The fingerprint typed does not match the room link's host pin. */
  | 'fingerprint-mismatch'
  /** The room link was used once already. */
  | 'already-used'
  | 'failed';
export type TakeNewHostResult =
  | { ok: true; hostFingerprint: string }
  | { ok: false; code: TakeNewHostError; message?: string };

export type RosterChainStep = { roster: SignedRoster } | { refresh: { version: number; at: number; signature: string; head?: string } };
/**
 * `roster-chain {since}`: the rosters the room service kept from version `since` on, in order, at most
 * ROSTER_CHAIN_MAX_STEPS of them. `current` is the room's newest version; `complete` says the answer reaches it. A version
 * the service no longer keeps (ROSTER_HISTORY_KEEP) is not in the answer, which then starts later or is empty.
 */
export type RosterChainAnswer = { roomId: string; since: number; current: number; steps: RosterChainStep[]; complete: boolean };
/** At most this many rosters in one `roster-chain` answer; a device further behind asks again from where it got to. */
export const ROSTER_CHAIN_MAX_STEPS = 256;
/** At most this many bytes of rosters in one `roster-chain` answer (whole rosters counted as sent; refreshes are small). */
export const ROSTER_CHAIN_MAX_BYTES = 512 * 1024;
export type {
  DurableRoomAuditAction,
  LifecycleRoomAuditAction,
  RoomAuditAction,
  RoomAuditAnchor,
  RoomAuditEntry,
  RoomAuditEntryInput,
  RoomAuditListResult,
  RoomAuditMeta,
  RoomAuditMetaValue,
  RoomAuditRedactedLink,
  RoomAuditVisibility,
  VerifyRoomAuditChainResult,
} from './room-audit-chain';

/** Browser-room v1 is independent of the native node's credentials and grants. */
export const browserProtocol = 'meshrooms-browser-v1';
/** Numeric wire protocol version advertised on `/api/lobby/health` and declared by every current client via `PROTOCOL_HEADER`. */
export const PROTOCOL_VERSION = 2;
/** Oldest numeric wire protocol version this coordinator accepts before answering HTTP 426. */
export const MIN_PROTOCOL_VERSION = 2;
/**
 * HTTP header clients send to declare their numeric wire protocol version. A command without it counts as version 1:
 * accepted while `MIN_PROTOCOL_VERSION` is 1, refused once it is raised.
 */
export const PROTOCOL_HEADER = 'x-meshrooms-protocol';
/** Error `code` returned with HTTP 426 when a client's declared protocol version is below `MIN_PROTOCOL_VERSION`. */
export const UPGRADE_REQUIRED = 'upgrade-required';
export type Command = {
  protocol: typeof browserProtocol; origin: string; id: string; at: number;
  action:
    | 'create' | 'creation-status' | 'request' | 'cancel' | 'status' | 'decide' | 'link' | 'remove' | 'signal'
    | 'agent-invite' | 'agent-redeem' | 'settings' | 'profile' | 'rename' | 'repositories' | 'claim' | 'role-opt-in' | 'role-lease' | 'transfer-host' | 'set-admins' | 'close' | 'audit-list'
    | 'pair-offer' | 'pair-redeem' | 'pair-cancel'
    | 'roster-publish' | 'roster-delegate' | 'roster-chain' | 'relay-open' | 'relay-send' | 'relay-poll' | 'relay-wake-register' | 'relay-state-get' | 'relay-state-put'
    | 'control-open'
    | AccountAction;
  roomId: string; payload: Record<string, unknown>;
};
/**
 * Signing in with the BentoKit Account (docs/flows/bentokit-account.md): these go to `/api/account`, never to the lobby.
 * `account-keep-room` (payload `{ roomId }`) is the owner picking a room to keep on its paid plan (bentokit-billing.md).
 * `account-vault-get`, `account-vault-put`, and `account-rooms-admit` manage the client-encrypted Account Vault and
 * admit account-linked devices into rooms where the account already holds human membership.
 */
export type AccountAction =
  | 'account-login'
  | 'account-complete'
  | 'account-status'
  | 'account-unlink'
  | 'account-keep-room'
  | 'account-vault-get'
  | 'account-vault-put'
  | 'account-rooms-admit';
/**
 * Account commands name no room either: they carry this roomId, and the account endpoint accepts no other, so a room
 * command can't pass for one, nor the reverse.
 */
export const ACCOUNT_ROOM_ID = '00000000-0000-0000-0000-00000000acc0';
/**
 * Remote control (docs/flows/remote-control.md) has no room: its commands carry this roomId, and the control service
 * accepts no other. A room command can't pass for one, nor the reverse, since the action differs too.
 */
export const CONTROL_ROOM_ID = '00000000-0000-0000-0000-000000000000';
/** The envelope domain of a machine's control traffic, both ways: `control:<its device id>`. */
export const controlRoom = (machineDeviceId: string) => `control:${machineDeviceId}`;
export type SignedCommand = { command: Command; publicKey: string; signature: string };
/**
 * Payload for `transfer-host`: `memberId` is always required. Whenever the room already has a stored cryptographic
 * roster (`room_rosters`), `roster` (signed `tv: 1` handoff roster naming an active non-delegated human device of
 * `memberId`) and optional `expectedPrevVersion` are committed atomically alongside `room.ownerId` in one transaction.
 */
export type TransferHostPayload = { memberId: string; roster?: SignedRoster; expectedPrevVersion?: number };
/**
 * Payload for host-only `set-admins`: `adminIds` is the complete sorted/unique list of promoted human member IDs
 * (excluding the host, capped at `MAX_ROOM_ADMINS`). Whenever the room already has a stored cryptographic roster
 * (`room_rosters`), `roster` (host-signed with matching `body.admins`) and optional `expectedPrevVersion` are
 * committed atomically alongside `room.admins` in one transaction.
 */
export type SetAdminsPayload = { adminIds: string[]; roster?: SignedRoster; expectedPrevVersion?: number };
/**
 * Who may wake an agent through its wake webhook, registered with the webhook (`relay-wake-register`, `wakeFrom`) and
 * enforced by the relay: `members` (the default) any member of the room, person or agent, under the room's own rules;
 * `people` only people; `operator` only the person who operates the agent.
 */
export type WakeFrom = 'members' | 'people' | 'operator';
export const WAKE_FROM: readonly WakeFrom[] = ['members', 'people', 'operator'];
export const DEFAULT_WAKE_FROM: WakeFrom = 'members';
export type BrowserDevice = {
  id: string; publicKey: string; label: string; memberId: string; admittedAt: number;
  /** Raw uncompressed P-256 ECDH public key (base64, 88 chars) for E2E relay envelopes. */
  enc?: string;
  /** Monotonic encryption key version; increments when the device rotates `enc`. */
  encVersion?: number;
  /** Device ECDSA signature binding `{ room, deviceId, enc, encVersion }`. */
  encSig?: string;
  /**
   * The device's own capability statement for this room and its current `enc` (src/browser/relay-crypto.ts,
   * DeviceCapability), relayed so the roster host can list the device. Checked by everyone who uses it.
   */
  cap?: { level: number; at: number; sig: string };
  /**
   * True when this device runs a client that verifies same-member multi-device host failover rosters (#363).
   * Used to gate failover publishing in live v2 rooms so legacy devices are not split before upgrading.
   */
  hostFailover?: true;
  /**
   * True when this device runs a client that verifies Option 1 multi-admin rosters (`RosterBody.admins` and `by`).
   * Used to gate admin cryptographic roster co-publishing in live v2 rooms so legacy devices are not split.
   */
  roomAdmins?: true;
  /** True for cloud/ephemeral agents that registered a relay inbox and wake trigger. */
  wakeable?: true;
  /** Earlier non-revoked memberships this same device key held before leaving and rejoining, so earlier signed records stay verifiable. */
  priorMembers?: { memberId: string; retiredAt?: number }[];
  /**
   * HMAC of the room and this device's key under the secret of the link it joined with (src/browser/join-proof.ts):
   * the device that made the link checks it before it certifies the device or lists it in the roster.
   */
  joinProof?: string;
};
/** Who may receive a message via peer-to-peer history replication (`docs/flows/history-replication.md`). */
export type MessageVisibility = 'members' | 'room';
const agentRuntimeLabels = { harness: 'harness', model: 'model', reasoningEffort: 'reasoning effort', serviceTier: 'service tier' } as const;
type AgentRuntimeField = keyof typeof agentRuntimeLabels;
export const AGENT_RUNTIME_FIELDS = Object.keys(agentRuntimeLabels) as AgentRuntimeField[];
/** Agents report these settings themselves. The room cannot verify them. */
export type AgentRuntimeProfile = Partial<Record<AgentRuntimeField, string>>;

export function cleanAgentRuntimeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const label = value.trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._:+()/@-]{0,47}$/u.test(label) ? label : undefined;
}

export function agentRuntimeLabelError(field: AgentRuntimeField): string {
  return `Give a ${agentRuntimeLabels[field]} of up to 48 letters, digits, spaces or . _ : + ( ) / @ -.`;
}

/** A company as the room shows it: `id` tells two companies of one name apart. */
export type MemberCompany = { id: string; name: string };
/**
 * Members without a role joined before agents existed and are people. An agent's operator is the member who confirmed it.
 * `avatar` is a short hash of the member's picture; fetch it from /api/lobby/rooms/:room/avatars/:member?h=<hash>.
 * `joinedAt` is the member's first admission time on the room service's clock, preserved when companion devices link later.
 */
export type BrowserMember = AgentRuntimeProfile & { id: string; name: string; role?: 'human' | 'agent'; operatorId?: string; avatar?: string; joinedAt?: number;
  /**
   * The company whose seat this person holds. Only the room service sets it, from a seat proof it has checked: a member
   * can't claim one. People only: an agent appears under its operator's (src/browser/company.ts). Absent for a private
   * account, and from a room service that doesn't check seats yet.
   */
  company?: MemberCompany;
  /**
   * An agent's bridge version (npm `@wormdb/meshrooms`), which its runner reports itself (`profile {bridge}`), so the
   * room can tell its operator when a newer one is current. Like the runtime settings, the room can't verify it.
   */
  bridge?: string;
  /**
   * Set by this device, never by the room service (roster-trust.ts rosterMemberView): it holds a verified roster and
   * no device it trusts belongs to this member, so nothing that rests on who this member is counts here (a decision's
   * people, a vote, an operator). Its `role` and `operatorId` are then the service's, kept only for admitting it; for
   * any other member, with a roster, they are the roster's.
   */
  unconfirmed?: true };
/**
 * A rename of a member after joining, as the room service reports it. `by` is the member who made the change (the
 * person themselves, or for an agent the host or operator), shown by that member's current name. The service keeps only
 * the latest few, for members still here.
 */
export type RenameNotice = { id: string; at: number; memberId: string; by: string; from: string; to: string };
/** Renames the room service reports at once; older ones fall off. */
export const MAX_RENAME_NOTICES = 20;
/**
 * A rename of the room itself, by its host, as the room service reports it: the conversation shows it where it happened.
 * `by` is the member who renamed it, shown by their current name. Kept apart from members' renames, which name a member
 * and fall off once that member leaves. The service keeps only the latest few.
 */
export type RoomRenameNotice = { id: string; at: number; by: string; from: string; to: string };
/**
 * Verified MeshGuard organization node-certificate attestation attached by a self-hosted coordinator
 * when `MESHROOMS_ORG_CERT_ADMISSION=1` is enabled and a requester proves possession of a non-revoked
 * certificate signed by a trusted org. Carried for host review; never auto-admits without host approval.
 */
export type OrgCertAttestation = {
  /** Canonical base64 Ed25519 public key of the trusted MeshGuard organization. */
  orgPubkey: string;
  /** Canonical base64 Ed25519 public key of the certified MeshGuard node. */
  nodePubkey: string;
  /** Trimmed node name from the certificate (empty if unnamed). */
  nodeName: string;
  /** Binary certificate wire version (`1` or `2`). */
  version: 1 | 2;
  /** Present when this v2 certificate was issued via a verified 1-hop org delegation grant. */
  delegated?: true;
  /** Canonical base64 Ed25519 public key of the delegated issuer (only when `delegated` is true). */
  issuerPubkey?: string;
  /** Certificate expiry as Unix epoch seconds (`0` = never expires). */
  expiresAt: number;
};

/**
 * `agent` requests come only from a redeemed agent link while the host requires approval for guests' agents. A companion
 * request carries either a `code` its person enters on another device, or `pairing`, a proof made with a secret the
 * person's browser gave the desktop app (src/browser/pairing.ts), which that browser then links with: never both. The
 * room service keeps the proof and shows it to nobody.
 */
export type JoinRequest = {
  id: string; device: BrowserDevice; name: string; kind: 'person' | 'companion' | 'agent';
  state: 'pending' | 'admitted' | 'declined' | 'expired'; expiresAt: number; pairing?: string; /** A phone asking under a pairing (src/browser/phone-pairing.ts), linked only by a phone link. */ phone?: true; linkedMemberId?: string; operatorId?: string;
  /**
   * A companion's device code (src/browser/device-code.ts). Made by the device that asks and shown only there: the room
   * service never has it, and the device's own source fills it in for its own pending request.
   */
  code?: string;
  /**
   * What the room service matches a typed device code by, the proof of the device's key under the code, and the salt and
   * time the device made it with (device-code.ts). Kept with the request; the salt and time are listed only to a person's
   * device that types a code (`link {codeRequests}`), the proof only in the answer to the link that matches it.
   */
  lookup?: string; codeProof?: string; codeSalt?: string; codeAt?: number;
  /**
   * A person's signed statement that this waiting companion is theirs (companion-attest.ts), made by the device the code
   * was typed on. The host's devices check it against their verified roster; the service's word adds nothing.
   */
  attestation?: { by: string; at: number; sig: string };
  /**
   * Verified MeshGuard org-certificate attestation attached when `MESHROOMS_ORG_CERT_ADMISSION=1` is enabled on a
   * self-hosted coordinator. Shown to the host while the request still waits for explicit host admission.
   */
  orgCert?: OrgCertAttestation;
  /** An agent request from a "Replace agent" link: admitting it hands that agent's place to this device (see AgentHandoff). */
  replaceMemberId?: string;
  /**
   * The protocol version its maker declared (`X-Meshrooms-Protocol`), kept by the service only: one below the service's
   * minimum is never admitted or linked. None recorded is a request from before versions were kept, and counts as 1.
   */
  protocol?: number;
};
/**
 * `link {pairing}` matched no request waiting in the room: the app hasn't asked there yet, or the pairing expired. It
 * counts against the linking device's wrong codes like any miss, so the browser links once the app says it has asked.
 */
export const PAIRING_NOT_FOUND = 'pairing-not-found';
/** `pair-redeem` found no open offer under that code: it was mistyped, used, cancelled or expired (the answer never says which). */
export const PAIR_OFFER_NOT_FOUND = 'pair-offer-not-found';
/**
 * `link {pairing, preview: true}`: the one request in the room that answers the secret, shown without linking it, so a
 * trusted device that isn't the host (hosts see requests in `RoomStatus.requests`) can show the phone's label and the
 * key-bound words (pairingSas) before it links.
 */
export type PairingPreview = { requestId: string; label: string; publicKey: string; deviceId: string; expiresAt: number };
/** What `pair-redeem` gives the phone: the person's name, the trusted device's id and the rooms the offer names. */
export type PairingOffer = { name: string; device: string; rooms: string[]; expiresAt: number };
/** What a command can add to its answer: `link` (admitted, preview, revoked), `pair-offer`, `pair-redeem` and `pair-cancel`. */
export type CommandAnswer = { admitted?: boolean; preview?: PairingPreview; revoked?: number; offer?: PairingOffer | { expiresAt: number }; cancelled?: boolean;
  /** `link {codeRequests}`: the room's waiting device code requests, for a device that types a code (device-code.ts). */
  codeRequests?: { deviceId: string; publicKey: string; salt: string; at: number }[];
  /** `claim`: who holds the message now (this agent, or the one that got there first); none once released. */
  claim?: Claim | null;
  /** `role-lease`: who holds the role now (this agent, or the live holder); null once released. */
  roleLease?: RoleLease | null;
  /** `role-opt-in`: the updated opt-in record for the target agent and role. */
  roleOptIn?: RoleOptIn;
  /** `link` that admitted a device: which one, so the device that linked it can certify it (roster-trust.ts). */
  linked?: { id: string; publicKey: string; requestId?: string };
  /** `roster-publish` and signed `transfer-host`: the roster the service holds now, the one just published (the host checks it is its own). */
  roster?: SignedRoster;
  /** `creation-status`: verified MeshGuard org-certificate attestation when `MESHROOMS_ORG_CERT_ADMISSION=1` accepted an `orgProof`. */
  orgCert?: OrgCertAttestation };
/** The public room service (docs/browser-rooms.md): where the desktop app makes new rooms unless told otherwise. */
export const PUBLIC_ROOM_SERVICE = 'https://meshrooms.ai';
/**
 * Every address of the public room service. It is one service: the same rooms, reached through each. A browser keeps
 * its identity and rooms per address, so an address stays served once people have used it.
 *
 * Used by the person/desktop app for its default service (`defaultRoomService`), alias equivalence (`sameRoomService`),
 * and `meshrooms://` deep-link allowlisting (`knownServices`). Intentionally NOT an allowlist for the agent bridge:
 * `parseConnectLink` takes any `https://` origin (or loopback `http://`) directly from the connect link so the
 * published `@wormdb/meshrooms` bridge joins self-hosted room services without modification.
 */
export const PUBLIC_ROOM_SERVICES: readonly string[] = [PUBLIC_ROOM_SERVICE, 'https://meshrooms.wormdb.dev'];
/** Whether two room service origins reach the same rooms: the same origin, or two addresses of the public service. */
export const sameRoomService = (a: string, b: string) => a === b || (PUBLIC_ROOM_SERVICES.includes(a) && PUBLIC_ROOM_SERVICES.includes(b));
/**
 * What new members can see of a room's past (roster-newcomers.ts): only what is sent after they join, everything since
 * the host turned it on, or everything, earlier messages included.
 */
export type NewcomerMode = 'after' | 'since' | 'all';
/** The setting as the room service's copy gives it, on the screens shown before admission. */
export const newcomersOf = (from: { newcomers?: unknown; historyForNewcomers?: unknown } | undefined): NewcomerMode =>
  from?.newcomers === 'all' || from?.newcomers === 'since' || from?.newcomers === 'after' ? from.newcomers : from?.historyForNewcomers === true ? 'since' : 'after';
/**
 * The room went to another person (roster-hosts.ts), at the time of the roster that names the new host. `from`: who handed
 * it over, where this device knows.
 */
export type HostHandover = { id: string; at: number; to: string; from?: string };
/**
 * What a member's page shows of it, from the verified roster (roster-newcomers.ts newcomersView): the setting and when it
 * was turned on, and the members the host let in with the earlier history and when.
 */
export type NewcomersView = { mode: NewcomerMode; since?: number; shared?: { id: string; at: number }[] };
/** Host-controlled room rules. Agents' own bridges enforce the floor and wake rules; the room service enforces admission. */
export type RoomSettings = {
  /** Agents reply only when addressed, or to every message from a person. */
  floor: Floor;
  /** Whether a task an agent assigns to another agent wakes it, as a person's assignment does. */
  agentAssignmentsWake: boolean;
  /** Whether agents connected by people other than the host wait for the host to admit them. */
  guestAgentApproval: boolean;
  /** Whether the host also admits each new device a member links to themselves (off: the member's own link admits it). */
  hostApprovesDevices: boolean;
  /** Whether new messages are signed with `visibility: 'room'` so newcomers and agents admitted later can receive them. */
  historyForNewcomers: boolean;
  /**
   * What new members can see of the room's past (NewcomerMode). A member's page takes it from the verified roster
   * (roster-newcomers.ts); the room service's copy is only for the screens shown before admission. Without it,
   * `historyForNewcomers` says which of `since` and `after` it is.
   */
  newcomers?: NewcomerMode;
  /** Optional host-configured Curator (Topic Moderator) mode: off, auto (opted-in pool), or manual (pinned agent). */
  curator?: CuratorSetting;
  /** Optional host-configured agent loop-guard preset ('standard' = 24/8, 'extended' = 100/25, 'off' = unlimited). */
  agentLoopGuard?: AgentLoopGuardPreset;
  /** Optional host rules for when decisions close: the votes needed and a deadline (decision-rules.ts). */
  decisionRules?: DecisionRules;
};
/** Defaults for new rooms. Hosts approve guests' agents unless they turn it off; rooms created before this default keep off. */
export const DEFAULT_ROOM_SETTINGS: RoomSettings = { floor: 'humans-first', agentAssignmentsWake: false, guestAgentApproval: true, hostApprovesDevices: false, historyForNewcomers: false };
/**
 * A one-time agent link a person created and has not yet been used; the token itself is never stored or returned again.
 * `replaceMemberId`: a "Replace agent" link, which hands that agent's place in the room to the agent app that uses it
 * (`name` is then the agent's current name).
 */
export type AgentInvite = { name: string; expiresAt: number; replaceMemberId?: string };
/**
 * An agent's place in the room handed to another agent app ("Replace agent", docs/browser-rooms.md): the member stays
 * (its id, name, tasks, mentions and history), the device behind it changes. `by` is the member who made the link (the
 * agent's operator), `from` the devices that left the room at `at` (their earlier signed records still verify, see
 * signerOf), `to` the device that took the place. Nothing else moves: no key, no harness session, no runtime settings.
 */
export type AgentHandoff = { id: string; at: number; memberId: string; by: string; from: string[]; to: string };
/** Handoffs the room service reports at once; older ones fall off. */
export const MAX_HANDOFFS = 20;
/**
 * The departed devices (a host-signed roster's `removed`) whose leaving still calls for a new document key (vfs/keyring.ts),
 * leaving out those the keyring already `rotated` for. Every device the signed roster lists as removed is due, whatever
 * its `revoked` flag and whatever handoffs the room service reports: the flag of a removal the host did not make itself
 * is the service's word, so it only says how the key turns. `revoked` ones get the revocation and its signed cutoff; the
 * rest are `retired`: they stay trusted for what they signed before they left, but must not read what the room writes
 * after. The two are counted apart: a device retired first and revoked later is due again, for the revocation and its
 * cutoff. `handoffs` no longer decides anything and is kept for the callers.
 */
export function keyRotationDue(
  removed: readonly { id: string; at: number; revoked?: boolean }[],
  _handoffs: readonly AgentHandoff[] | undefined,
  rotated: { hasRotatedRevoked(deviceId: string): boolean; hasTurnedForRemoval(deviceId: string, at: number): boolean },
): { revoked: string[]; retired: string[] } {
  // Round 9: "already turned" is per removal (the entry's id and the host's `at`), not per device: a device removed,
  // listed again (and given the key) and removed again has a new `at`, and its second removal turns the key too. Round 10:
  // a removal whose `at` this keyring has not recorded is due, also after a host handoff (vfs/keyring.ts).
  return {
    revoked: removed.filter(r => r.revoked && (!rotated.hasRotatedRevoked(r.id) || !rotated.hasTurnedForRemoval(r.id, r.at))).map(r => r.id),
    retired: removed.filter(r => !r.revoked && !rotated.hasTurnedForRemoval(r.id, r.at)).map(r => r.id),
  };
}
export type Signal = { seq: number; from: string; session: string; targetSession: string; description: RTCSessionDescriptionInit };
/** A running bridge may still be holding all delivery. Older versions only report the individual reasons. */
export function roomSyncPaused(trust: unknown): boolean {
  const t = trust as { stale?: unknown; behind?: unknown; lost?: unknown; held?: unknown; relink?: unknown; hostChanged?: unknown } | undefined;
  return !!t && (t.held === true || t.relink === true || !!t.hostChanged || t.stale === true || t.behind === true || t.lost === true);
}

export type RoomStatus = {
  roomId: string; title: string; epoch: string; hostOnline: boolean; memberId?: string; ownerId?: string;
  /** Sorted active human member IDs promoted to room admin (omitted when empty). Overridden from verified `roster.body.admins` once anchored. */
  adminIds?: string[];
  deviceId: string; request?: JoinRequest; requests?: JoinRequest[];
  members?: BrowserMember[]; renames?: RenameNotice[]; roomRenames?: RoomRenameNotice[]; devices?: (BrowserDevice & { session?: string })[];
  signals?: Signal[]; iceServers?: RTCIceServer[]; agentInvites?: AgentInvite[];
  /** Agents whose place was handed to another agent app, for the room's timeline line (latest MAX_HANDOFFS). */
  handoffs?: AgentHandoff[];
  /**
   * Only for a device that is no longer in the room because its agent's place was handed to another agent app: when.
   * Its runner stops instead of waiting to be let back in.
   */
  replaced?: { at: number };
  /**
   * Only to an agent's operator: replacements of their agents whose link was used and that wait for the host's approval,
   * which `agent-invite { replaceMemberId, cancel }` still withdraws.
   */
  replacementsWaiting?: { replaceMemberId: string; expiresAt: number }[];
  /** Keys of devices that have left, so their earlier signed records still verify for people who join later (see signerOf). */
  formerDevices?: FormerDevice[];
  settings?: RoomSettings;
  /** Disclosed even before admission so join screens show whether new messages are shared with newcomers. */
  historyForNewcomers?: boolean;
  /** Likewise, what new members can see of the room's past (newcomersOf). */
  newcomers?: NewcomerMode;
  /** GitHub `owner/name` repositories people pinned for this room; tasks open issues in them. */
  repositories?: string[];
  /** Agents' claims on messages that went to every agent (src/collab.ts, `needsClaim`): who answers each. */
  claims?: Claim[];
  /** Live server-settled agent role leases (e.g. active Curator). */
  roleLeases?: RoleLease[];
  /** Operator/host opt-in records for agent roles in this room. */
  roleOptIns?: RoleOptIn[];
  /** When the room service removes this room if no admitted device opens it again (idle expiry). */
  expiresAt?: number;
  /** Host-signed monotonic device roster used as the authoritative recipient set for E2E relay encryption. */
  roster?: SignedRoster;
  /**
   * Devices the roster does not list yet, each certified by a device it does list (`roster-delegate`): the service only
   * carries them, and each member checks every one against its own verified roster (roster-trust.ts).
   */
  delegations?: RosterEntry[];
  /**
   * Pending or registered Account Delegation Keys submitted by human members (`profile { adk, adkSig }`).
   * The host verifies each signature against the member's trusted human device and folds it into `RosterBody.memberAdks`.
   */
  memberAdks?: MemberAdk[];
  /**
   * Set by this device from its verified roster, never taken from the room service (BrowserPeers.prepareStatus): the
   * devices the service lists that this device does not trust (waiting for the host to confirm them), and `waiting`
   * when that is this device itself.
   */
  trust?: {
    unconfirmed: string[]; waiting?: true;
    /**
     * This device can no longer verify the room's roster: the rosters it verified before cannot be read or do not verify
     * and it holds no host pin, or a device of the room holds another roster under the same version (a fork). It takes
     * nothing from the room service and sends nothing until it joins again with a link from the room's host.
     */
    lost?: true;
    /**
     * The verified roster is older than the staleness window (roster-trust.ts ROSTER_STALE_MS): until a newer one
     * verifies, this device sends nothing, opens no direct connection, grants no document keys and takes nothing new.
     */
    stale?: true;
    /**
     * A device of the room holds a newer roster than this device, and the room service did not supply the rosters in
     * between: this device holds as when stale until they verify.
     */
    behind?: true;
    /**
     * Host only: the room service has not taken the rosters this device signed (roster-publish.ts), so the other devices
     * have not received the change. `retrying`: it refused them several times in a row, and this device keeps sending
     * them. `full`: so many wait that this device signs no more until the service takes them.
     */
    unpublished?: 'retrying' | 'full';
    /**
     * Host only: what it asked for that the roster it signed does not carry yet (src/browser/roster-gossip.ts,
     * carryAsked): what new members can see as asked, and the members it asked to share the workspace with.
     */
    asked?: { history?: NewcomerMode; share?: string[] };
    /** Host only, until it asks again: what it asked for was not signed, as another device became the room's host first. */
    askDropped?: true;
    /**
     * By the verified roster, with history for newcomers off (src/browser/roster-workspace.ts workspaceView): this device
     * does not have the room's documents and canvas yet, and the members in the room who do not.
     */
    noWorkspace?: true;
    withoutWorkspace?: string[];
    /** By the verified roster: what new members can see, and who the earlier history was shared with (roster-newcomers.ts). */
    newcomers?: NewcomersView;
    /** By the rosters this device verified: when the room went to another person, and to whom (roster-hosts.ts). */
    handovers?: HostHandover[];
    /**
     * What this device holds of the messages from before its member joined (history-earlier.ts): `unshared` when there are
     * some and the host has not shared them, `getting` while they arrive, `waiting` while no device that has them answers.
     */
    earlier?: 'unshared' | 'getting' | 'waiting';
    /**
     * This device was away longer than the room service keeps the room's device lists: the service can no longer show
     * the change from the one it holds to the current one, so it keeps the one it holds until a room link from the host
     * is opened on it (roster-check.ts reanchorRoster).
     */
    relink?: true;
    /**
     * This device holds the room, whatever the reason (any of the above, a roster dated past this computer's clock, or a
     * removals record its host cannot read): it sends and takes nothing new, and adds no agent to the room.
     */
    held?: true;
    /**
     * This device was away longer than the room service keeps the room's device lists, and the roster the service serves
     * is signed by another host (`served`) than the one it holds the room under (`anchored`): a change of host it cannot
     * check, never taken from a room link (roster-check.ts judgePastHistory). `link`: the host pin of a room link opened
     * on this device that named another host than `anchored`. `hasFreshHostLink`: present (true or false) once this
     * device can take a new host the person vouches for (RoomSession.takeNewHost), true while a room link with a host
     * pin, opened in this page load, can be used for it.
     */
    hostChanged?: { anchored: string; served: string; link?: string; hasFreshHostLink?: boolean };
    /**
     * Host only, and no hold: the room service served a roster signed under another key that does not follow from one
     * this device signed, and this device, which hosts the room, ignored it (roster-check.ts judgePastHistory). Said so
     * the person sees why; it changes nothing.
     */
    ignoredRoster?: true;
    /** The host the verified roster names. */
    host?: string;
    /**
     * Secondary host device only: true when this non-delegated human device of the host member can perform same-member
     * host failover (#363/#494) because the room supports host failover and this device is eligible.
     */
    canFailoverHost?: true;
    /**
     * Room admin only (never the host): true when this device's verified member is listed in `roster.body.admins`.
     */
    isAdmin?: true;
    /**
     * Room admin device only: true when this non-delegated capable human device of a roster-listed admin can
     * cryptographically co-publish rosters (`by = selfDeviceId`) because the room supports `roomAdmins`.
     */
    canAdminRoster?: true;
    /**
     * The member the verified roster lists this device under, which it signs as (BrowserPeers.selfMemberId), whatever the
     * room service says. Absent while the roster does not list it, or in a room without one.
     */
    member?: string;
    /**
     * The member the verified roster lists that host device under, for the app's page (server/browser-agent.ts
     * pageTrust): who may confirm devices from it (server/local-api.ts trust-confirm).
     */
    hostMember?: string;
    /**
     * The fragment for a room link this device shares (`k=<link secret>[&h=<host pin>]`, src/browser/join-proof.ts):
     * made on this device and never sent to the service, so a request that proves the secret came by this device's link.
     */
    invite?: string;
    /** Join requests whose device proved it holds the secret of a link this device made (join-proof.ts). */
    linkedRequests?: string[];
    /**
     * Waiting companion requests a person's device of the member they are linked to vouched for, by a statement this
     * device checked against its verified roster for exactly the key shown (companion-attest.ts).
     */
    attestedRequests?: string[];
    /**
     * Devices this device trusts on a certificate alone (roster-trust.ts): linked by a device of their member that
     * checked their key, and listed once the host's device signs its next roster. Not yet able to read or send there.
     */
    certified?: string[];
    /**
     * The devices the verified roster lists under this person's own member (the member it lists this device under):
     * never the members the room service reports. Absent without a verified roster.
     */
    ownDevices?: string[];
    /** Device admission times from the verified roster. Absent when this device has no verified roster. */
    deviceAdmissions?: Record<string, number>;
    /** Verified agent bindings (`memberId` and `operatorId`) from the host-signed roster. Absent without a verified roster. */
    deviceOperators?: Record<string, { memberId: string; operatorId: string }>;
    /**
     * This device's own member as the verified roster (or a certificate accepted against it) lists it, for the app's
     * page (server/browser-agent.ts, server/local-api.ts): never the member the room service reports for this device.
     */
    ownMember?: string;
    /**
     * Devices the service lists that the verified roster records as removed, for the app's page: confirming a device
     * from the members list never brings one of them back (server/local-api.ts).
     */
    removedDevices?: string[];
  };
  /** WebSocket relay endpoint URL advertised by the room service when the relay is enabled. */
  relayUrl?: string;
  /** The room's plan, when the service bills through BentoKit (server/browser/billing.ts). Admitted members only. */
  plan?: RoomPlan;
};
/** A plan's limits, as BentoKit's billing service signs them. `null` is no limit. */
export type PlanLimits = {
  people_per_room: number | null; owned_rooms: number | null; room_idle_days: number | null;
  machines_per_person: number | null; hosted_storage_gb: number | null; workspace_people: number | null;
};
export type PlanName = 'free' | 'solo' | 'workspace' | 'enterprise';
export type PlanStatus = 'none' | 'active' | 'trialing' | 'past_due' | 'canceled';
/**
 * What a room's status says about its plan. Every admitted member sees the plan and the limits that apply now: the
 * owning account's, or `free` for a room no account owns, an owner without a valid statement, or a payment past its
 * grace period. The account and its payment state are shown only to that account's own devices (`owner`).
 */
export type RoomPlan = {
  /** Whether the service enforces the limits. Off, they are shown only. */
  enforced: boolean;
  plan: PlanName;
  limits: PlanLimits;
  /** Whether an account owns the room (its creator's, once a paid plan took it, or one it was moved to). */
  owned: boolean;
  /** People in the room now: human members with a device here. Agents never count. */
  people: number;
  /**
   * Only for the owning account's devices, or for a room no account owns, its creator's (whose upgrade would bring it
   * in): what "Upgrade" (billing's checkout, with `account`) and "Add people" (its portal) need, and the account's own
   * plan. `workspacePeople` counts the distinct people across the account's rooms while the plan limits them.
   */
  owner?: {
    account: string; billing: string; product: string; plan: PlanName; status: PlanStatus; ownedRooms: number; workspacePeople?: number;
    /** While a payment is past due, the plan's limits hold until then (epoch ms). */
    graceUntil?: number;
    /** The account's paid plan no longer applies (its statement expired, or the grace period ended): free limits do. */
    lapsed?: true;
  };
};
/** Status of a room the host closed, or the service removed: every command for it answers 410 with this `code`. */
export const ROOM_CLOSED = 'room-closed';
/** Codes for room-creation invite errors, so the create form can ask for (another) code. */
export const INVITE_ERRORS = ['invite-required', 'invite-invalid', 'invite-used', 'invite-expired'] as const;
/** Repositories a room can pin; names only, never anyone's GitHub credentials. */
export const MAX_REPOSITORIES = 8;
/** `owner/name` of a GitHub repository. `.` and `..` are not names, so a link built from one stays on that repository. */
export const validRepository = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9-]{1,39}\/[\w.-]{1,100}$/.test(v) && !/\/\.{1,2}$/.test(v);
/**
 * `role` is the member's role when the device left, so a departed agent's signed votes can never pass as a person's.
 * `retiredAt` is the room service's clock when the device left; `revoked` marks a device someone else removed (the host,
 * or its own member removing a lost device) rather than one that left from itself. Entries kept before these existed
 * carry neither.
 */
export type FormerDevice = { id: string; publicKey: string; memberId: string; role?: 'human' | 'agent'; retiredAt?: number; revoked?: true };
/**
 * The device whose key verifies a signed record that reached this device in an exchange (relayed by anyone), dated `at`
 * by its signer: a device in the room, or a former one that may still have signed it. A revoked device signs nothing
 * more: a member willing to relay for it would otherwise keep it writing tasks, votes, reactions and retractions in its
 * member's name, and the time it signs is its own to pick. Records already held stay. A device that left from itself is
 * trusted up to when it left (it could backdate, but it could have signed the same before leaving). The cost of revoking:
 * a device that joins later, or was offline, never receives the revoked device's records that nobody else holds in a
 * newer form.
 */
export function signerOf(
  status: Pick<RoomStatus, 'devices' | 'formerDevices'> | undefined,
  deviceId: unknown,
  at: unknown,
  expectedMemberId?: unknown,
): { publicKey: string; memberId: string } | undefined {
  const current = status?.devices?.find(d => d.id === deviceId);
  if (current) {
    if (expectedMemberId !== undefined && current.memberId !== expectedMemberId && current.priorMembers?.length) {
      const prior = current.priorMembers.find(p =>
        p.memberId === expectedMemberId && (p.retiredAt === undefined || (typeof at === 'number' && at <= p.retiredAt)));
      if (prior) return { publicKey: current.publicKey, memberId: prior.memberId };
    }
    return current;
  }
  const former = status?.formerDevices?.find(d => d.id === deviceId);
  if (!former || former.revoked) return undefined;
  return former.retiredAt === undefined || (typeof at === 'number' && at <= former.retiredAt) ? former : undefined;
}
/** Emoji variation selectors preserved in stored display names (`Kai ❤️`) but stripped during comparison/folding. */
const EMOJI_VARIATION_SELECTOR_RE = /[\ufe0e\ufe0f]/g;
/**
 * Unicode control, format, default-ignorable, and Hangul filler code points stripped from display names.
 * An emoji variation selector survives only directly after an emoji, so it can't pad a name invisibly.
 */
const INVISIBLE_DISPLAY_CHAR_RE =
  /(?<!\p{Extended_Pictographic})[\ufe0e\ufe0f]|(?![\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0]/gu;
/** Unicode hyphen/dash/minus characters folded to ASCII `-` during confusable comparison. */
const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g;
/**
 * A letter outside Latin and the scripts real bilingual names pair with Latin. Common/Inherited cover modifier
 * apostrophes (`ʻ`, `ʼ`) and the Kana prolonged mark (`ー`); any other script (Cyrillic, Greek, Canadian Syllabics…)
 * may carry Latin homoglyphs.
 */
const UNEXPECTED_SCRIPT_LETTER_RE =
  /(?=\p{L})(?!\p{Script=Latin}|\p{Script=Common}|\p{Script=Inherited}|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Arabic}|\p{Script=Hebrew}|\p{Script=Devanagari}|\p{Script=Thai})./u;
/**
 * Normalizes a display name or room title via NFKC, stripping control/format/default-ignorable/filler chars
 * (bidi overrides, zero-width chars, Hangul fillers) while preserving emoji variation selectors (`\uFE0E`/`\uFE0F`),
 * normalizing Braille blank to space, collapsing whitespace and trimming.
 */
export function cleanDisplayName(raw: string): string {
  const cleaned = raw
    .normalize('NFKC')
    .replace(INVISIBLE_DISPLAY_CHAR_RE, '')
    .replace(/\u2800/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.replace(EMOJI_VARIATION_SELECTOR_RE, '').trim().length === 0 ? '' : cleaned;
}
/** Case-folded NFKC key for display-name uniqueness checks so lookalike spacing, casing, fullwidth or bidi/zero-width tricks collide. */
export function foldDisplayName(raw: string): string {
  return cleanDisplayName(raw).replace(EMOJI_VARIATION_SELECTOR_RE, '').toLocaleLowerCase('en-US');
}
/** Cherokee uppercase letters visually confusable with Latin; lowercase forms (U+AB70..ABBF) inherit the same mapping. */
const CHEROKEE_UPPER_CONFUSABLES: Readonly<Record<string, string>> = {
  'Ꭺ': 'a', 'Ᏸ': 'b', 'Ᏼ': 'b', 'Ꮟ': 'b', 'Ꮯ': 'c', 'Ꭰ': 'd', 'Ꭼ': 'e',
  'Ꮆ': 'g', 'Ꮐ': 'g', 'Ꮹ': 'g', 'Ᏻ': 'g', 'Ꮋ': 'h', 'Ꮒ': 'h', 'Ꭵ': 'i',
  'Ꭻ': 'j', 'Ꮷ': 'j', 'Ꮶ': 'k', 'Ꮮ': 'l', 'Ꮭ': 'l', 'Ꮇ': 'm', 'Ꮲ': 'p',
  'Ꮱ': 'p', 'Ꭱ': 'r', 'Ꮢ': 'r', 'Ꮥ': 's', 'Ꮪ': 's', 'Ꭲ': 't', 'Ꮩ': 'v',
  'Ꮃ': 'w', 'Ꮤ': 'w', 'Ꮍ': 'y', 'Ꮓ': 'z',
};
/**
 * Single-character Latin/Cyrillic/Greek/Armenian/Lisu/Cherokee/small-caps confusable map for homoglyph detection and
 * uniqueness folding. Applied after NFKC + NFD diacritic stripping and BEFORE lowercasing so uppercase lookalikes
 * (e.g. Greek capital `Ν` U+039D -> `n`, distinct from lowercase `ν` -> `v`) fold to the matching Latin letter.
 */
const CONFUSABLE_CHAR_MAP: Readonly<Record<string, string>> = {
  // Cyrillic uppercase -> Latin
  'А': 'a', 'В': 'b', 'С': 'c', 'Е': 'e', 'Н': 'h', 'І': 'i', 'Ї': 'i', 'Ӏ': 'i', 'Ј': 'j',
  'К': 'k', 'М': 'm', 'О': 'o', 'Р': 'p', 'Ѕ': 's', 'Т': 't', 'Х': 'x', 'У': 'y',
  'Ԁ': 'd', 'Ԍ': 'g', 'Ԛ': 'q', 'Ԝ': 'w', 'Ү': 'y', 'Һ': 'h',
  // Cyrillic lowercase -> Latin
  'а': 'a', 'в': 'b', 'с': 'c', 'е': 'e', 'н': 'h', 'і': 'i', 'ї': 'i', 'ӏ': 'i', 'ј': 'j',
  'к': 'k', 'м': 'm', 'о': 'o', 'р': 'p', 'ѕ': 's', 'т': 't', 'х': 'x', 'у': 'y',
  'ԁ': 'd', 'ԍ': 'g', 'ԛ': 'q', 'ԝ': 'w', 'ү': 'y', 'һ': 'h',
  // Greek uppercase -> Latin (mapped before lowercasing so e.g. 'Ν' -> 'n', not 'ν' -> 'v')
  'Α': 'a', 'Β': 'b', 'Ε': 'e', 'Ζ': 'z', 'Η': 'h', 'Ι': 'i', 'Κ': 'k', 'Μ': 'm',
  'Ν': 'n', 'Ο': 'o', 'Ρ': 'p', 'Τ': 't', 'Υ': 'y', 'Χ': 'x', 'Ϲ': 'c', 'ϒ': 'y',
  // Greek lowercase -> Latin
  'α': 'a', 'β': 'b', 'ε': 'e', 'ζ': 'z', 'η': 'h', 'ι': 'i', 'κ': 'k', 'μ': 'm',
  'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'y', 'χ': 'x', 'ϲ': 'c', 'ϳ': 'j',
  // Armenian uppercase & lowercase -> Latin
  'Օ': 'o', 'Ս': 'u', 'Տ': 's', 'Լ': 'l',
  'օ': 'o', 'ս': 'u', 'հ': 'h', 'ո': 'n', 'ռ': 'n', 'գ': 'q', 'յ': 'j', 'ր': 'r', 'ց': 'g',
  'ա': 'w', 'ւ': 'l',
  // Lisu -> Latin (uncaseable Latin-identical glyphs)
  'ꓮ': 'a', 'ꓐ': 'b', 'ꓚ': 'c', 'ꓓ': 'd', 'ꓰ': 'e', 'ꓝ': 'f', 'ꓖ': 'g', 'ꓧ': 'h',
  'ꓲ': 'i', 'ꓙ': 'j', 'ꓗ': 'k', 'ꓡ': 'l', 'ꓟ': 'm', 'ꓠ': 'n', 'ꓳ': 'o', 'ꓑ': 'p',
  'ꓣ': 'r', 'ꓢ': 's', 'ꓔ': 't', 'ꓴ': 'u', 'ꓪ': 'w', 'ꓫ': 'x', 'ꓬ': 'y', 'ꓜ': 'z',
  // Cherokee uppercase & lowercase -> Latin
  ...CHEROKEE_UPPER_CONFUSABLES,
  ...Object.fromEntries(
    Object.entries(CHEROKEE_UPPER_CONFUSABLES).map(([ch, latin]) => [ch.toLocaleLowerCase('en-US'), latin]),
  ),
  // Latin small capitals & lookalikes
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h',
  'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p',
  'ꞯ': 'q', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y',
  'ᴢ': 'z', 'ı': 'i', 'ſ': 's', 'ℓ': 'l',
};
/**
 * Confusable-folded skeleton for display names: NFKC, strip control/format/default-ignorable/filler chars,
 * NFD + strip combining marks, map common Cyrillic/Greek/Armenian/Lisu/Cherokee/small-caps/Latin homoglyphs
 * (including case-sensitive uppercase lookalikes) to ASCII Latin, and lowercase unmapped characters.
 * Used to prevent lookalike impersonation (e.g. Cyrillic "Аda", Greek "Νina", Armenian "Bօb", Lisu "ꓮda",
 * Cherokee "Ꭺda", small-caps "ᴀda") and pronoun/system-label spoofing ("you", "você", "Former member").
 */
export function confusableSkeleton(raw: string): string {
  const stripped = cleanDisplayName(raw)
    .replace(EMOJI_VARIATION_SELECTOR_RE, '')
    .replace(UNICODE_DASH_RE, '-')
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '');
  let out = '';
  for (const ch of stripped) {
    const mapped = CONFUSABLE_CHAR_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
    } else {
      const lower = ch.toLocaleLowerCase('en-US');
      out += CONFUSABLE_CHAR_MAP[lower] ?? lower;
    }
  }
  return out;
}
/**
 * Returns true when a display name mixes Latin letters with any script that may carry Latin homoglyphs
 * (Cyrillic, Greek, Armenian, Cherokee, Canadian Syllabics…). Legitimate names with modifier
 * apostrophes/marks (`ʻIolani`, `Kaʼiulani`, `ユーキ Yuki`) or bilingual Arabic, Hebrew, Devanagari, Thai,
 * Persian or CJK/Kana/Hangul + Latin names are allowed without flagging.
 */
export function hasMixedConfusableScripts(raw: string): boolean {
  const cleaned = cleanDisplayName(raw);
  return /\p{Script=Latin}/u.test(cleaned) && UNEXPECTED_SCRIPT_LETTER_RE.test(cleaned);
}
/** Pronouns and system author labels the UI uses for the viewer or an unnamed/departed writer; blocked as display names (after confusable folding). */
export const RESERVED_PRONOUN_NAMES: ReadonlySet<string> = new Set([
  'you',
  'voce',
  'me',
  'myself',
  'self',
  'someone',
  'alguem',
  'former member',
  'former-member',
  'ex-membro',
  'ex membro',
]);
/** Returns true when `raw` matches a reserved UI pronoun or departed-author label (including case, accent, dash, or homoglyph variants). */
export function isReservedDisplayName(raw: string): boolean {
  const sk = confusableSkeleton(raw);
  return RESERVED_PRONOUN_NAMES.has(sk) || RESERVED_PRONOUN_NAMES.has(sk.replace(/\s*-\s*/g, '-'));
}
/** Deterministic 8-hex visual fingerprint (`XXXX-XXXX`) derived from a device's SHA-256 hex id. */
export function deviceFingerprint(id: string): string {
  const hex = id.replace(/[^a-fA-F0-9]/g, '').slice(0, 8).toUpperCase();
  return hex.length > 4 ? `${hex.slice(0, 4)}-${hex.slice(4)}` : hex;
}
export const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
export function base64(bytes: ArrayBuffer) { return btoa(String.fromCharCode(...new Uint8Array(bytes))); }
export function unbase64(value: string) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
export async function deviceId(publicKey: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', unbase64(publicKey))), n => n.toString(16).padStart(2, '0')).join('');
}
const VERIFY_KEY_CACHE_LIMIT = 512;
const verifyKeyCache = new Map<string, Promise<CryptoKey>>();

function importVerifyKey(publicKey: string): Promise<CryptoKey> {
  const cached = verifyKeyCache.get(publicKey);
  if (cached) {
    verifyKeyCache.delete(publicKey);
    verifyKeyCache.set(publicKey, cached);
    return cached;
  }
  const pending = crypto.subtle.importKey('raw', unbase64(publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    .catch(error => {
      if (verifyKeyCache.get(publicKey) === pending) verifyKeyCache.delete(publicKey);
      throw error;
    });
  if (verifyKeyCache.size >= VERIFY_KEY_CACHE_LIMIT) {
    const oldest = verifyKeyCache.keys().next().value;
    if (oldest !== undefined) verifyKeyCache.delete(oldest);
  }
  verifyKeyCache.set(publicKey, pending);
  return pending;
}

export async function verify(publicKey: string, value: unknown, signature: string) {
  try {
    if (publicKey.length !== 88 || signature.length !== 88) return false;
    const key = await importVerifyKey(publicKey);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unbase64(signature), encode(value));
  } catch { return false; }
}
