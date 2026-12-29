/**
 * Where a room's data comes from, so the same screens (BrowserRooms) serve two kinds of page:
 *
 * - BrowserSource, the hosted site: this browser is a device of its own. It signs its commands, polls the room service,
 *   holds peer connections (BrowserPeers), keeps history in IndexedDB and shares rooms between tabs (background.ts).
 * - LocalSource (local-source.ts), the page the desktop app serves on 127.0.0.1: a thin client of the machine's person
 *   device, which the daemon runs. It reads and changes rooms through the local API; the device signs and connects.
 *
 * The interface is what the screens need, in the shapes they already use (RoomStatus, SavedMessage, task, decision and
 * reaction operations, FileView), so neither page draws anything differently.
 */
import type { EncryptedVaultBlob, VaultPayload } from './account-vault';
import type { NotifySettings } from './notify-catalog';
import type { Task } from '../collab';
import type { AgentAppHarnessId, AgentAppListing } from './agent-app-listing';
import type { TaskBody, TaskChange } from './board';
import { BrowserApi, UPGRADE_REQUIRED, type ApiError } from './client';
import type { Decision, DecisionBody, DecisionDraft, VoteBody } from './decisions';
import { domainError, type DomainErrorCode } from './errors';
import type { ActivityRecord } from './activity';
import type { AttachmentRef } from './files';
import { BrowserPeers, type DirectView, type FileView, type SavedMessage, type SendThreadOptions } from './peers';
import type {
  BrowserVfsActivateReason,
  BrowserVfsController,
  BrowserVfsOpenParams,
  RoomSessionVfs,
  VfsRoomState,
} from './vfs-browser';
import type { RoomSessionCanvas } from './canvas-browser';
import type { DirectOffer, DirectSink } from './direct';
import type { SinkPlace } from './direct-sinks';
import type { ReactionChip, ReactionEmoji } from './reactions';
import type { RetractBody } from './retractions';
import type { AgentRole, RoleLease, RoleOptIn } from './roles';
import type { CurationTargetKind, CurationUndoScope, TopicCurationState } from './topic-curation';
import type { AuditRoomInput, AuditVfsCommitInput } from './audit-trail';
import type {
  OperatorAuditEntry,
  OperatorRequestRecord,
  OperatorRequestSnapshot,
  OperatorResponsePacket,
} from './operator-requests';
import { identity, persistStorage, read, readArray, sign, signDeviceEncKey, write } from './storage';
import type { CommandFlow } from './command-flow';
import { answerFields } from './answer-fields';
import { readDisplayName } from './prefs';
import type { AttentionDigest } from './attention';
import type { DigestPublisher } from './attention-digest';
import { BACKGROUND_POLL_MS, BackgroundRooms, withDigests, announceRooms, announceVisibility, claimRoom, forgetRoom, holdConnection, onRoomsChanged, recordOpened, type RecentRoom } from './background';
import { clearWaiting, onCountsChanged, publishCount, publishedCounts, readPosition, saveReadPosition, type ReadPosition, type UnreadCount } from './unread';
import { newcomersOf, ROOM_CLOSED, type Command, type JoinRequest, type NewcomerMode, type RoomStatus, type TakeNewHostResult } from './protocol';
import { forgetRemovedDesktopApp } from './desktop-sync';
import { VfsError } from './vfs/constants';
import { createdRoomKey, isMemberBinding, type MemberBinding } from './roster-trust';
import type { LeaderRunHooks, OpenRoomOperatorOps } from './multi-tab';

const VFS_RELAY_REQUIRED_ERROR = 'Shared documents require a relay-enabled room service.';
const vfsActiveMarkerKey = (roomId: string) => `meshrooms:vfs-active:${roomId}`;
export const ACCOUNT_ADK_PUBLIC_KEY_STORAGE = 'meshrooms:account-adk-public-key';
const isValidAdkPublicKey = (value: unknown): value is string => typeof value === 'string' && value.length === 88;
function readPersistedAdkPublicKey(): string | null | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const value = localStorage.getItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE);
    return isValidAdkPublicKey(value) ? value : null;
  } catch {
    return undefined;
  }
}
function writePersistedAdkPublicKey(adkPublicKey: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (isValidAdkPublicKey(adkPublicKey)) {
      localStorage.setItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE, adkPublicKey);
    } else {
      localStorage.removeItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE);
    }
  } catch {
    // Non-DOM or storage-restricted environment.
  }
}
function hasPersistedVfsMarker(roomId: string): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(vfsActiveMarkerKey(roomId)) === '1';
  } catch {
    return false;
  }
}
function clearPersistedVfsMarker(roomId: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(vfsActiveMarkerKey(roomId));
  } catch {
    // Non-DOM or storage-restricted environment.
  }
}

/**
 * Without status pushed over the relay socket, an open room polls status this often once admitted and connected: inside
 * the service's 25 s presence window. While pushes arrive, it polls nothing.
 */
export const FALLBACK_POLL_MS = 10_000;

/** What an open room tells the screen, as it changes. Nothing is called once the room is disposed. */
export type RoomEvents = {
  /** The room's actions are available (the connection is held, its history loaded). */
  ready(session: RoomSession): void;
  status(next: RoomStatus): void;
  messages(messages: SavedMessage[], connected: string[], added?: SavedMessage): void;
  network(problem: string, signInRequired?: boolean, error?: ApiError): void;
  board(tasks: Task[], ops: TaskBody[]): void;
  files(view: Record<string, FileView>): void;
  activity(records: Record<string, ActivityRecord>): void;
  decisions(ops: (DecisionBody | VoteBody)[]): void;
  reactions(chips: ReactionChip[]): void;
  retractions?(ops: RetractBody[]): void;
  topicCuration?(state: TopicCurationState): void;
  operatorRequests?(snapshot: OperatorRequestSnapshot): void;
  /** How far this person has read the room, once its history is loaded. */
  position(position: ReadPosition): void;
  /** The host closed the room, or the service removed it. */
  closed(reason: string): void;
  /** The person's list of rooms changed (a closed room left it). */
  recent(rooms: RecentRoom[]): void;
  /** Another tab of this browser took the room over. */
  lost(): void;
};
/** What the person can do in an open room. */
export interface RoomSession {
  send(
    text: string,
    replyTo?: string,
    files?: { ref: AttachmentRef; bytes: Uint8Array }[],
    thread?: SendThreadOptions,
    direct?: { offer: DirectOffer; manifest: Uint8Array; source: Blob }[]
  ): Promise<void>;
  react(messageId: string, emoji: ReactionEmoji): Promise<void>;
  /** Delete one of this person's messages for everyone. */
  retract(messageId: string): Promise<void>;
  changeTask(change: TaskChange, current?: Task, removed?: boolean): Promise<void>;
  openDecision(draft: DecisionDraft): Promise<unknown>;
  reviseDecision(decision: Decision, change: { addOption?: string; close?: boolean; withdraw?: boolean }): Promise<void>;
  vote(decision: Decision, optionId: string | readonly string[] | null, comment?: string): Promise<void>;
  roleOptIn(role: AgentRole, memberId: string, optedIn: boolean): Promise<RoleOptIn>;
  roleLease(role: AgentRole, opts?: { release?: boolean }): Promise<RoleLease | null>;
  assignTopic(targetKind: CurationTargetKind, targetId: string, topicTag: string | null, reason?: string): Promise<void>;
  mergeTopic(sourceTopic: string, targetTopic: string, reason?: string): Promise<void>;
  undoTopic(scope: CurationUndoScope, key: string, reason?: string): Promise<void>;
  /** Whether a file of the room was let go here because newer ones filled its storage. */
  evicted(sha: string): boolean;
  /** How this device reaches each other device right now (device id to path), where the session connects peers itself. */
  paths?(): Promise<Record<string, 'direct' | 'turn' | 'relay'>>;
  /**
   * The person vouches for a new host while the room is held on a change of host (trust.hostChanged): `fingerprint` is
   * the new host's, typed as the host read it out outside the room. Taken only with a room link opened in this page
   * load whose host pin it matches, once, within 10 minutes; it replaces the host this device holds the room under.
   */
  takeNewHost?(fingerprint: string): Promise<TakeNewHostResult>;
  /** Direct files (docs/flows/direct-files.md), where this page connects to peers itself; absent on the local page. */
  direct?: {
    on(listener: () => void): () => void;
    state(manifest: string): DirectView;
    download(offer: DirectOffer, sink: DirectSink, place: SinkPlace): void;
    pause(manifest: string, paused: boolean): void;
    /** Stops a download and forgets it; where it was written, once that file is let go of. */
    cancel(manifest: string): Promise<SinkPlace | undefined>;
    share(offer: DirectOffer, manifest: Uint8Array, source: Blob): Promise<void>;
    stop(manifest: string): void;
    file(manifest: string): Promise<Blob> | undefined;
    /** Sharing or downloading: closing the page would stop it. */
    busy(): boolean;
  };
  /** Ask peers for an attachment on demand (non-images, or images past the per-sender auto-fetch budget). */
  requestFile(sha: string): void;
  /** The person has read up to this message. */
  markRead(messageId: string): Promise<void>;
  /** The open room's badge, for this person's other tabs. */
  publishCount(count: UnreadCount | undefined): void;
  /** Older messages, when the room holds more than it handed out at first; false once there are none. */
  loadOlder(): Promise<boolean>;
  /** Whether older messages can be loaded. */
  hasOlder(): boolean;
  /** Optional Room VFS engine handle for this room session (present in browser rooms). */
  readonly vfs?: RoomSessionVfs;
  /** Lazy P2P Canvas loader for browser rooms (loads 0 canvas bytes until Canvas opens or a peer initiates Canvas). */
  readonly canvas?: () => Promise<RoomSessionCanvas>;
  /** Locally held signed records for the lazy-loaded Layer 1 E2EE audit trail. */
  auditSnapshot?(): Promise<AuditRoomInput>;
  /** Operator-only private requests & responses for this room (never shared with other members). */
  operatorRequests?(): OperatorRequestSnapshot;
  onOperatorRequests?(listener: (snapshot: OperatorRequestSnapshot) => void): () => void;
  respondOperatorRequest?(requestId: string, response: { optionId: string | null; note?: string }): Promise<OperatorResponsePacket>;
  clearOperatorRequestHistory?(): Promise<void>;
  /** Local private operator-only audit log for this room (never uploaded or shared). */
  operatorAuditLog?(): OperatorAuditEntry[];
  exportOperatorAuditJsonl?(): string;
  /** Signs a canonical value with this device's ECDSA P-256 key (for signed JSONL audit export footers). */
  signAudit?(value: unknown): Promise<string>;
  stop(): void;
}
/**
 * The person's agents on this computer (the local page only, server/local-agents.ts): harnesses found here, agent
 * identities, putting them into rooms and binding them to sessions. Every string in these shapes comes from the machine
 * (titles, folder labels, names, errors) and is shown as plain text only.
 */
export type HarnessId = AgentAppHarnessId;
export type HarnessScan = { harness: HarnessId; label: string; detected: boolean; version?: string; sessionsAvailable: boolean; reason?: string; enabled?: boolean; codexDelivery?: 'desktop' | 'headless' };
export type HarnessSession = { id: string; title: string | null; folder: string | null; lastActiveAt: string | null; lastActiveLabel?: string | null };
export type SessionListing = { harness: HarnessId; sessionsAvailable: boolean; reason?: string; truncated: boolean; sessions: HarnessSession[] };
export type AgentBinding = {
  delivery?: 'desktop' | 'headless';
  wakes: 'unbound' | 'on' | 'off' | 'paused' | 'halted'; kind?: 'new' | 'existing'; state?: 'starting' | 'bound' | 'failed';
  reason?: 'bootstrap-failed' | 'bind-refused' | 'not-finished'; session?: string | null; error?: string; offReason?: string;
  /** Wakes are on and the watcher listens (it has its listen cursor); until then a mention could pass unnoticed. */
  listening?: boolean;
};
export type AgentRoom = { roomId: string; title: string | null; memberId: string | null; state: 'connected' | 'waiting' | 'closed' | 'removed'; runner: 'alive' | 'down'; binding: AgentBinding };
export type LocalAgent = { id: string; name: string; harness: HarnessId; label: string; model: string | null; custom: boolean; createdAt: string; rooms: AgentRoom[] };
export interface LocalAgents {
  apps?(): Promise<AgentAppListing>;
  deliveries?(): Promise<AgentAppListing['deliveries']>;
  configureApp?(harness: HarnessId, preference: { enabled: boolean; codexDelivery?: 'desktop' | 'headless' }): Promise<void>;
  resolveDelivery?(id: string, action: 'received' | 'retry'): Promise<void>;
  list(): Promise<{ agents: LocalAgent[]; approvalsWaiting: number }>;
  harnesses(): Promise<HarnessScan[]>;
  sessions(harness: HarnessId): Promise<SessionListing>;
  create(input: { name: string; harness: HarnessId; model?: string }): Promise<LocalAgent>;
  remove(identityId: string): Promise<void>;
  /** Puts an identity into a room: it joins at once, or waits for the host (a guest's agent, when the room asks). */
  /** `share`: what the host ticked to share with the agent, the room's documents and canvas, and its earlier history. */
  putIntoRoom(roomId: string, identityId: string, share?: { workspace?: boolean; history?: boolean }): Promise<{ state: 'connected' | 'waiting' }>;
  /**
   * 'new': a new session, bound at once or started in the background (`starting`, then GET /agents says how it went).
   * A listed session's id: never bound from the page, only filed for the person to approve in the app (`pending`).
   */
  bind(roomId: string, member: string, session: string): Promise<{ state: 'bound' | 'starting' } | { approval: 'pending' }>;
  unbind(roomId: string, member: string): Promise<{ wakes: string }>;
}
/** The room service actions the screens send, besides what a RoomSession does. */
export type RoomAction = Extract<Command['action'], 'create' | 'request' | 'cancel' | 'status' | 'decide' | 'link' | 'remove' | 'agent-invite' | 'settings' | 'profile' | 'rename' | 'repositories' | 'role-opt-in' | 'role-lease' | 'transfer-host' | 'set-admins' | 'close' | 'pair-offer' | 'pair-redeem' | 'pair-cancel'> | 'share-workspace'
  /** Not sent to the room service: the host confirms devices its roster does not list yet (BrowserPeers.confirmDevices). */
  | 'trust-confirm';
export type MessageNotificationLevel = 'mentions' | 'all' | 'off';
/** Message notifications for this person's room on this computer, available from the desktop app's local page only. */
export interface RoomNotifications {
  read(roomId: string): Promise<MessageNotificationLevel>;
  save(roomId: string, level: MessageNotificationLevel): Promise<MessageNotificationLevel>;
  /** The person's notification switches on this computer, and every room's level (server/notifications.ts). */
  settings(): Promise<LocalNotifySettings>;
  /** Saves the switches (all of them at once) and, when given, the language the notifications are written in. */
  saveSettings(input: { settings?: NotifySettings; locale?: string }): Promise<LocalNotifySettings>;
  /** One notification through the app, so the person sees that they arrive. */
  test(): Promise<void>;
  /** The room this page shows in front, or none: the app tells nothing about it meanwhile. Said again every 20 s. */
  viewing(roomId: string | null): Promise<void>;
}
/** `available`: the app posts notifications (a daemon started without the app does not). */
export type LocalNotifySettings = { settings: NotifySettings; locale: string; rooms: Record<string, MessageNotificationLevel>; available?: boolean };
/** A computer the person device controls, as its page sees it: never a key. */
export type LocalMachine = { device: string; name: string; platform: string; enrolledAt: number };
/** The person device's picture of the computers it controls (server/control-machines.ts view()). */
export type LocalControlView = {
  /** The service a new machine is enrolled on. */
  origin: string;
  state: 'connecting' | 'ready' | 'closed';
  peers: { device: string; online: boolean; lastSeen?: number }[];
  machines: LocalMachine[];
  /** While it enrols: devices that offered themselves and aren't machines yet. */
  offers: string[];
  enrolling?: { expiresAt: number };
};
/**
 * Remote control from the desktop app's page: the person device is the controller (it holds the keys and the socket),
 * and the page makes the requests and reads the replies through it.
 */
export interface LocalControl {
  view(): Promise<LocalControlView>;
  /**
   * Follows the person device: `change` with its picture at once and whenever it changes, and with each reply a machine
   * sent (first those it still keeps from before, so a turn sent before the page loaded is finished). `failed` while it
   * doesn't answer; it is asked again every few seconds. Returns how to stop.
   */
  watch(on: { change(view: LocalControlView, packets: { from: string; packet: unknown }[]): void; failed(): void }): () => void;
  /** Starts enrolling a machine: the link to open on it. */
  enrol(name: string): Promise<{ url: string; origin: string; expiresAt: number }>;
  /** The five words to type on that machine, bound to the link and to the code its app shows (`code`, as typed). */
  enrolWords(code: string): Promise<{ words: string }>;
  cancelEnrol(): Promise<void>;
  send(to: string, packet: unknown): Promise<void>;
  remove(device: string): Promise<void>;
}
export interface RoomSource {
  /** Read only a selected Inbox conversation, without connecting a second foreground room. */
  inboxHistory?(deviceId: string, roomId: string, memberId: string, messageId: string, signal: AbortSignal): Promise<{
    messages: readonly SavedMessage[];
    members?: RoomStatus['members'];
  }>;
  /** The page the desktop app serves: the person device does the work. */
  readonly isLocal: boolean;
  /** The person's other computers, controlled through the person device: only the local page (the hosted site holds its own socket). */
  readonly control?: LocalControl;
  /** The footer's note on where this page runs. */
  readonly label: string;
  /** The person's agents on this computer: only the local page has them; the hosted site connects agents by link. */
  readonly agents?: LocalAgents;
  readonly notifications?: RoomNotifications;
  /** This device, the person's rooms and the name they last used. */
  start(): Promise<{ deviceId: string; recent: RecentRoom[]; name: string }>;
  /**
   * What the room service says about itself: whether creating a room needs an invite, the agents' bridge version, and (the
   * local page) which room service new rooms are made on and the person device's id, which a phone it pairs proves.
   */
  health(): Promise<{ inviteRequired?: boolean; currentAgentVersion?: string; roomService?: string; accountSignIn?: boolean; deviceId?: string }>;
  /** Signing in with the BentoKit Account: only the hosted site has it, and only when health reports `accountSignIn`. */
  readonly account?: AccountSource;
  /** A room's title (and newcomer-history disclosure), or why it is gone. */
  room(roomId: string): Promise<{ title: string; newcomers?: NewcomerMode } | { closed: string }>;
  /** Opens a room: the events follow until `dispose`. `done` settles when the room stops (closed, lost or disposed). */
  /**
   * `hostPin`: the room host's key pin the room's link carried (`#h=`), which the room's roster must match. `freshPin`:
   * the same, only when that link was opened in this page load (not kept from earlier): a device whose roster fell out of
   * the history the room service keeps takes the room's current roster again only on it (roster-check.ts reanchorRoster).
   */
  open(roomId: string, deviceId: string, events: RoomEvents, options?: { hostPin?: string; freshPin?: string }): { done: Promise<void>; dispose(): void };
  /** A room service action, signed by this device (or by the person device, for the local page). */
  command(action: RoomAction, roomId: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Drops a closed room from the person's list. */
  forget(roomId: string): Promise<RecentRoom[]>;
  /**
   * Lists a room this device was admitted to without opening it (a phone a host let in), so a reload still offers it:
   * only when `status`, the room service's answer the caller just had, names this device a member. `listed` once the
   * stored list holds the room (`rooms`: the list, when this changed it); a storage failure rejects.
   */
  rememberJoined?(roomId: string, status: JoinedStatus): Promise<{ listed: boolean; rooms?: RecentRoom[] }>;
  /** Unread counts of the person's rooms, as known now. */
  counts(deviceId: string): Record<string, UnreadCount>;
  /** Follows counts and the room list, and keeps the person's other rooms connected, while a page is open. */
  watch(deviceId: string, openRoom: string, on: { counts(counts: Record<string, UnreadCount>): void; recent(rooms: RecentRoom[]): void; digests?(digests: Record<string, AttentionDigest>): void }): () => void;
  /** This page stops holding a room (it closes or moves on). */
  leave(deviceId: string, roomId: string): void;
  /** Where the room lives: its links (invites, agent links) are on this origin. */
  roomOrigin(roomId: string): string;
  /** A member's picture: its URL now, or undefined while it loads (then `loaded` is called). */
  avatar(roomId: string, memberId: string, hash: string, loaded: () => void): string | undefined;
  /** This page's own small settings (the name last used, a dismissed banner). */
  readPref<T>(key: string): Promise<T | undefined>;
  writePref(key: string, value: unknown): Promise<void>;
}

/** BentoKit Account sign-in for this device (docs/flows/bentokit-account.md). */
export interface AccountSource {
  /** Starts a sign-in: the identity service address to send this page to. */
  login(): Promise<string>;
  /** Finishes the sign-in this device started, with what the identity service sent back. */
  complete(state: string, code: string): Promise<{ linked: boolean; recovered: boolean; email?: string; name?: string }>;
  status(): Promise<{ linked: boolean; hasVault?: boolean; vaultVersion?: number }>;
  /** Forgets the link here; the identity service session is the person's own. */
  signOut(): Promise<void>;
  /** Fetches the opaque client-encrypted vault blob for the linked account, or null if none exists yet. */
  vaultGet?(): Promise<EncryptedVaultBlob | null>;
  /** Stores or updates the encrypted vault blob with optimistic concurrency (`expectedVersion`). */
  vaultPut?(expectedVersion: number, blob: EncryptedVaultBlob): Promise<{ version: number; updatedAt: number }>;
  /** Registers `adkPublicKey` in each of `roomIds` in the background (`profile { adk, adkSig }`). */
  registerAdkInRooms?(roomIds: readonly string[], adkPublicKey: string): Promise<{ registered: number; failed: number }>;
  /**
   * Admits this device into account-linked rooms, self-certifies via ADK where a roster is present,
   * updates recent rooms, and zeroizes `payload.adkPrivateJwk` before returning.
   */
  syncRoomsFromVault?(payload: VaultPayload, deviceLabel?: string): Promise<{ synced: RecentRoom[]; certified: number }>;
}

const closedError = (e: unknown) => (e as ApiError).status === 410 && (e as ApiError).code === ROOM_CLOSED;
const upgradeError = (e: unknown) => (e as ApiError).status === 426 || (e as ApiError).code === UPGRADE_REQUIRED;
const isRecentRoom = (v: unknown): v is RecentRoom =>
  !!v && typeof v === 'object' && typeof (v as RecentRoom).id === 'string' && typeof (v as RecentRoom).title === 'string';
const isString = (v: unknown): v is string => typeof v === 'string';
/** What `rememberJoined` reads of a room's status: whether it names this device a member, and the room's title. */
export type JoinedStatus = { readonly memberId?: unknown; readonly title?: unknown };
/**
 * Lists a room this device is a member of with the person's rooms: the list, or null when it already held the room by
 * that title. Opening a room keeps its place in the list (only its title refreshes); a newly joined room goes first.
 */
const listRoom = (roomId: string, title: string) => navigator.locks.request('meshrooms-recent', async () => {
  const all = await readArray<RecentRoom>('recent-rooms', isRecentRoom);
  const existing = all.find(r => r.id === roomId);
  if (existing && existing.title === title) return null;
  const nextRecent = (existing ? all.map(r => r.id === roomId ? { ...r, title } : r) : [{ id: roomId, title }, ...all]).slice(0, 64);
  await write('recent-rooms', nextRecent);
  return nextRecent;
});
/**
 * The host pin of a room link opened in this page load (`open`'s freshPin), for the first room engine this tab runs as
 * the room's leader, and only if it has not followed another tab's leader before: a tab that followed, or that runs a
 * leader again later, re-anchors on nothing (roster-check.ts judgePastHistory). The leader never takes a pin from
 * another tab.
 */
export function freshPinOnce(pin: string | undefined) {
  let left = pin;
  return {
    take: () => { const taken = left; left = undefined; return taken; },
    follower: () => { left = undefined; },
  };
}

/** Device codes and companion statements (PBKDF2 at 600,000 rounds among them) load only when a link or request needs them. */
const deviceCodes = () => import('./device-code-view');
const commandFlow = () => import('./command-flow');
/** The hosted site: this browser is the device. Its behaviour is the browser rooms' as they were, moved here. */
export class BrowserSource implements RoomSource {
  readonly isLocal = false;
  async inboxHistory(deviceId: string, roomId: string) {
    const [{ readArray }, { isSavedMessage }] = await Promise.all([import('./storage'), import('./peers')]);
    return { messages: await readArray(`messages:${deviceId}:${roomId}`, (v): v is SavedMessage => isSavedMessage(v, roomId)) };
  }
  readonly label = 'Browser preview';
  /**
   * `pollMs`: how often status is polled while waiting to be admitted or setting up a peer connection, without pushed
   * status. `fallbackPollMs`: otherwise, without pushed status. With it, nothing is polled.
   */
  constructor(private api = new BrowserApi(), private pollMs = 1500, private backoffBaseMs = 15_000, private fallbackPollMs = FALLBACK_POLL_MS) {}
  /** Non-secret Account Delegation public key cached locally so newly created/joined rooms auto-register ADK. */
  private cachedAdkPublicKey: string | null | undefined;
  private getCachedAdkPublicKey(): string | null {
    const persisted = readPersistedAdkPublicKey();
    if (persisted !== undefined) return persisted;
    return this.cachedAdkPublicKey ?? null;
  }
  private setCachedAdkPublicKey(adkPublicKey: string | null): void {
    const valid = isValidAdkPublicKey(adkPublicKey) ? adkPublicKey : null;
    this.cachedAdkPublicKey = valid;
    writePersistedAdkPublicKey(valid);
  }
  private async registerRoomAdk(roomId: string, memberId: string, selfDeviceId: string, adkPublicKey: string): Promise<boolean> {
    try {
      const { signMemberAdk } = await import('./roster-crypto');
      const signedAdk = await signMemberAdk(sign, roomId, memberId, adkPublicKey, selfDeviceId);
      await this.api.command('profile', roomId, { adk: adkPublicKey, adkSig: signedAdk.sig });
      return true;
    } catch {
      return false;
    }
  }
  readonly account: AccountSource = {
    login: async () => {
      const answer = await this.api.account('account-login');
      if (typeof answer.url !== 'string') throw domainError('room-service-unexpected-response', 'The room service returned an unexpected response.');
      return answer.url;
    },
    complete: async (state, code) => {
      const answer = await this.api.account('account-complete', { state, code });
      return {
        linked: answer.linked === true, recovered: answer.recovered === true,
        ...(typeof answer.email === 'string' ? { email: answer.email } : {}), ...(typeof answer.name === 'string' ? { name: answer.name } : {}),
      };
    },
    status: async () => {
      const answer = await this.api.account('account-status');
      const linked = answer.linked === true;
      const hasVault = answer.hasVault === true;
      if (!linked || !hasVault) this.setCachedAdkPublicKey(null);
      return {
        linked,
        ...(hasVault ? { hasVault: true } : {}),
        ...(typeof answer.vaultVersion === 'number' ? { vaultVersion: answer.vaultVersion } : {}),
      };
    },
    signOut: async () => {
      await this.api.account('account-unlink');
      this.setCachedAdkPublicKey(null);
    },
    vaultGet: async () => {
      const answer = await this.api.account('account-vault-get');
      const vault = answer.vault;
      if (!vault || typeof vault !== 'object') {
        this.setCachedAdkPublicKey(null);
        return null;
      }
      const typed = vault as EncryptedVaultBlob;
      if (isValidAdkPublicKey(typed.adkPublicKey)) this.setCachedAdkPublicKey(typed.adkPublicKey);
      return typed;
    },
    vaultPut: async (expectedVersion, blob) => {
      const answer = await this.api.account('account-vault-put', {
        expectedVersion,
        ciphertext: blob.ciphertext,
        iv: blob.iv,
        slots: blob.slots,
        adkPublicKey: blob.adkPublicKey,
      });
      this.setCachedAdkPublicKey(blob.adkPublicKey);
      return {
        version: typeof answer.version === 'number' ? answer.version : expectedVersion + 1,
        updatedAt: typeof answer.updatedAt === 'number' ? answer.updatedAt : Date.now(),
      };
    },
    registerAdkInRooms: async (roomIds, adkPublicKey) => {
      this.setCachedAdkPublicKey(adkPublicKey);
      const [{ signMemberAdk }, { hashRosterBody, signRoster }] = await Promise.all([
        import('./roster-crypto'),
        import('./relay-crypto'),
      ]);
      const dev = await identity();
      let registered = 0;
      let failed = 0;
      for (const roomId of roomIds) {
        try {
          const st = await this.api.command('status', roomId, { session: crypto.randomUUID() }) as RoomStatus;
          if (typeof st?.memberId !== 'string' || !st.memberId) { failed++; continue; }
          const signedAdk = await signMemberAdk(sign, roomId, st.memberId, adkPublicKey, dev.id);
          await this.api.command('profile', roomId, { adk: adkPublicKey, adkSig: signedAdk.sig });
          // If this device is the room's host and a signed roster already exists, immediately publish v+1 with
          // `memberAdks` folded in so a new device can self-certify even if this device goes offline right away.
          if (st.roster && st.roster.body.host === dev.id) {
            const alreadyInRoster = st.roster.body.memberAdks?.some(
              a => a.memberId === st.memberId && a.adk === adkPublicKey && a.by === dev.id,
            );
            if (!alreadyInRoster) {
              try {
                const { tv: _tv, ...prevBody } = st.roster.body;
                const activeHumanDevices = new Map(
                  st.roster.body.devices.filter(d => d.role === 'human').map(d => [d.id, d.memberId]),
                );
                const carried = (st.roster.body.memberAdks ?? []).filter(
                  a => a.memberId !== st.memberId && activeHumanDevices.get(a.by) === a.memberId,
                );
                const memberAdks = [...carried, signedAdk].sort((a, b) => a.memberId.localeCompare(b.memberId));
                const nextBody: import('./relay-crypto').RosterBody = {
                  ...prevBody,
                  version: st.roster.body.version + 1,
                  prev: await hashRosterBody(st.roster.body),
                  at: Math.max(Date.now(), st.roster.body.at),
                  memberAdks,
                };
                const nextRoster = await signRoster(nextBody, sign);
                await this.api.command('roster-publish', roomId, { roster: nextRoster });
              } catch {
                // Another tab/device may have advanced the roster; `profile` already stored the ADK for the host to fold.
              }
            }
          }
          registered++;
        } catch {
          failed++;
        }
      }
      return { registered, failed };
    },
    syncRoomsFromVault: async (payload, deviceLabel) => {
      this.setCachedAdkPublicKey(payload.adkPublicKey);
      const { withAdkSigner, zeroizeAdkPrivateJwk } = await import('./account-vault');
      const { signAdkDelegatedEntry, signDeviceCapability } = await import('./roster-crypto');
      const { DEVICE_CAPABILITY_LEVEL, hashRosterBody } = await import('./relay-crypto');
      try {
        const dev = await identity();
        const wildcardEnc = await signDeviceEncKey('*');
        // Omit `roomIds` so the server discovers and admits ALL rooms where this account holds active human
        // membership, including rooms created or joined after the vault was originally sealed.
        const answer = await this.api.account('account-rooms-admit', {
          ...(deviceLabel ? { label: deviceLabel } : {}),
          ...wildcardEnc,
        });
        const admitted = Array.isArray(answer.admitted)
          ? answer.admitted as { roomId: string; memberId: string; title?: string; roster?: import('./relay-crypto').SignedRoster | null }[]
          : [];
        let certified = 0;
        let latestRecent: RecentRoom[] | null = null;
        for (const item of admitted) {
          const vaultRoom = payload.rooms.find(r => r.id === item.roomId);
          const title = item.title || vaultRoom?.title || 'Room';
          const updated = await listRoom(item.roomId, title);
          if (updated) latestRecent = updated;
          // Publish room-scoped enc + capability statement and self-certify via ADK if roster has our ADK.
          try {
            const enc = await signDeviceEncKey(item.roomId);
            const cap = await signDeviceCapability(sign, {
              room: item.roomId,
              deviceId: dev.id,
              enc: enc.enc,
              encVersion: enc.encVersion,
              level: DEVICE_CAPABILITY_LEVEL,
              at: Date.now(),
            });
            await this.api.command('profile', item.roomId, { ...enc, cap });
            const roster = item.roster;
            const alreadyListed = Boolean(roster?.body.devices.some(d => d.id === dev.id));
            if (roster && !alreadyListed && roster.body.memberAdks?.some(a => a.memberId === item.memberId && a.adk === payload.adkPublicKey)) {
              const rosterHash = await hashRosterBody(roster.body);
              const baseEntry = {
                id: dev.id,
                sign: dev.publicKey,
                enc: enc.enc,
                encVersion: enc.encVersion,
                encSig: enc.encSig,
                memberId: item.memberId,
                role: 'human' as const,
              };
              const cert = await withAdkSigner(payload.adkPrivateJwk, adkSign =>
                signAdkDelegatedEntry(adkSign, item.roomId, baseEntry, payload.adkPublicKey, {
                  version: roster.body.version,
                  hash: rosterHash,
                }),
              );
              await this.api.command('roster-delegate', item.roomId, { entry: { ...baseEntry, cert } });
              certified++;
            }
          } catch {
            // Room may have no roster yet or host already listed this device; room is still in recent list.
          }
        }
        const synced = latestRecent ?? await readArray<RecentRoom>('recent-rooms', isRecentRoom);
        if (latestRecent) {
          persistStorage();
          announceRooms();
        }
        return { synced, certified };
      } finally {
        zeroizeAdkPrivateJwk(payload.adkPrivateJwk);
      }
    },
  };
  async start() {
    const device = await identity();
    const rooms = await readArray<RecentRoom>('recent-rooms', isRecentRoom);
    // The earlier UI kept the name in the browser's database; the page now keeps it with its other preferences.
    const profile = await read<string>('display-name', isString) || readDisplayName();
    return { deviceId: device.id, recent: rooms, name: profile };
  }
  async health() {
    const response = await fetch('/api/lobby/health', { signal: AbortSignal.timeout(10_000) });
    const health = await response.json().catch(() => ({})) as { inviteRequired?: unknown; currentAgentVersion?: unknown; accountSignIn?: unknown };
    const admission = health?.inviteRequired === true ? answerFields('creation-status', {}, await this.api.command('creation-status', crypto.randomUUID())) : undefined;
    return { ...(health?.inviteRequired === true && !admission?.admitted ? { inviteRequired: true } : {}), ...(typeof health?.currentAgentVersion === 'string' ? { currentAgentVersion: health.currentAgentVersion } : {}),
      ...(health?.accountSignIn === true ? { accountSignIn: true } : {}) };
  }
  async room(roomId: string) {
    const response = await fetch(`/api/lobby/rooms/${roomId}`, { signal: AbortSignal.timeout(10_000) });
    const info = await response.json().catch(() => ({})) as { title?: unknown; historyForNewcomers?: unknown; newcomers?: unknown; error?: string; code?: unknown };
    if (response.status === 410 && info.code === ROOM_CLOSED) return { closed: info.error as string };
    if (!response.ok) {
      const fallback = response.status === 429
        ? 'Too many requests. Try again shortly.'
        : response.status === 426
          ? 'This Meshrooms client is out of date. Reload to upgrade.'
          : 'Room unavailable.';
      const code = typeof info.code === 'string'
        ? info.code
        : response.status === 426
          ? UPGRADE_REQUIRED
          : response.status === 429
            ? ('rate-limited' satisfies DomainErrorCode)
            : ('room-unavailable' satisfies DomainErrorCode);
      throw Object.assign(new Error(info.error || fallback), { status: response.status, code });
    }
    if (typeof info.title !== 'string') throw domainError('room-unavailable', 'Room unavailable.');
    return { title: info.title, ...(typeof info.historyForNewcomers === 'boolean' ? { newcomers: newcomersOf(info) } : {}) };
  }
  /** Each open room's loop, woken when the person acts in that room. */
  private readonly refreshes = new Map<string, () => void>();
  /** Live room operator-request handles (leader `BrowserPeers` or follower RPC proxy) by roomId. */
  private readonly openPeers = new Map<string, OpenRoomOperatorOps>();
  /** Background room leader owned by this tab's watch(), used to vouch/certify multi-room phone links. */
  private background?: BackgroundRooms;
  /** Follower-mode command forwarders by roomId so mutations always execute on the leader tab. */
  private readonly followerCommands = new Map<string, (action: RoomAction, payload: Record<string, unknown>) => Promise<Record<string, unknown>>>();
  /** Rooms currently open in follower mode in this tab (must not clear leader-owned shared counts on leave). */
  private readonly followerRooms = new Set<string>();
  private readonly operatorRequestListeners = new Set<(snapshot: OperatorRequestSnapshot) => void>();

  private notifyOperatorRequests() {
    if (this.operatorRequestListeners.size === 0) return;
    const snap = this.operatorRequests();
    for (const listener of [...this.operatorRequestListeners]) {
      try { listener(snap); } catch { /* Listener errors must not break room loops. */ }
    }
  }

  /** Current operator-only private requests (for `roomId`, or aggregated across all open rooms). */
  operatorRequests(roomId?: string): OperatorRequestSnapshot {
    if (roomId) {
      return this.openPeers.get(roomId)?.operatorRequests() ?? { pending: [], history: [] };
    }
    const pending: OperatorRequestRecord[] = [];
    const history: OperatorRequestRecord[] = [];
    for (const peers of this.openPeers.values()) {
      const snap = peers.operatorRequests();
      pending.push(...snap.pending);
      history.push(...snap.history);
    }
    pending.sort((a, b) => {
      const ra = a.request.risk === 'high' ? 0 : 1;
      const rb = b.request.risk === 'high' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      if (a.request.at !== b.request.at) return b.request.at - a.request.at;
      return a.request.requestId.localeCompare(b.request.requestId);
    });
    history.sort((a, b) => {
      const ra = a.resolution?.at ?? a.receivedAt;
      const rb = b.resolution?.at ?? b.receivedAt;
      if (ra !== rb) return rb - ra;
      return a.request.requestId.localeCompare(b.request.requestId);
    });
    return { pending, history };
  }

  /** Subscribes to operator request changes across all open rooms; returns an unsubscribe function. */
  onOperatorRequests(listener: (snapshot: OperatorRequestSnapshot) => void): () => void {
    this.operatorRequestListeners.add(listener);
    return () => { this.operatorRequestListeners.delete(listener); };
  }

  /** Sends a signed operator-only response for `requestId` in `roomId`. */
  async respondOperatorRequest(
    roomId: string,
    requestId: string,
    response: { optionId: string | null; note?: string },
  ): Promise<OperatorResponsePacket> {
    const peers = this.openPeers.get(roomId);
    if (!peers) throw domainError('operator-request-not-joined', 'Open the room before responding to an operator request.');
    return peers.respondOperatorRequest(requestId, response);
  }

  /** Clears settled operator-request history for `roomId`, or across all open rooms when omitted. */
  async clearOperatorRequestHistory(roomId?: string): Promise<void> {
    if (roomId) {
      await this.openPeers.get(roomId)?.clearOperatorRequestHistory();
      return;
    }
    for (const peers of this.openPeers.values()) {
      await peers.clearOperatorRequestHistory();
    }
  }

  /** Local private operator-only audit log entries (for `roomId`, or across all open rooms). */
  operatorAuditLog(roomId?: string): OperatorAuditEntry[] {
    if (roomId) {
      return this.openPeers.get(roomId)?.operatorAuditLog() ?? [];
    }
    const entries: OperatorAuditEntry[] = [];
    for (const peers of this.openPeers.values()) {
      entries.push(...peers.operatorAuditLog());
    }
    entries.sort((a, b) => (b.resolvedAt ?? b.receivedAt) - (a.resolvedAt ?? a.receivedAt));
    return entries;
  }

  /** Exports the local private operator-only audit log as JSONL (never shared or uploaded). */
  exportOperatorAuditJsonl(roomId?: string): string {
    const entries = this.operatorAuditLog(roomId);
    return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  }
  async command(action: RoomAction, roomId: string, payload: Record<string, unknown> = {}) {
    const follower = this.followerCommands.get(roomId);
    if (follower) return follower(action, payload);
    // An admission this device makes, it certifies until the host's roster lists the device (BrowserPeers.vouch).
    // Include rooms this tab holds live in the background so multi-room phone pairing certifies every paired room,
    // not just the single room currently shown in the foreground.
    const peers = this.openPeers.get(roomId) ?? this.background?.peersFor(roomId);
    const refreshRoom = () => {
      this.refreshes.get(roomId)?.();
      this.background?.refreshRoom(roomId);
    };
    if (action === 'profile' && payload.publishEncKey === true) {
      const id = await identity();
      const binding = await signDeviceEncKey(roomId);
      const [{ DEVICE_CAPABILITY_LEVEL }, { signDeviceCapability }] = await Promise.all([
        import('./relay-crypto'),
        import('./roster-crypto'),
      ]);
      const cap = await signDeviceCapability(sign, {
        room: roomId,
        deviceId: id.id,
        enc: binding.enc,
        encVersion: binding.encVersion,
        level: DEVICE_CAPABILITY_LEVEL,
        at: Date.now(),
      });
      await this.api.command('profile', roomId, { ...binding, cap, hostFailover: true, roomAdmins: true });
      return {};
    }
    if (action === 'trust-confirm') {
      // Each device with the key and member the person was shown: a device the service lists under another key or
      // member by now is skipped.
      const devices = Array.isArray(payload.devices)
        ? payload.devices.filter((d): d is { id: string; publicKey: string; member: MemberBinding } => !!d && typeof d.id === 'string' && typeof d.publicKey === 'string' && isMemberBinding(d.member))
          .map(d => ({ id: d.id, publicKey: d.publicKey, member: d.member }))
        : [];
      if (!peers?.confirmDevices) throw domainError('room-not-claimed', 'Open the room on this device before confirming its members.');
      if (peers.admissionsPaused?.()) throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
      await peers.confirmDevices(devices);
      refreshRoom();
      return {};
    }
    const admits = action === 'decide' && (payload.admit === true || (payload.admit === undefined && payload.decision === 'admit'));
    // Until the host's first roster from this release is signed and taken, the host admits no one (BrowserPeers
    // admissionsPaused): refused here, before the room service hears of it, so nothing is admitted that the host would
    // not list. It takes a moment; the person admits again then. The host links no device and makes no agent link
    // meanwhile either; another person's device does, unvouched.
    if (peers && ((admits && peers.admissionsPaused?.()) || ((action === 'link' || (action === 'agent-invite' && payload.cancel !== true)) && peers.refusesAdmission?.()))) {
      throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
    }
    // Sharing the room's workspace with a member later (roster-workspace.ts): the host signs it into its next roster;
    // the room service never hears of it. Never during the upgrade wait (admissionsPaused), as an admission.
    if (action === 'share-workspace') {
      if (peers?.admissionsPaused?.()) throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
      if (!peers?.shareWorkspace || typeof payload.memberId !== 'string') throw domainError('not-roster-host', 'Not the roster host.');
      await peers.shareWorkspace(payload.memberId);
      refreshRoom();
      return {};
    }
    // Transferring host ownership: commits the signed `tv: 1` handoff roster and `room.ownerId` atomically via
    // `transfer-host`, strictly CAS-first (BrowserPeers.transferHost). Never during the upgrade wait (admissionsPaused).
    if (action === 'transfer-host') {
      if (!peers?.transferHost) throw domainError('room-not-claimed', 'Open the room on this device before transferring host.');
      if (peers.admissionsPaused?.()) throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
      if (typeof payload.memberId !== 'string' || !payload.memberId) throw domainError('host-transfer-target-missing', 'Choose a person currently in this room.');
      await peers.transferHost(payload.memberId);
      refreshRoom();
      return {};
    }
    // Host-only atomic update of room admins: commits host-signed `body.admins` and `room.admins` atomically via
    // `set-admins`, strictly CAS-first (BrowserPeers.setAdmins). Never during the upgrade wait (admissionsPaused).
    if (action === 'set-admins') {
      if (!peers?.setAdmins) throw domainError('room-not-claimed', 'Open the room on this device before managing room admins.');
      if (peers.admissionsPaused?.()) throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
      if (!Array.isArray(payload.adminIds) || !payload.adminIds.every((v): v is string => typeof v === 'string' && v.length > 0)) {
        throw domainError('set-admins-invalid-target', 'Choose valid room members to be room admins.');
      }
      await peers.setAdmins(payload.adminIds);
      refreshRoom();
      return {};
    }
    const admitted = admits ? peers?.requestDevice?.(payload.requestId) : undefined;
    // Local to this device, never sent: the key the person confirmed by words (phone pairing) or was shown with a join
    // request, a room link's secret, the key the desktop app's proof binds its key with (pairing.ts pairBindKey), and
    // whether the host shares the room's workspace (shareWorkspace, roster-workspace.ts) and its earlier history
    // (shareHistory, roster-newcomers.ts) with whom it admits.
    const { expectKey, joinKey, bindKey, shareWorkspace, shareHistory, ...sent } = payload;
    // What new members can see is the host-signed roster's (roster-newcomers.ts): the roster host signs it first, and a
    // device that is not the host refuses before the room service hears of it. The service keeps its copy, which nothing
    // trusts, for the screens shown before admission; one that knows only on and off is told whether they see any of it.
    if (action === 'settings' && (payload.newcomers !== undefined || payload.historyForNewcomers !== undefined)) {
      if (!peers?.setNewcomers) throw domainError('not-roster-host', 'Not the roster host.');
      const mode = newcomersOf(payload);
      await peers.setNewcomers(mode);
      sent.newcomers = mode;
      sent.historyForNewcomers = mode !== 'after';
    }
    // An agent connect link carries a secret of its own (`k=`) that the agent proves its key with; the link's vouch keeps it.
    const agentLinkKey = action === 'agent-invite' && payload.cancel !== true ? peers?.newAgentLinkKey?.() : undefined;
    // Device codes, companion statements, a request's link proof and what this device vouches for are made and checked
    // only here (command-flow.ts, loaded on first use).
    const flow: CommandFlow | undefined = action === 'link' || action === 'request' || action === 'agent-invite' || admitted
      ? { action, roomId, payload, sent, peers, admitted, expectKey, bindKey, joinKey, agentLinkKey, workspace: shareWorkspace === true, history: shareHistory === true, sign,
        command: (a, p) => this.api.command(a as Command['action'], roomId, p), refresh: refreshRoom } : undefined;
    const flows = flow && await commandFlow();
    await flows?.beforeCommand(flow!);
    // This device made the room: only such a device starts its first roster (BrowserPeers.maybePublishRoster). Kept
    // before the service answers, as a create whose answer was lost may still have made the room.
    if (action === 'create') await write(createdRoomKey((await identity()).id, roomId), Date.now()).catch(() => {});
    // A removal is the host's from the moment it asks: its next rosters leave the devices out whatever the service does.
    if (action === 'remove') await peers?.noteRemoval?.(payload);
    // Removing the desktop app this browser paired with: its sync key and the app's pinned key go at once,
    // so no later link under that key is made from here; pairing again makes new ones.
    if (action === 'remove' && typeof payload.deviceId === 'string') {
      await forgetRemovedDesktopApp([{ id: payload.deviceId }]).catch(() => false);
    }
    const served = await this.api.command(action as Command['action'], roomId, sent);
    if (action === 'create') {
      const cachedAdk = this.getCachedAdkPublicKey();
      if (cachedAdk) {
        try {
          await this.account.registerAdkInRooms!([roomId], cachedAdk);
        } catch {
          // Best-effort; opening the room will also register ADK if still missing.
        }
      }
    }
    // Only what this command's callers read, and nothing else the service put in its answer (answer-fields.ts): a
    // preview's or a revoke's `admitted` and `linked` are never read, and a link secret is only ever one made here.
    const answer = answerFields(action, sent, served);
    await flows?.afterCommand(flow!, answer);
    if (agentLinkKey && typeof answer.token === 'string') {
      // Shown to the page for the link it builds (`#<token>&k=<secret>`); the room service never had it.
      refreshRoom();
      return { ...answer, joinKey: agentLinkKey };
    }
    // What the person just did shows at once (an admitted request leaves the list), not at the next push or poll.
    if (action !== 'status') refreshRoom();
    return answer;
  }
  forget(roomId: string) {
    clearPersistedVfsMarker(roomId);
    void Promise.all([identity(), deviceCodes()]).then(([self, codes]) => codes.forgetDeviceCode(self.id, roomId)).catch(() => {});
    try { localStorage.removeItem(`meshrooms:canvas-active:${roomId}`); } catch { /* Ignore. */ }
    return forgetRoom(roomId);
  }
  async rememberJoined(roomId: string, status: JoinedStatus) {
    // A room this device is not a member of is never listed.
    if (typeof status.memberId !== 'string' || !status.memberId) return { listed: false };
    const updated = await listRoom(roomId, typeof status.title === 'string' ? status.title : '');
    if (!updated) return { listed: true };
    persistStorage(); // This browser now holds a room; ask it not to evict site storage.
    announceRooms();
    return { listed: true, rooms: updated };
  }
  counts(deviceId: string) { return publishedCounts(deviceId); }
  /** Digests are not followed here: the page's data plane watches them itself (attention-digest.ts watchDigests). */
  watch(deviceId: string, openRoom: string, on: { counts(counts: Record<string, UnreadCount>): void; recent(rooms: RecentRoom[]): void }) {
    const refresh = () => on.counts(publishedCounts(deviceId));
    refresh();
    const stopCounts = onCountsChanged(refresh);
    const stopRooms = onRoomsChanged(() => void readArray<RecentRoom>('recent-rooms', isRecentRoom).then(rooms => on.recent(rooms)).catch(() => {}));
    const stopBeats = announceVisibility();
    const background = new BackgroundRooms(deviceId, openRoom);
    this.background = background;
    return () => {
      if (this.background === background) this.background = undefined;
      stopCounts(); stopRooms(); stopBeats(); background.dispose();
    };
  }
  leave(deviceId: string, roomId: string) { if (!this.followerRooms.has(roomId)) clearWaiting(deviceId, roomId); }
  roomOrigin() { return (globalThis as { __MR_DEV_ORIGIN__?: string }).__MR_DEV_ORIGIN__ || location.origin; }
  avatar(roomId: string, memberId: string, hash: string) { return `/api/lobby/rooms/${roomId}/avatars/${memberId}?h=${hash}`; }
  readPref<T>(key: string) { return read<T>(key); }
  async writePref(key: string, value: unknown) { await write(key, value); }

  open(urlRoom: string, deviceId: string, events: RoomEvents, options?: { hostPin?: string; freshPin?: string }) {
    let disposed = false, timer: ReturnType<typeof setTimeout> | undefined, wake: (() => void) | undefined, backoff = 0;
    let engine: BrowserPeers | undefined, lastRequest: JoinRequest | undefined;
    const api = this.api, abort = new AbortController();
    const linkPin = freshPinOnce(options?.freshPin);
    const wakeNow = () => { clearTimeout(timer); timer = undefined; const resolve = wake; wake = undefined; resolve?.(); };
    const onVisible = () => { if (typeof document !== 'undefined' && document.visibilityState === 'visible' && backoff === 0) wakeNow(); };
    const onOnline = () => { if (backoff === 0) wakeNow(); };
    const refresh = () => { if (backoff === 0) wakeNow(); };
    this.refreshes.set(urlRoom, refresh);
    const removeListeners = () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      if (typeof removeEventListener === 'function') removeEventListener('online', onOnline);
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    if (typeof addEventListener === 'function') addEventListener('online', onOnline);
    const runLeader = async (roomEvents: RoomEvents, hooks?: LeaderRunHooks) => {
        if (disposed) return;
        // The leader tab may hold this room in the background: it hands the connection over first.
        await holdConnection(urlRoom, async () => {
        if (disposed) return;
        const session = crypto.randomUUID(); let cursor = 0, epoch = '', recorded = false, recordedTitle: string | undefined, codeForgotten = false;
        const freshPin = linkPin.take();
        let latest: SavedMessage[] = [];
        // What needs the person here, for the bell and the room list of their other tabs (attention-digest.ts).
        let digest: DigestPublisher | undefined, digestStatus: RoomStatus | undefined;
        const touch = () => { digest?.touch(); };
        engine = new BrowserPeers(api, urlRoom, deviceId, session, (m, c, added) => {
          latest = m;
          touch();
          if (!disposed) roomEvents.messages(m, c, added);
        }, (message, code) => { if (!disposed) roomEvents.network(message, undefined, code ? domainError(code as DomainErrorCode, message) : undefined); }, (board, ops) => { touch(); if (!disposed) roomEvents.board(board, ops); }, view => { if (!disposed) roomEvents.files(view); },
        records => { if (!disposed) roomEvents.activity(records); }, ops => { touch(); if (!disposed) roomEvents.decisions(ops); },
        chips => { touch(); if (!disposed) roomEvents.reactions(chips); }, undefined,
        {
          ...(options?.hostPin ? { hostPin: options.hostPin } : {}),
          ...(freshPin ? { freshPin } : {}),
          retractionsChanged: ops => { if (!disposed) roomEvents.retractions?.(ops); },
          topicCurationChanged: state => { touch(); if (!disposed) roomEvents.topicCuration?.(state); },
          operatorRequestsChanged: snap => {
            if (!disposed) roomEvents.operatorRequests?.(snap);
            this.notifyOperatorRequests();
          },
        });
        this.openPeers.set(urlRoom, engine);
        // This tab owns the room's records now: a background owner that lost the room can no longer write them.
        const fence = await claimRoom(deviceId, urlRoom);
        engine.fenced(fence);
        await hooks?.onClaimed?.(fence);
        const peers = engine;
        withDigests(m => { if (!disposed) digest = m.publish(deviceId, urlRoom, peers, () => digestStatus, fence); });
        // Lazy Room VFS loader: 0 VFS chunks/IDB until Docs is accessed, a persisted marker exists, or a peer sends VFS/revokes.
        let vfsResolved: BrowserVfsController | undefined;
        let vfsPromise: Promise<BrowserVfsController> | undefined;
        let vfsClosing: Promise<void> | undefined;
        let vfsActivated = false;
        let vfsAllowBootstrap = false;
        let vfsAdmittedParams: BrowserVfsOpenParams | undefined;
        const pendingVfsListeners = new Set<(event: Parameters<Parameters<RoomSessionVfs['changes']>[0]>[0]) => void>();
        const attachedVfsUnsub = new Map<(event: Parameters<Parameters<RoomSessionVfs['changes']>[0]>[0]) => void, () => void>();
        const requireOpenVfs = () => {
          if (vfsClosing) throw new VfsError('VFS_STORAGE_CLOSED', "The room's documents are not available.");
        };
        const loadVfs = async (): Promise<BrowserVfsController> => {
          requireOpenVfs();
          return vfsPromise ??= import('./vfs-browser').then(mod => {
            requireOpenVfs();
            const inst = mod.createBrowserVfsSession({
              roomId: urlRoom,
              broadcast: packets => peers.sendVfsPackets(packets),
              attachEngine: (vfsEngine, opts) => peers.setVfsEngine(vfsEngine, opts ? { allowBootstrapEpoch1: opts.allowBootstrapEpoch1 } : undefined),
              clearFrameHint: () => {
                peers.setVfsFrameHint(undefined);
                peers.setVfsRosterHint(undefined);
              },
              mayOpen: () => peers.mayOpenWorkspace(),
            });
            vfsResolved = inst;
            for (const listener of [...pendingVfsListeners]) {
              attachedVfsUnsub.set(listener, inst.changes(listener));
            }
            pendingVfsListeners.clear();
            if (vfsAdmittedParams) inst.setAdmittedParams(vfsAdmittedParams);
            if (vfsActivated) {
              void inst.activate({ reason: vfsAllowBootstrap ? 'user' : 'revocation-check' });
            }
            return inst;
          }).catch((err: unknown) => {
            vfsPromise = undefined;
            throw err;
          });
        };
        const activateVfs = (reason: BrowserVfsActivateReason) => {
          if (vfsClosing) return;
          vfsActivated = true;
          if (reason !== 'revocation-check') vfsAllowBootstrap = true;
          if (vfsResolved) void vfsResolved.activate({ reason });
          else void loadVfs().catch(() => {});
        };
        const setVfsAdmittedParams = (params: BrowserVfsOpenParams) => {
          if (vfsClosing) return;
          vfsAdmittedParams = params;
          if (vfsResolved) {
            vfsResolved.setAdmittedParams(params);
            return;
          }
          if (params.relayEnabled === false) return;
          if (hasPersistedVfsMarker(urlRoom)) {
            vfsActivated = true;
            vfsAllowBootstrap = true;
          }
          if (vfsActivated) void loadVfs().catch(() => {});
        };
        const resumeVfs = () => {
          if (vfsClosing) return;
          if (vfsResolved) vfsResolved.resume();
          else if (vfsActivated) void loadVfs().catch(() => {});
        };
        const closeVfs = (): Promise<void> => {
          if (vfsClosing) return vfsClosing;
          vfsClosing = vfsPromise ? vfsPromise.then(v => v.close()).catch(() => {}) : Promise.resolve();
          pendingVfsListeners.clear();
          attachedVfsUnsub.clear();
          peers.setVfsFrameHint(undefined);
          peers.setVfsRosterHint(undefined);
          return vfsClosing;
        };
        const vfsSession: RoomSessionVfs = {
          state: (): VfsRoomState => {
            if (vfsClosing) return { status: 'unavailable', epoch: 0 };
            if (vfsResolved) return vfsResolved.state();
            if (vfsAdmittedParams?.relayEnabled === false) {
              return { status: 'unavailable', epoch: 0, error: VFS_RELAY_REQUIRED_ERROR };
            }
            return { status: 'loading', epoch: 0 };
          },
          list: async opts => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).list(opts); },
          read: async (nodeIdOrPath, opts) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).read(nodeIdOrPath, opts); },
          write: async (nodeIdOrPath, text, opts) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).write(nodeIdOrPath, text, opts); },
          history: async (nodeIdOrPath, opts) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).history(nodeIdOrPath, opts); },
          attributeRevision: async (nodeIdOrPath, opts) => {
            vfsActivated = true;
            vfsAllowBootstrap = true;
            const inst = await loadVfs();
            if (!inst.attributeRevision) throw new Error('VFS revision attribution is unavailable for this room.');
            return inst.attributeRevision(nodeIdOrPath, opts);
          },
          diff: async (nodeIdOrPath, fromRev, toRev) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).diff(nodeIdOrPath, fromRev, toRev); },
          revert: async (nodeIdOrPath, targetCommitId, opts) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).revert(nodeIdOrPath, targetCommitId, opts); },
          remove: async (nodeIdOrPath, opts) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).remove(nodeIdOrPath, opts); },
          restore: async (nodeIdOrPath, opts) => { vfsActivated = true; vfsAllowBootstrap = true; return (await loadVfs()).restore(nodeIdOrPath, opts); },
          changes: listener => {
            vfsActivated = true;
            vfsAllowBootstrap = true;
            if (vfsClosing) return () => {};
            if (vfsResolved) return vfsResolved.changes(listener);
            pendingVfsListeners.add(listener);
            void loadVfs().catch(() => {});
            return () => {
              pendingVfsListeners.delete(listener);
              const unsub = attachedVfsUnsub.get(listener);
              if (unsub) {
                attachedVfsUnsub.delete(listener);
                unsub();
              }
            };
          },
        };
        // Lazy P2P Canvas loader: 0 canvas chunks/IDB/channels until the user opens Canvas or an admitted peer wakes the host.
        let canvasPromise: Promise<RoomSessionCanvas> | undefined;
        let canvasClosed = false;
        const loadCanvas = (): Promise<RoomSessionCanvas> =>
          (canvasPromise ??= Promise.all([import('./canvas-browser'), loadVfs()]).then(([mod, vfsInst]) => {
            const inst = mod.createBrowserCanvasSession({ roomId: urlRoom, peers, vfs: vfsInst });
            if (canvasClosed) void inst.close();
            return inst;
          }).catch((err: unknown) => {
            canvasPromise = undefined;
            throw err;
          }));
        const closeCanvas = (): Promise<void> => {
          canvasClosed = true;
          peers.setCanvasFrameHint(undefined);
          peers.setCanvasRevocationHint(undefined);
          peers.setWorkspaceSharedHint(undefined);
          return canvasPromise ? canvasPromise.then(c => c.close()).catch(() => {}) : Promise.resolve();
        };
        const hasCanvasActive = () => {
          try {
            return localStorage.getItem(`meshrooms:canvas-active:${urlRoom}`) === '1';
          } catch {
            return false;
          }
        };
        const wakeCanvasIfActive = async (options?: { readonly skipInitialSync?: boolean }) => {
          if (!hasCanvasActive() || !peers.mayOpenWorkspace()) return;
          try {
            const c = await loadCanvas();
            await c.activateFromPeer(options);
          } catch { /* Ignore transient wake errors. */ }
        };
        peers.setVfsFrameHint(() => { activateVfs('frame'); });
        peers.setVfsRosterHint(() => {
          activateVfs('revocation-check');
          void wakeCanvasIfActive({ skipInitialSync: true });
        });
        peers.setCanvasRevocationHint(() => wakeCanvasIfActive({ skipInitialSync: true }));
        peers.setWorkspaceSharedHint(() => {
          resumeVfs();
          void wakeCanvasIfActive();
        });
        peers.setCanvasFrameHint(probeOnly => {
          if (!peers.mayOpenWorkspace()) return false;
          if (probeOnly) return hasCanvasActive();
          void loadCanvas().then(c => c.activateFromPeer()).catch(() => {});
          return true;
        });
        roomEvents.ready({
          send: (text, replyTo, files, thread, direct) => peers.send(text, replyTo, files, thread, direct),
          react: (messageId, emoji) => peers.react(messageId, emoji),
          retract: messageId => peers.retract(messageId),
          changeTask: (change, current, removed) => peers.changeTask(change, current, removed),
          openDecision: draft => peers.openDecision(draft),
          reviseDecision: (decision, change) => peers.reviseDecision(decision, change),
          vote: (decision, optionId, comment) => peers.vote(decision, optionId, comment),
          roleOptIn: async (role, memberId, optedIn) => (await this.command('role-opt-in', urlRoom, { role, memberId, optedIn }) as { roleOptIn: RoleOptIn }).roleOptIn,
          roleLease: async (role, opts) => (await this.command('role-lease', urlRoom, { role, ...(opts?.release ? { release: true } : {}) }) as { roleLease?: RoleLease | null }).roleLease ?? null,
          assignTopic: (targetKind, targetId, topicTag, reason) => peers.assignTopic(targetKind, targetId, topicTag, reason),
          mergeTopic: (sourceTopic, targetTopic, reason) => peers.mergeTopic(sourceTopic, targetTopic, reason),
          undoTopic: (scope, key, reason) => peers.undoTopic(scope, key, reason),
          evicted: sha => peers.evicted(sha),
          paths: () => peers.paths(),
          // The link the engine took (freshPin) is the one a new host is taken with; taken, the hold's end wakes the status
          // loop at once (BrowserPeers.holdChanged).
          takeNewHost: fingerprint => peers.takeNewHost(fingerprint),
          direct: {
            on: listener => peers.onDirect(listener), state: manifest => peers.directState(manifest),
            download: (offer, sink, place) => peers.directDownload(offer, sink, place), pause: (manifest, paused) => peers.directPause(manifest, paused),
            cancel: manifest => peers.directCancel(manifest), share: (offer, manifest, source) => peers.directShare(offer, manifest, source),
            stop: manifest => peers.directStop(manifest), file: manifest => peers.directFile(manifest), busy: () => peers.directBusy(),
          },
          requestFile: sha => peers.requestFile(sha),
          markRead: messageId => saveReadPosition(deviceId, urlRoom, messageId, fence),
          publishCount: count => publishCount(deviceId, urlRoom, count),
          // A browser holds its whole history: there is never an older page to load.
          loadOlder: async () => false,
          hasOlder: () => false,
          vfs: vfsSession,
          canvas: loadCanvas,
          auditSnapshot: async () => {
            const base = peers.auditSnapshot();
            if (vfsSession.state().status !== 'ready') return base;
            try {
              const docs = await vfsSession.list({ includeDeleted: true });
              const vfsCommits: AuditVfsCommitInput[] = [];
              let vfsHistoryTruncated = false;
              for (const doc of docs) {
                const entries = await vfsSession.history(doc.nodeId, { limit: 200 });
                if (entries.length >= 200) vfsHistoryTruncated = true;
                for (const entry of entries) {
                  vfsCommits.push({ ...entry, path: entry.path ?? doc.path, verifiedByEngine: true });
                }
              }
              return vfsCommits.length
                ? { ...base, vfsCommits, ...(vfsHistoryTruncated ? { vfsHistoryTruncated: true } : {}) }
                : base;
            } catch {
              return base;
            }
          },
          signAudit: async value => {
            // Only this room's audit export footer, by this device: never a signature over anything a peer would trust.
            const { auditFooterToSign } = await import('./audit-footer');
            const footer = auditFooterToSign(value, urlRoom, deviceId);
            if (!footer) throw Object.assign(new Error('Only an audit export footer for this room can be signed here.'), { status: 400, code: 'invalid-audit-footer' });
            return sign(footer);
          },
          operatorRequests: () => peers.operatorRequests(),
          onOperatorRequests: listener => peers.onOperatorRequests(listener),
          respondOperatorRequest: (requestId, response) => peers.respondOperatorRequest(requestId, response),
          clearOperatorRequestHistory: () => peers.clearOperatorRequestHistory(),
          operatorAuditLog: () => peers.operatorAuditLog(),
          exportOperatorAuditJsonl: () => peers.exportOperatorAuditJsonl(),
          stop: () => { digest?.stop(); void closeCanvas(); void closeVfs(); peers.stop(); },
        });
        // Fetch the first status while IndexedDB loads. Only consume it in the normal
        // loop under the room lock, after local trust records and history are ready.
        let firstStatus = disposed ? undefined : api.command('status', urlRoom, { session, cursor, epoch }, abort.signal);
        void firstStatus?.catch(() => undefined);
        await engine.load();
        const stored = await readPosition(deviceId, urlRoom, latest.map(m => m.packet.body), fence);
        if (!disposed) roomEvents.position(stored);
        let upgradeFailure: ApiError | undefined;
        let leaderReadyNotified = false;
        const notifyLeaderReady = () => { if (!leaderReadyNotified && !disposed) { leaderReadyNotified = true; hooks?.onLeaderReady?.(); } };
        // A write that found another tab's claim stops the engine; then this tab stops polling and connecting too.
        // pushable: the service offers the relay socket, which pushes status. A service without it has no other way,
        // so the room polls at the rate it always had.
        let watching = false, pushable = false;
        let adkAutoRegisteredKey: string | undefined;
        while (!disposed && !engine.isStopped()) {
          try {
            // Pushed over the relay socket while it lasts; polled only without it (see FALLBACK_POLL_MS).
            const pushed = engine.statusLive() ? engine.takePushedStatus() : undefined;
            const initial = firstStatus;
            firstStatus = undefined;
            let next = pushed ?? await (initial ?? api.command('status', urlRoom, { session, cursor, epoch }, abort.signal));
            if (disposed) break;
            backoff = 0;
            // A push may still carry signals handled before its ack reached the service: each is applied once.
            if (next.epoch === epoch && next.signals?.length) next = { ...next, signals: next.signals.filter(s => s.seq > cursor) };
            if (next.epoch !== epoch) cursor = 0;
            epoch = next.epoch;
            if (!next.memberId || !codeForgotten) {
              if (next.memberId) codeForgotten = true;
              next = await (await deviceCodes()).ownRequestView(deviceId, urlRoom, next);
            }
            if (!next.memberId && !next.request && lastRequest) {
              const prior = lastRequest;
              if (prior.state === 'expired' || prior.state === 'declined') next.request = prior;
              else if (prior.state === 'pending' && prior.expiresAt <= Date.now()) next.request = { ...prior, state: 'expired', code: undefined };
            }
            lastRequest = next.request;
            if (next.memberId && (!recorded || next.title !== recordedTitle)) {
              const firstRecord = !recorded;
              const updated = await listRoom(urlRoom, next.title);
              if (firstRecord) {
                await recordOpened(urlRoom); // The background keeps the most recently opened rooms.
                recorded = true;
                persistStorage(); // This browser now holds a room key; ask it not to evict site storage.
              }
              recordedTitle = next.title;
              if (updated) {
                announceRooms();
                if (!disposed) roomEvents.recent(updated);
              }
              if (disposed) break;
            }
            // What this device trusts goes with the status (BrowserPeers.prepareStatus): device records whose id is not
            // their key's hash are dropped, and devices the room's roster does not vouch for are marked.
            next = await engine.prepareStatus(next);
            if (disposed) break;
            const cachedAdk = this.getCachedAdkPublicKey();
            if (cachedAdk && next.memberId) {
              const selfMember = next.members?.find(m => m.id === next.memberId);
              if (selfMember?.role !== 'agent') {
                const activeMemberDeviceIds = new Set(
                  (next.devices ?? []).filter(d => d.memberId === next.memberId).map(d => d.id),
                );
                const inRoster = Boolean(next.roster?.body.memberAdks?.some(
                  a => a.memberId === next.memberId && a.adk === cachedAdk && activeMemberDeviceIds.has(a.by),
                ));
                const inStatus = Boolean(next.memberAdks?.some(
                  a => a.memberId === next.memberId && a.adk === cachedAdk && activeMemberDeviceIds.has(a.by),
                ));
                const attemptKey = `${next.memberId}:${cachedAdk}`;
                if (inRoster || inStatus) {
                  adkAutoRegisteredKey = undefined;
                } else if (adkAutoRegisteredKey !== attemptKey) {
                  adkAutoRegisteredKey = attemptKey;
                  void this.registerRoomAdk(urlRoom, next.memberId, deviceId, cachedAdk).then(ok => {
                    if (ok && !disposed) wakeNow();
                    else if (!ok && adkAutoRegisteredKey === attemptKey) adkAutoRegisteredKey = undefined;
                  });
                }
              }
            }
            digestStatus = next;
            digest?.status(next);
            roomEvents.status(next);
            await engine.update(next);
            if (next.memberId && !disposed) {
              setVfsAdmittedParams({
                memberId: next.memberId,
                // The roster's host device when there is a roster (the epoch and key gates judge it from the roster
                // again at every roster taken); the service's word only where there is none. One from before
                // capabilities counts (the upgrade wait): a roster exists, so the service's word does not.
                isHost: peers.rosterHost() !== undefined ? peers.rosterHost() === deviceId : next.ownerId === next.memberId,
                relayEnabled: Boolean(next.relayUrl || next.roster),
              });
            }
            notifyLeaderReady();
            for (const signal of next.signals || []) cursor = Math.max(cursor, signal.seq);
            pushable = !!next.relayUrl;
            if (next.memberId && !watching) { watching = true; engine.watchStatus({ session, epoch, cursor }, () => wakeNow()); }
            else engine.ackStatus(cursor, epoch);
          } catch (e) {
            if (disposed || abort.signal.aborted) break;
            // The host closed the room, or the service removed it: stop polling and say so, instead of retrying forever.
            if (closedError(e)) {
              engine.stop(); publishCount(deviceId, urlRoom, undefined);
              digest?.stop(); // Its digest goes with the leader's next pass (background.ts).
              clearPersistedVfsMarker(urlRoom);
              if (!disposed) { roomEvents.closed((e as Error).message); void forgetRoom(urlRoom).then(rooms => { if (!disposed) roomEvents.recent(rooms); }); }
              break;
            }
            // OPS-6: coordinator requires a newer client protocol; stop polling immediately instead of spin-retrying.
            if (upgradeError(e)) {
              const err = e as ApiError;
              const message = err.message || 'This Meshrooms client is out of date. Reload to upgrade.';
              upgradeFailure = Object.assign(new Error(message), { status: 426, code: UPGRADE_REQUIRED });
              engine.stop();
              if (!disposed) roomEvents.network(upgradeFailure.message, false, upgradeFailure);
              break;
            }
            // Over the service's rate limit: back off exponentially (honoring Retry-After when present), matching BackgroundRoom.
            if ((e as ApiError).status === 429) {
              const exp = backoff ? backoff * 2 : this.backoffBaseMs;
              const retryAfterMs = (e as ApiError).retryAfterMs ?? 0;
              backoff = Math.min(Math.max(60_000, this.backoffBaseMs), Math.max(exp, retryAfterMs));
            }
            if (!disposed) roomEvents.network((e as Error).message, false, e as ApiError);
            notifyLeaderReady();
          }
          // With pushes, wait for the next one (the service pushes at least every 10 s); without, poll slowly when
          // hidden or after pushable fallback, and at the fast rate only while waiting to be admitted or connecting.
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          const waitMs = engine.statusLive()
            ? engine.statusLiveRemainingMs()
            : !watching || engine.connecting()
              ? this.pollMs
              : pushable
                ? Math.max(this.pollMs, this.fallbackPollMs)
                : hidden
                  ? Math.max(this.pollMs, BACKGROUND_POLL_MS)
                  : this.pollMs;
          if (!disposed && !(engine.statusLive() && engine.hasPushedStatus()))
            await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(() => { timer = undefined; wake = undefined; resolve(); }, waitMs + backoff); });
        }
        if (engine.lostRoom() && !disposed) roomEvents.lost();
        digest?.stop();
        // Every write finishes before the connection is handed back to the background.
        await closeCanvas();
        await closeVfs();
        await engine.close();
        if (this.openPeers.get(urlRoom) === engine) {
          this.openPeers.delete(urlRoom);
          this.notifyOperatorRequests();
        }
        if (upgradeFailure) throw upgradeFailure;
        });
    };
    const done = (async () => {
      try {
      if (typeof BroadcastChannel === 'function' && typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
        const { openMultiTabRoom } = await import('./multi-tab');
        await openMultiTabRoom({
          roomId: urlRoom,
          deviceId,
          events,
          abort,
          isDisposed: () => disposed,
          runLeader,
          command: (action, payload) => this.command(action, urlRoom, payload),
          refresh,
          setFollowerCommand: fn => {
            if (fn) this.followerCommands.set(urlRoom, fn);
            else this.followerCommands.delete(urlRoom);
          },
          setFollowerOps: ops => {
            if (ops) this.openPeers.set(urlRoom, ops);
            else if (this.openPeers.get(urlRoom) !== engine) this.openPeers.delete(urlRoom);
          },
          notifyOperatorRequests: () => this.notifyOperatorRequests(),
          setIsFollower: active => {
            if (active) linkPin.follower();
            if (active) this.followerRooms.add(urlRoom);
            else this.followerRooms.delete(urlRoom);
          },
        });
      } else {
        await navigator.locks.request(`meshrooms-room:${urlRoom}`, { ifAvailable: true }, async lock => {
          if (!lock) throw domainError('room-open-in-other-tab', 'This room is already open in another tab of this browser. Close that tab, then retry here.');
          await runLeader(events);
        });
      }
      } finally {
        if (engine && this.openPeers.get(urlRoom) === engine) {
          this.openPeers.delete(urlRoom);
          this.notifyOperatorRequests();
        }
        removeListeners();
      }
    })();
    return { done, dispose: () => { disposed = true; abort.abort(); engine?.stop(); wakeNow(); removeListeners(); if (this.refreshes.get(urlRoom) === refresh) this.refreshes.delete(urlRoom); } };
  }
}
