/**
 * The local API: how the person's own browser reaches the person device, on this machine only. Served by the daemon
 * (`meshrooms daemon run`) with the hardened pattern of the old local node (access.ts, http.ts), and no ambient
 * credential at all, since nothing on localhost is kept apart by port except an origin:
 *
 * - 127.0.0.1 only, on port 4310 (MESHROOMS_LOCAL_PORT overrides it), or a free port when that one is taken (logged,
 *   and recorded). The endpoint file local-api.json in the daemon's folder (0600) holds the port, the daemon's pid and
 *   start time, and a random secret made at every start; it is removed when the daemon stops.
 * - Every request must name this server in its Host header (no DNS rebinding). The page's origin is
 *   http://127.0.0.1:<port>, never localhost: browsers try localhost on ::1 first, where another program may listen.
 *   A browser write must carry that exact Origin. A browser read may carry it, or (browsers send no Origin on a
 *   same-origin GET) none, as long as Sec-Fetch-Site is absent or same-origin. Any other site, same-site ones included,
 *   is refused. No CORS headers, ever; a strict CSP.
 * - Before anything hands this server a credential, it proves the server is the daemon the endpoint file names
 *   (requestBrowserLink): its pid is alive and is the daemon, and GET /api/local/hello?nonce=N answers
 *   HMAC(secret, port and N). A program squatting on the port, or an old endpoint file whose port another program
 *   now holds, gets nothing.
 * - Local programs of this OS user authenticate with the control token (an HMAC of the secret, so it changes with every
 *   start) as a bearer, and never send an Origin: that is how `person open` gets a one-time ticket.
 * - A browser opens http://127.0.0.1:<port>/#access=<ticket>; the page posts the ticket (120 s, single use, at most 32
 *   pending) to /api/local/session and gets a session token in the JSON answer. The page keeps it in sessionStorage,
 *   which belongs to this origin, port included, and sends it as a bearer token. Session tokens are random, live 12 h
 *   from their last use, are kept only in this daemon's memory (a restart ends them all) and DELETE
 *   /api/local/session ends one. No cookie is ever set, so no other localhost server is sent anything.
 *
 * Endpoints (JSON):
 *   GET    /api/local/hello?nonce=N                       the proof above; no credential
 *   GET    /api/local/health
 *   GET    /api/local/rooms                               rooms with title, state, members and presence, unread counts
 *   POST   /api/local/rooms {title, name, invite?, roomId?}  a new room on the default room service, hosted by the person device
 *   GET    /api/local/service                             where a new room is made, whether it needs an invite code,
 *                                                         the agent bridge that service names as current, and the
 *                                                         person device's id (a phone the page pairs proves it)
 *   GET    /api/local/rooms/:id/messages?after=&limit=    oldest first; reading moves the room's read cursor
 *   GET    /api/local/rooms/:id/view?before=&limit=       the room as the page shows it (person.ts roomView)
 *   POST   /api/local/rooms/:id/send {text, replyTo?, requestId?, attachments?: [{sha256, name}]}
 *   POST   /api/local/rooms/:id/read {messageId}          the read position moves there
 *   POST   /api/local/rooms/:id/task {requestId?, taskId?, change, removed?}
 *   POST   /api/local/rooms/:id/react {requestId?, messageId, emoji}
 *   POST   /api/local/rooms/:id/retract {requestId?, messageId}  deletes the person's own message for everyone
 *   POST   /api/local/rooms/:id/decision {requestId?, action: open|vote|option|close|withdraw, ...}
 *   POST   /api/local/rooms/:id/command {action, payload} a room service action the person device signs (PAGE_COMMANDS)
 *   POST   /api/local/rooms/:id/take-new-host {fingerprint}  the person vouches for the new host of a room held on a
 *                                                  change of host, with a room link the app opened for it (person.ts)
 *   POST   /api/local/rooms/:id/files?name=               (application/octet-stream, 10 MB) a file for the next message
 *   GET    /api/local/rooms/:id/files/:sha256             a file of the room this device holds
 *   POST   /api/local/rooms/:id/files/:sha256/want        asks the runner to fetch a file of the room
 *   GET    /api/local/rooms/:id/avatars/:member?h=        a member's picture, from the room service
 *   GET|POST /api/local/rooms/:id/vfs/<call>              the room's shared documents, through the person device's
 *                                                         runner (local-vfs.ts lists the calls)
 *   GET    /api/local/events?after=<cursor>&wait=<s>      long poll, see EventFeed
 *   GET    /api/local/rooms/:id/notify                    the person's notification level for the room (notifications.ts)
 *   POST   /api/local/rooms/:id/notify {level}            mentions (the default), all or off; kept in the person folder
 *   GET    /api/local/notify                              the person's notification settings on this computer and each room's level
 *   POST   /api/local/notify {settings?, locale?}         saves them (all the switches at once); locked kinds stay on
 *   POST   /api/local/notify/test                         one notification through the app, to see that they arrive
 *   POST   /api/local/notify/viewing {roomId|null}        the room this page shows in front: nothing about it is told meanwhile
 *   GET    /api/local/rooms/:id/audit                     locally held signed room records for the Layer 1 audit trail
 *   POST   /api/local/rooms/:id/audit-sign {type:'footer',v:1,roomId,eventCount,chainHash,exportedAt,exporterDeviceId}
 *                                                         signs the fixed audit JSONL footer shape with this device key
 *                                                         (attests that this device's holder signed the hash; content-blind)
 *   GET    /api/local/notifications?after=<cursor>        (control token only) the app's notification feed, see Notifier
 *   POST   /api/local/app/listen {v, args, agentHome, pid}  (control token only) `listen --until-addressed` served for the
 *                                                         launcher's light client (listen-client.ts): NDJSON lines of its
 *                                                         log, a beat now and then, then its end (agent-cli.ts servedListens)
 *   GET    /api/local/app/status | bindings | account-status  (control token only) what `daemon status`, `bindings --json` and
 *                                                         `person account-status --json` print, answered by the daemon for
 *                                                         the app's polls (agent-cli.ts appAnswers); bindings without
 *                                                         pending.now (null), which re-reads every room
 *   GET    /api/local/app/bridges                         (control token only) local bridge inventory
 *   POST   /api/local/app/bridges/:action/:preview        (control token only) change a reviewed selection
 *   GET    /api/local/app/review                          (control token only) the bound agents, for the app's start notice
 *   POST   /api/local/app/rooms/:id/agents/:member/pause|resume   (control token only) the app's Review window
 *   GET    /api/local/control                             the other computers this person device controls: the service,
 *                                                         the connection to it, each machine and whether it is online
 *   GET    /api/local/control/events?after=<cursor>&wait=<s>  long poll: that picture again when it changes, and the
 *                                                         replies machines sent since the cursor (control-machines.ts)
 *   POST   /api/local/control/enrolment {name}            starts enrolling a machine: the meshrooms://control link to
 *                                                         open on it
 *   POST   /api/local/control/enrolment/words {code}      the five words to type on it, bound to the link and to the
 *                                                         code its app shows
 *   DELETE /api/local/control/enrolment                   ends it
 *   POST   /api/local/control/send {to, packet}           a controller's request (hello, sessions, prompt, cancel), sealed
 *                                                         to a machine on the list by the person device
 *   DELETE /api/local/control/machines/:device            stops controlling a machine
 *   /api/local/app/remote/...                             (control token only) remote control: its policy, controllers
 *                                                         and turns (remote-control.ts remoteRoute)
 *   POST   /api/local/session {ticket}                    (browser) a session token for the ticket
 *   DELETE /api/local/session                             (browser) ends the session token it is sent with
 *   POST   /api/local/ticket                              (control token) a one-time ticket for a browser
 * Agents, harnesses, sessions and approvals: local-agents.ts (`agents`, and `approvals` for the app-only routes).
 * The page itself (web/, LocalSource) is index.html for /, /rooms and /r/<id>, marked as the local page, and its
 * built assets under /assets/: a release's verified files from memory (`uiFiles`, see local-ui.ts), or a checkout's
 * dist/ (`distDir`). Nothing else is served, and without a UI it answers 404.
 * The changes a page asks for are the person device's: the runner signs them from its outbox, as for an agent.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ADMISSION_UPGRADING_MESSAGE, HostTransferError, NotOnRoster, PERSON_STATUS_FILE, REMOVALS_UNREADABLE_REFUSAL, ROSTER_HISTORY_UNREADABLE_MESSAGE, RemovalsUnreadable, SetAdminsError, VFS_CHANGED_FILE, admissionsPaused, canSignRosterLocally, mayWantHistory, ownRosterMember, recordAgentLink, recordLocalAdmission, recordLocalRemoval, replaceFile, setAdminsOnAgent, transferHostOnAgent, wantShare, writeWantedHistory, readRunnerTrust, roomServiceRefusal } from './browser-agent';
import { JOIN_KEY, joinProof, newJoinKey, verifyJoinProof } from '../src/browser/join-proof';
import { MAX_ROOM_ADMINS, canonicalize, type SignedRoster } from '../src/browser/relay-crypto';
import { type JoinRequest, deviceId as keyDeviceId, newcomersOf, roomSyncPaused as heldIn, type RoomStatus } from '../src/browser/protocol';
import { isEligibleRosterPublisher, isMemberBinding, isRoomAdminMember, type MemberBinding } from '../src/browser/roster-trust';
import { DEVICE_CODE, DEVICE_CODE_NOT_FOUND, DEVICE_CODE_UNVERIFIED, TooManyCodeRequests, linkCandidates, linkedByCode, type CodeLink } from '../src/browser/device-code';
import { answerFields } from '../src/browser/answer-fields';
import { signCompanionAttestation } from '../src/browser/companion-attest';
import { verifiedPhoneLink } from '../src/browser/phone-pairing';
import { isVersion } from '../src/browser/versions';
import { LISTEN_SERVE_PATH, SERVED_BEAT_MS } from './listen-client';
import { LocalVfsError, VFS_CALLS, VFS_READS, VFS_WRITE_BODY_LIMIT, localVfs, type VfsCall, type VfsRpc } from './local-vfs';
import { ARTIFACT_FRAME_CSP, ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, ARTIFACT_FRAME_PATH, artifactFrameSrc, isRefusedFramedRequest } from '../src/browser/artifact-frame';
import { IMAGE_TYPES, MAX_ATTACHMENT_BYTES, isSha256 } from '../src/browser/files';
import { sanitizeRoomOrder } from '../src/browser/room-order';
import { readPersonRoomOrder, writePersonRoomOrder } from './person-account';
import { sniff } from '../src/attachments';
import {
  HOST_LINK_FILE, VIEW_LIMIT, companionCodeRequest, forgetCompanionCode, hostLinkOf, listedAgents, localMessages, markReadUpTo, messagePage, personRoomStatus, queueDecision, queueMessage, queueReaction, queueRetract, queueTask, queueTopicCuration, roomMembers, roomState, roomSummary, roomView,
  personHome, personAgent, personIdentity, storeUpload, takeNewHostSettled, uploadAllowed, wantFile, createRoom, defaultRoomService, type LocalMessage,
} from './person';
import { freshHostLink } from '../src/browser/host-link';
import { agentRoute, type AgentServices } from './local-agents';
import {
  agentReview, checkHermesMentionHandled, hermesAgentsStatus, identityInRoom, pauseIdentity, readApprovals,
  requestExistingBinding, requestNewBinding, resumeIdentity, unbindIdentity,
} from './agents';
import { harnessPreferences } from './harness-apps';
import { NotificationWatch, notifyLevel, notifyPrefs, notifySettings, saveNotifyPrefs, setNotifyLevel } from './notifications';
import { machineRemoteDeps, remoteRoute, sweepPromptFiles, type RemoteDeps, type RemoteRouteContext } from './remote-control';
import type { RemoteMachines } from './control-machines';

export const LOCAL_API_PORT = 4310;
/** The endpoint file, in the daemon's folder. */
export const LOCAL_API_FILE = 'local-api.json';
export const TICKET_TTL_MS = 120_000, MAX_PENDING_TICKETS = 32, SESSION_TTL_MS = 12 * 3_600_000, MAX_SESSIONS = 64;
/** A session unused for this long may make room for a new one when the table is full; one in use never does. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** Long polls waiting at once: per session token, and in all. Past either, the request is answered 429, never queued. */
export const MAX_WAITERS_PER_TOKEN = 4, MAX_WAITERS = 32;

export class LocalApiError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }
const fail = (status: number, message: string, code?: string): never => { throw new LocalApiError(status, message, code); };

const LOCAL_ERROR_CODES: readonly [RegExp, string][] = [
  [/^Binding an existing session needs your approval/, 'approval-required'],
  [/^Make a custom-command agent in the Meshrooms app\./, 'control-token-required'],
  [/^Approve this in the Meshrooms app\./, 'control-token-required'],
  [/^This is for the Meshrooms app only\./, 'control-token-required'],
  [/^There is no such agent app\./, 'agent-app-not-found'],
  [/^Choose a valid app availability and delivery mode\./, 'invalid-app-preference'],
  [/^This delivery changed or no longer needs a decision\./, 'delivery-conflict'],
  [/^There is no such harness\./, 'harness-not-found'],
  [/^Send \{ session: "new" \}/, 'invalid-bind-request'],
  [/^Use session: "new"/, 'invalid-session-id'],
  [/^A custom-command agent has no sessions to bind\./, 'exec-has-no-sessions'],
  [/^That session is not one /, 'session-not-found'],
  [/^Agents are not available in this version/, 'agents-unavailable'],
  [/^Remote control is not available in this version/, 'remote-unavailable'],
  [/^Remote control is off on this computer\./, 'remote-control-off'],
  [/^Unknown local endpoint\./, 'not-found'],
  [/^The person on this machine has not joined that room\./, 'room-not-found'],
  [/^Use a room id /, 'invalid-room-id'],
  [/^Use a UUID for the room id\./, 'invalid-room-id'],
  [/^Give the invite code/, 'invalid-invite-format'],
  [/^Write a message (?:or attach a file|of up to )/, 'invalid-message'],
  [/^Invalid topic tag\./, 'invalid-topic'],
  [/^Keep messages under /, 'message-too-large'],
  [/^(?:Use replyTo with |The reply target is not in this room\.)/, 'invalid-reply-target'],
  [/^Use (?:requestId as |a UUID for requestId\.)/, 'invalid-request-id'],
  [/^Attach up to /, 'too-many-attachments'],
  [/^Attach a file by /, 'invalid-attachment'],
  [/^(?:Attach files from |An attached file is no longer here\.)/, 'attachment-not-found'],
  [/^The runner is already sending/, 'runner-busy'],
  [/^Use limit between /, 'invalid-limit'],
  [/^Use after with /, 'invalid-cursor'],
  [/^Give messageId /, 'invalid-message-id'],
  [/^That message is not in this room/, 'message-not-found'],
  [/^You can only delete your own messages\./, 'forbidden'],
  [/^Choose (?:a reaction emoji|one of the room’s reaction emoji\.)/, 'invalid-reaction'],
  [/^(?:Give a task |Send a task change\.|This task change is not |Use a task id )/, 'invalid-task'],
  [/^That task is not (?:in this room|on the board)/, 'task-not-found'],
  [/^Give a decision /, 'invalid-decision'],
  [/^That decision is not in this room\./, 'decision-not-found'],
  [/^This decision is already /, 'decision-already-settled'],
  [/^(?:Wait until the room has admitted|This device is not admitted to the room yet\.)/, 'room-not-admitted'],
  [/^This room is closed\./, 'room-closed'],
  [/^No message in this room has that file\./, 'file-not-found'],
  [/^Too many files are waiting/, 'pending-uploads-limit'],
  [/^Use a notification level/, 'invalid-notify-level'],
  [/^There is no agent with that id\./, 'agent-not-found'],
  [/^You already have an agent named /, 'agent-name-taken'],
  [/^You have \d+ agents already\./, 'agent-limit'],
  [/^Another change to the agents is being made\./, 'agents-busy'],
  [/^Too many .+ in a short time\./, 'rate-limited'],
  [/^The room’s device list is being upgraded\./, 'admission-roster-upgrading'],
  [/^This device can't read the room's device list it keeps,/, 'roster-history-unreadable'],
  [/^This device can't read the removals it recorded for this room,/, 'local-removals-unreadable'],
];

const LOCAL_STATUS_CODES: Record<number, string> = {
  400: 'bad-request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not-found',
  405: 'method-not-allowed',
  409: 'conflict',
  410: 'gone',
  413: 'request-too-large',
  415: 'unsupported-media-type',
  429: 'rate-limited',
  500: 'internal-error',
  502: 'bad-gateway',
  503: 'service-unavailable',
};

function localErrorCode(status: number, message: string, extra?: Record<string, unknown>): string {
  if (extra && extra.approval === 'pending') return 'approval-required';
  for (const [pattern, code] of LOCAL_ERROR_CODES) if (pattern.test(message)) return code;
  return LOCAL_STATUS_CODES[status] ?? 'server-error';
}

function withErrorCode(status: number, value: unknown): unknown {
  if (status < 400 || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  if (typeof obj.error !== 'string') return value;
  if (typeof obj.code === 'string' && /^[a-z0-9-]{1,48}$/.test(obj.code)) return value;
  return { ...obj, code: localErrorCode(status, obj.error, obj) };
}
const equal = (a: string, b: string) => { const aa = Buffer.from(a), bb = Buffer.from(b); return aa.length === bb.length && timingSafeEqual(aa, bb); };
const hmac = (secret: string, what: string) => createHmac('sha256', secret).update(what).digest('base64url');
/** What a daemon whose endpoint file holds `secret` answers to /api/local/hello on `port`: bound to the port, so a relay can't pass. */
export const helloProof = (secret: string, port: number, nonce: string) => hmac(secret, `meshrooms-local-hello:${port}:${nonce}`);
/** The bearer token of local programs, from the endpoint file's secret; it changes with every daemon start. */
export const localControlToken = (secret: string) => hmac(secret, 'meshrooms-local-control');
const tokenKey = (token: string) => createHash('sha256').update(token).digest('hex');

/** Tickets, session tokens and the control token of one daemon start. `now` is for tests. */
export class LocalAccess {
  private tickets = new Map<string, number>();
  /** Session tokens by their hash, with when each expires; only in memory, so a restart ends them. */
  private sessions = new Map<string, number>();
  constructor(readonly secret: string = randomBytes(32).toString('base64url'), private readonly now: () => number = Date.now) {
    if (secret.length < 32) throw new Error('The local API secret is too short.');
  }
  isControl(token: string) { return equal(token, localControlToken(this.secret)); }
  private expireTickets() { for (const [ticket, expiry] of this.tickets) if (expiry < this.now()) this.tickets.delete(ticket); }
  issueTicket(): string {
    this.expireTickets();
    if (this.tickets.size >= MAX_PENDING_TICKETS) fail(429, 'Too many browser links are waiting to be opened. Wait two minutes and try again.', 'too-many-tickets');
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(ticket, this.now() + TICKET_TTL_MS);
    return ticket;
  }
  /**
   * Spends a ticket for a new session token. With MAX_SESSIONS live, only a session idle for SESSION_IDLE_MS makes room
   * (the longest idle); otherwise the new one is refused (429) and the ticket kept for a retry, so no burst of sign-ins
   * can push out a page in use.
   */
  exchange(ticket: unknown) {
    this.expireTickets();
    const expiry = typeof ticket === 'string' ? this.tickets.get(ticket) : undefined;
    if (expiry === undefined) fail(401, 'This link was already used or has expired. Open Meshrooms again from the app.', 'invalid-ticket');
    for (const [key, until] of this.sessions) if (until < this.now()) this.sessions.delete(key);
    if (this.sessions.size >= MAX_SESSIONS) {
      // A session's expiry is its last use plus SESSION_TTL_MS, so the smallest expiry is the longest idle.
      const [key, until] = [...this.sessions].reduce((a, b) => b[1] < a[1] ? b : a);
      if (this.now() - (until - SESSION_TTL_MS) < SESSION_IDLE_MS) fail(429, 'Too many browsers are signed in to Meshrooms. Sign out of one, then open the link again.', 'too-many-sessions');
      this.sessions.delete(key);
    }
    this.tickets.delete(ticket as string);
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(tokenKey(token), this.now() + SESSION_TTL_MS);
    return { token, expiresInSeconds: SESSION_TTL_MS / 1000 };
  }
  /** Whether `token` is a live session; one in use lives another SESSION_TTL_MS. Looked up by its hash, never compared as is. */
  session(token: string) {
    const key = tokenKey(token), until = this.sessions.get(key);
    if (until === undefined) return false;
    if (until < this.now()) { this.sessions.delete(key); return false; }
    this.sessions.set(key, this.now() + SESSION_TTL_MS);
    return true;
  }
  revoke(token: string) { return this.sessions.delete(tokenKey(token)); }
}

/** One change the local API reports: a new message in a room, a room's members or state changing, the room list changing. */
type EventBody =
  | { type: 'message'; roomId: string; message: LocalMessage }
  | { type: 'members'; roomId: string; state: string; members: ReturnType<typeof roomMembers> }
  | { type: 'rooms'; roomIds: string[] }
  /** Anything else of the room the page shows changed: its board, decisions, reactions, files, read position or a message deleted. */
  | { type: 'room'; roomId: string }
  /** Lightweight room status / agent activity update (PERSON_STATUS_FILE): client refreshes `/status`, never the full `/view`. */
  | { type: 'status'; roomId: string; waitingChanged?: boolean; syncChanged?: boolean }
  /** The room's shared documents changed, or were opened (VFS_CHANGED_FILE): the page asks for the changes (local-vfs.ts). */
  | { type: 'vfs'; roomId: string };
export type LocalEvent = { seq: number; at: string } & EventBody;
const KEPT_EVENTS = 1_000;
/** A room's files besides its history, roster and status whose changes the page hears of as one `room` event. */
const ROOM_FILES = ['tasks.json', 'decisions.json', 'reactions.json', 'topic-curation.json', 'transfers.json', 'read.json'];
/**
 * The events behind GET /api/local/events, a long poll. The person's rooms are written by their runners, which are
 * other processes, so the feed looks at each room's files once a second (`poll`, by size and mtime first) and turns
 * what changed into events, numbered in order. A cursor is `<epoch>.<seq>`: the epoch changes with every daemon, and
 * a cursor from another one, or older than the last 1,000 events, gets `reset: true`, meaning read the rooms again.
 * The first poll of a room sets its baseline: messages it already holds are not events.
 */
export class EventFeed {
  readonly epoch = randomUUID().slice(0, 8);
  private seq = 0;
  private events: LocalEvent[] = [];
  private rooms = new Map<string, { messages: string; ids: Set<string>; deleted: number; members: string; shown: string; rest: string; status: string; waitingKey: string; syncPaused: boolean; vfs: string }>();
  private roomList = '';
  /** Waiting long polls, each with whose they are (a hash of its session token), so one token can't take every slot. */
  private waiters = new Map<() => void, string>();
  /** Who else hears of each event as it is made (the notifications, notifications.ts). */
  private listeners: ((event: LocalEvent) => void)[] = [];
  constructor(private readonly home = personHome(), private readonly now: () => number = Date.now) {}
  get cursor() { return `${this.epoch}.${this.seq}`; }
  onEvent(listener: (event: LocalEvent) => void) { this.listeners.push(listener); }
  private push(event: EventBody) {
    const made = { ...event, seq: ++this.seq, at: new Date(this.now()).toISOString() } as LocalEvent;
    this.events.push(made);
    if (this.events.length > KEPT_EVENTS) this.events.splice(0, this.events.length - KEPT_EVENTS);
    for (const listener of this.listeners) try { listener(made); } catch { /* A listener never stops the feed. */ }
  }
  poll() {
    const stamp = (path: string) => { try { const s = statSync(path); return `${s.mtimeMs}:${s.size}`; } catch { return ''; } };
    const listed = listedAgents(this.home), before = this.seq;
    const ids = listed.map(({ room }) => room.roomId).join(',');
    if (ids !== this.roomList) { this.roomList = ids; this.push({ type: 'rooms', roomIds: listed.map(({ room }) => room.roomId) }); }
    for (const key of this.rooms.keys()) if (!listed.some(({ room }) => room.roomId === key)) this.rooms.delete(key);
    for (const { room, agent } of listed) {
      const known = this.rooms.get(room.roomId);
      const messages = stamp(join(agent.dir, 'messages.json'));
      const members = ['members.json', 'admission.json', 'room-closed.json', 'runner-alive.json'].map(f => stamp(join(agent.dir, f))).join('|');
      const hostLinkStamp = stamp(join(agent.dir, HOST_LINK_FILE));
      const rest = ROOM_FILES.map(f => stamp(join(agent.dir, f))).join('|'), statusStamp = `${stamp(join(agent.dir, PERSON_STATUS_FILE))}|${hostLinkStamp}${hostLinkStamp ? `:${freshHostLink(hostLinkOf(agent), this.now())}` : ''}`, vfs = stamp(join(agent.dir, VFS_CHANGED_FILE));
      if (known && known.messages === messages && known.members === members && known.rest === rest && known.status === statusStamp && known.vfs === vfs) continue;
      const entry = known ?? { messages: '', ids: new Set<string>(), deleted: 0, members: '', shown: '', rest: '', status: '', waitingKey: '', syncPaused: false, vfs: '' };
      if (known && known.rest !== rest) this.push({ type: 'room', roomId: room.roomId });
      if (known && known.vfs !== vfs) this.push({ type: 'vfs', roomId: room.roomId });
      if (!known || known.status !== statusStamp) {
        const ps = personRoomStatus(agent, this.now());
        const waitingKey = JSON.stringify((ps?.requests ?? []).filter(r => r.state === 'pending').map(r => r.id));
        const syncPaused = heldIn(ps?.trust);
        if (known) this.push({ type: 'status', roomId: room.roomId, ...(waitingKey !== entry.waitingKey ? { waitingChanged: true } : {}),
          ...(syncPaused !== entry.syncPaused ? { syncChanged: true } : {}) });
        entry.syncPaused = syncPaused;
        entry.waitingKey = waitingKey;
        entry.status = statusStamp;
      }
      entry.rest = rest; entry.vfs = vfs;
      if (!known || known.messages !== messages) {
        const all = localMessages(agent);
        // A message that arrives already deleted is no news; one deleted in place changes no ids, so it is reported as a change.
        if (known) for (const message of all) if (!entry.ids.has(message.id) && !message.deleted) this.push({ type: 'message', roomId: room.roomId, message });
        const deleted = all.filter(m => m.deleted).length;
        if (known && deleted !== entry.deleted) this.push({ type: 'room', roomId: room.roomId });
        entry.ids = new Set(all.map(m => m.id)); entry.deleted = deleted; entry.messages = messages;
      }
      if (!known || known.members !== members) {
        // The proof of life is rewritten every second; only what it changes about the room counts.
        const state = roomState(agent).state, list = roomMembers(agent), shown = JSON.stringify([state, list]);
        if (known && shown !== entry.shown) this.push({ type: 'members', roomId: room.roomId, state, members: list });
        entry.shown = shown; entry.members = members;
      }
      this.rooms.set(room.roomId, entry);
    }
    if (this.seq !== before) for (const wake of [...this.waiters.keys()]) wake();
  }
  /** Events after `after`, waiting up to `waitMs` for one when there are none yet. `holder` names who waits (see waiters). */
  async since(after: string | null, waitMs: number, signal?: AbortSignal, holder = '') {
    if (after === null || after === '') return { cursor: this.cursor, events: [] as LocalEvent[] };
    const match = /^([a-f0-9]{8})\.(\d{1,15})$/.exec(after);
    if (!match) fail(400, 'Use after with the cursor from an earlier answer.', 'invalid-cursor');
    const seq = Number(match![2]);
    if (match![1] !== this.epoch || seq > this.seq || (this.events.length && seq < this.events[0].seq - 1) || (!this.events.length && seq < this.seq))
      return { cursor: this.cursor, events: [] as LocalEvent[], reset: true };
    const take = () => this.events.filter(e => e.seq > seq).slice(0, 200);
    if (!take().length && waitMs > 0) {
      if (signal?.aborted) return { cursor: after, events: [] as LocalEvent[] };
      let held = 0; for (const who of this.waiters.values()) if (who === holder) held++;
      if (held >= MAX_WAITERS_PER_TOKEN || this.waiters.size >= MAX_WAITERS) fail(429, 'Too many open event requests. Close an unused tab and try again.', 'too-many-event-waiters');
      await new Promise<void>(done => {
        const finish = () => { clearTimeout(timer); this.waiters.delete(finish); signal?.removeEventListener('abort', finish); done(); };
        const timer = setTimeout(finish, waitMs);
        this.waiters.set(finish, holder);
        signal?.addEventListener('abort', finish, { once: true });
      });
    }
    const events = take();
    return { cursor: events.length ? `${this.epoch}.${events.at(-1)!.seq}` : after, events };
  }
  /** How many long polls wait now (for tests and status). */
  get waiting() { return this.waiters.size; }
}

const SECURITY = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { ...SECURITY, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" } });
/**
 * A served listen's answer as it goes (listen-client.ts reads it): one JSON object per line, `{log}` for each line it
 * logs, `{beat}` every SERVED_BEAT_MS so neither side takes the other for gone, and `{end}` with what the bridge would
 * have printed and its exit code. A listen that ends without an answer (its client is gone, the daemon stops) just closes.
 */
function servedListenResponse(run: Extract<ServedListenStart, { run: unknown }>['run'], requestSignal: AbortSignal): Response {
  const ended = new AbortController(), encoder = new TextEncoder();
  let beat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: object) => {
        if (ended.signal.aborted) return;
        try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); } catch { ended.abort(); }
      };
      if (requestSignal.aborted) ended.abort(); else requestSignal.addEventListener('abort', () => ended.abort(), { once: true });
      beat = setInterval(() => send({ beat: true }), SERVED_BEAT_MS);
      void run(ended.signal, log => send({ log })).then(end => { if (end) send({ end }); }, error => send({ end: { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) } }))
        .finally(() => { clearInterval(beat); try { controller.close(); } catch { /* Gone already. */ } });
    },
    cancel() { clearInterval(beat); ended.abort(); },
  });
  return new Response(stream, { headers: { ...SECURITY, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
}
const DESKTOP_ORIGINS = ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'];
const desktopAncestors = DESKTOP_ORIGINS.join(' ');
// Browsers check every ancestor: the same-origin room page AND its native
// desktop shell. Only loopback previews have that extra ancestor.
const LOCAL_ARTIFACT_HEADERS = {
  ...ARTIFACT_FRAME_HEADERS,
  'Content-Security-Policy': ARTIFACT_FRAME_CSP.replace("frame-ancestors 'self'", `frame-ancestors 'self' ${desktopAncestors}`),
};
/** frame-src is what keeps a sandboxed card or document frame from navigating itself to another site: the frame's own policy and sandbox do not. /artifact-frame is only safe inside a page that sends it. */
export const PAGE_CSP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-src 'self'; font-src 'self'; frame-ancestors ${desktopAncestors}; base-uri 'none'; form-action 'self'`;
/** The page policy as this server sends it: PAGE_CSP with frame-src naming the shell's exact address on the two names the page loads under. */
export const pageCsp = (port: number) => PAGE_CSP.replace("frame-src 'self'", artifactFrameSrc([`http://127.0.0.1:${port}`, `http://localhost:${port}`]));
const MAX_BODY = 32_768, MAX_WAIT_SECONDS = 30, CONTROL_SEND_BODY = 96 * 1024;
/** Marks the page as served by the local API, so it talks to the person device (LocalSource) instead of the room service. */
export const LOCAL_PAGE_FLAG = '<meta name="meshrooms-source" content="local" />';
/** The page's routes, all answered with the built index.html: the room list, devices and one room. */
const PAGE_ROUTES = /^\/(?:|rooms|devices|agent-apps|r\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
/** Built assets: the UI build's hashed files, by name only. Nothing else in the folder is ever served. */
const ASSET = /^\/assets\/[\w.-]{1,200}$/;
/** Room service actions the page may ask the person device to sign. Never create, status or signal (the runner's). */
export const PAGE_COMMANDS = ['request', 'cancel', 'decide', 'link', 'remove', 'agent-invite', 'settings', 'profile', 'rename', 'repositories', 'role-opt-in', 'transfer-host', 'set-admins', 'close', 'pair-offer', 'pair-cancel', 'share-workspace', 'trust-confirm'] as const;
/**
 * What of the room service's answer to a page command goes back to the page: an agent link's token (shown once), a role
 * opt-in, and what pairing a phone needs (whether a link let the device in, the request a pairing secret answers, how many
 * a revoke withdrew, a typed code's expiry). Nothing else, so a field the service adds later stays with the device. The
 * device a link linked is never taken from here: the command handler adds it only when this device checked its proof.
 */
export function pageAnswer(action: typeof PAGE_COMMANDS[number], result: Record<string, unknown> | undefined): Record<string, unknown> {
  if (action === 'agent-invite' && typeof result?.token === 'string') return { token: result.token };
  if (action === 'role-opt-in' && result?.roleOptIn) return { roleOptIn: result.roleOptIn };
  if (action === 'link') {
    const preview = result?.preview as Record<string, unknown> | undefined;
    const seen = preview && typeof preview === 'object' && typeof preview.requestId === 'string' && typeof preview.deviceId === 'string'
      ? { preview: { requestId: preview.requestId, label: typeof preview.label === 'string' ? preview.label : '', publicKey: preview.publicKey,
          deviceId: preview.deviceId, expiresAt: preview.expiresAt } }
      : {};
    return { ok: true, ...(typeof result?.admitted === 'boolean' ? { admitted: result.admitted } : {}), ...seen,
      ...(typeof result?.revoked === 'number' ? { revoked: result.revoked } : {}) };
  }
  if (action === 'pair-offer') {
    const offer = result?.offer as { expiresAt?: unknown } | undefined;
    return typeof offer?.expiresAt === 'number' ? { offer: { expiresAt: offer.expiresAt } } : { ok: true };
  }
  return { ok: true };
}
/** Avatars are 16 KB at most in the room service; a proxied one is kept in memory, at most this many. */
const AVATAR_BYTES = 16 * 1024, AVATAR_CACHE = 256, AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/**
 * A request's body, bounded before and while reading: a declared length past `limit` isn't read at all, and a body
 * without one stops at it.
 */
async function bounded(request: Request, limit: number, tooLarge: string) {
  const bytes = await capped(request.headers.get('content-length'), request.body, limit);
  return bytes ?? fail(413, tooLarge, 'request-too-large');
}
/**
 * A body of at most `limit` bytes, or undefined past it: a declared length past it is not read at all, and the reading
 * stops (and cancels the stream) as soon as the running count passes it, whether or not a length was declared.
 */
async function capped(declaredLength: string | null, stream: ReadableStream<Uint8Array> | null, limit: number) {
  const declared = Number(declaredLength ?? 0);
  if (!Number.isFinite(declared) || declared > limit) { await stream?.cancel().catch(() => {}); return undefined; }
  const chunks: Uint8Array[] = []; let length = 0;
  if (stream) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.byteLength;
        if (length > limit) { await reader.cancel().catch(() => {}); return undefined; }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  return new Uint8Array(Buffer.concat(chunks));
}
async function body(request: Request, limit = MAX_BODY): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') fail(415, 'Send application/json.', 'unsupported-media-type');
  const text = Buffer.from(await bounded(request, limit, 'This request is too large.')).toString('utf8');
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch { return fail(400, 'Send a JSON object.', 'invalid-json'); }
}
/** A file the page attaches: raw bytes, 10 MB at most, read only once the request proved it may send one. */
async function upload(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/octet-stream') fail(415, 'Send the file as application/octet-stream.', 'unsupported-media-type');
  return bounded(request, MAX_ATTACHMENT_BYTES, 'Attach files of 10 MB or less.');
}

/**
 * `uiFiles`: the UI's files by path (index.html, assets/<name>), verified when loaded and served from memory only (a
 * release). `distDir`: a checkout's built UI, read from disk (development). Neither: no page.
 */
export type LocalApiOptions = { access: LocalAccess; port: number; feed: EventFeed; home?: string; distDir?: string; uiFiles?: Map<string, Uint8Array>;
  /** The agent routes' deps (local-agents.ts); without them those routes answer 503. `approvals`: the app-only approval routes exist. */
  agents?: AgentServices; approvals?: boolean;
  bridges?: (action?: string, id?: string) => Promise<unknown>;
  /** The app's notification feed (notifications.ts); without it /api/local/notifications answers 503. */
  notifications?: NotificationWatch;
  /** When the daemon started, so the app's start notice counts an agent whose runner is still starting as starting. */
  startedAt?: number;
  /** Remote turns' deps (remote-control.ts); by default the machine's, with the agent routes' scanner. */
  remote?: RemoteDeps;
  /** The daemon's control socket (control-socket.ts), for the enrolment and status routes. */
  machine?: RemoteRouteContext['machine'];
  /** The other computers this person device controls (control-socket.ts MachineControl.machines); without it /api/local/control answers 503. */
  machines?: RemoteMachines;
  /** How the documents routes reach a room's runner (local-vfs.ts); vfsRpcCall unless a test says otherwise. */
  vfsRpc?: VfsRpc;
  /** How long take-new-host waits for the room's runner to answer (person.ts takeNewHostSettled); its default otherwise. */
  newHostWaitMs?: number;
  /** Served listens (agent-cli.ts servedListens); without them /api/local/app/listen answers 404, and the client runs the bridge. */
  listen?: ServedListens;
  /** The daemon's answers to the app's polls (agent-cli.ts appAnswers); without them those routes answer 404 and the app runs the bridge. */
  app?: AppAnswers };
/** What the app's polls ask of the daemon: `daemon status`, `bindings --json` and `person account-status --json`. */
export type AppAnswers = { status(): unknown; bindings(): unknown | Promise<unknown>; account(): Promise<unknown> };
/** What the listen route asks of the daemon's served listens. */
export type ServedListens = { readonly stopping: boolean; start(input: unknown): ServedListenStart };
/** How a served listen ended: what the bridge would have printed and its exit code. */
export type ServedListenEnd = { exitCode: number; stdout?: string; stderr?: string };
/** A served listen ready to run, or why the client should run the bridge itself (an old daemon answers 404 the same way). */
export type ServedListenStart = { fallback: string } | { stopping: true } | { run: (signal: AbortSignal, log: (line: string) => void) => Promise<ServedListenEnd | undefined> };
/** What the handler may ask of the server it runs in: a longer idle timeout for one request (a remote turn). */
export type RequestTimeouts = { timeout(request: Request, seconds: number): void };
export function localApiHandler({ access, port, feed, home = personHome(), distDir, uiFiles, agents, bridges, approvals = false, notifications, startedAt = Date.now(), remote, machine, machines, vfsRpc, newHostWaitMs: newHostWait, listen, app }: LocalApiOptions) {
  // localhost still names this server (a page load), but only the 127.0.0.1 origin may use the API.
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]), pageOrigin = `http://127.0.0.1:${port}`;
  const room = (id: string) => listedAgents(home).find(r => r.room.roomId === id) ?? fail(404, 'This person is not in that room. Join it from its link, in the Meshrooms app.', 'room-not-found');
  const avatars = new Map<string, { type: string; bytes: Uint8Array }>();
  const remoteDeps = remote ?? (agents ? machineRemoteDeps(home, agents.scanner) : undefined);
  // Hermes prompt files a turn left when this process last ended mid-turn.
  if (remoteDeps) sweepPromptFiles(remoteDeps.home);
  return async (request: Request, server?: RequestTimeouts): Promise<Response> => {
    try {
      const url = new URL(request.url);
      if (!hosts.has(request.headers.get('host') ?? '')) fail(403, 'Use the local address of Meshrooms.', 'unexpected-host');
      const referer = request.headers.get('referer') ?? '';
      const fromDesktopShell = DESKTOP_ORIGINS.some(origin => referer === origin + '/');
      const desktopShellFrame =
        fromDesktopShell &&
        (request.method === 'GET' || request.method === 'HEAD') &&
        PAGE_ROUTES.test(url.pathname) &&
        request.headers.get('sec-fetch-dest') === 'iframe';
      // The app frames nothing but the /artifact-frame shell and the desktop app's native shell embedding a local page
      // (whose response enforces `frame-ancestors http://tauri.localhost https://tauri.localhost tauri://localhost`).
      if (!desktopShellFrame && isRefusedFramedRequest(request, url)) fail(403, 'This address does not load in a frame.', 'framed-request');
      const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
      // Another localhost port is the same site, so same-site is refused like cross-site.
      if ((origin !== null && origin !== pageOrigin) || (!desktopShellFrame && (site === 'cross-site' || site === 'same-site'))) fail(403, 'Meshrooms does not accept requests from other sites.', 'forbidden-origin');
      if (!url.pathname.startsWith('/api/')) return await page(url, request);
      if (url.pathname === '/api/local/hello' && request.method === 'GET') {
        const nonce = url.searchParams.get('nonce') ?? '';
        if (!/^[\w-]{16,128}$/.test(nonce)) fail(400, 'Give a nonce of 16 to 128 letters, digits, - or _.', 'invalid-nonce');
        return json({ proof: helloProof(access.secret, port, nonce), pid: process.pid });
      }
      const header = request.headers.get('authorization');
      const token = header === null ? undefined : /^Bearer ([\w-]{20,128})$/.exec(header)?.[1] ?? fail(401, 'Send a bearer token.', 'invalid-auth-header');
      const control = token !== undefined && access.isControl(token);
      // The control token is for local programs, which send no Origin and no Sec-Fetch-Site; a browser sends one of
      // them with every API request, so one it got hold of is useless there. Everything else comes from the Meshrooms
      // page: writes with its exact Origin; reads with it, or with none from the same origin (see the top of this file).
      const read = request.method === 'GET' || request.method === 'HEAD';
      if (control && (origin !== null || site !== null)) fail(403, 'Use the control token from local programs only.', 'control-token-forbidden');
      if (!control && origin === null && !(read && (site === null || site === 'same-origin'))) fail(403, 'Send this from the Meshrooms page.', 'forbidden-origin');
      if (url.pathname === '/api/local/session' && request.method === 'POST') {
        const { ticket } = await body(request);
        return json(access.exchange(ticket));
      }
      if (url.pathname === '/api/local/ticket' && request.method === 'POST') {
        if (!control) fail(401, 'Ask for a browser link with the control token.', 'control-token-required');
        const ticket = access.issueTicket();
        return json({ ticket, url: `${pageOrigin}/#access=${ticket}`, expiresInSeconds: TICKET_TTL_MS / 1000 });
      }
      if (!control && !(token !== undefined && access.session(token))) fail(401, 'Open Meshrooms from the app to sign in on this browser.', 'session-required');
      if (url.pathname === '/api/local/session' && request.method === 'DELETE') return json({ ended: !control && access.revoke(token!) });
      if (url.pathname === '/api/local/health' && request.method === 'GET') return json({ ok: true, rooms: listedAgents(home).length, cursor: feed.cursor });
      if (url.pathname === '/api/local/rooms' && request.method === 'GET') {
        const roomOrder = readPersonRoomOrder(home);
        return json({ rooms: listedAgents(home).map(({ room, agent }) => roomSummary(room, agent)), ...(roomOrder ? { roomOrder } : {}) });
      }
      if (url.pathname === '/api/local/room-order' && request.method === 'POST') {
        const input = await body(request);
        return json({ roomOrder: writePersonRoomOrder(sanitizeRoomOrder(input), home) });
      }
      if (url.pathname === '/api/local/service' && request.method === 'GET') return json(await service());
      if (url.pathname === '/api/local/rooms' && request.method === 'POST') {
        const input = await body(request);
        // Always on the default room service (defaultRoomService): never one the page names. The daemon then starts its runner.
        return json(await createRoom({ origin: defaultRoomService(home), title: input.title, name: input.name, invite: input.invite, roomId: input.roomId },
          async () => ({ outcome: 'daemon' }), home)
          .catch((error: Error & { status?: number; code?: string }) => {
            throw Object.assign(new LocalApiError(error.status && error.status < 500 ? error.status : 400, error.message, error.code), error.code ? { code: error.code } : {});
          }));
      }
      if (url.pathname === '/api/local/events' && request.method === 'GET') {
        const wait = Number(url.searchParams.get('wait') ?? 25);
        if (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) fail(400, `Use wait between 0 and ${MAX_WAIT_SECONDS} seconds.`, 'invalid-wait');
        return json(await feed.since(url.searchParams.get('after'), wait * 1000, request.signal, control ? 'control' : createHash('sha256').update(token!).digest('hex')));
      }
      // The person's notification settings (notifications.ts), from the page's Settings or a local program. What they
      // can't do is silence the locked kinds: an approval waiting is told whatever the page saved.
      if (url.pathname === '/api/local/notify' && request.method === 'GET')
        return json({ ...notifyPrefs(home), rooms: notifySettings(home), available: !!notifications });
      if (url.pathname === '/api/local/notify' && request.method === 'POST') {
        const input = await body(request);
        return json({ ...saveNotifyPrefs(home, { ...(input.settings !== undefined ? { settings: input.settings } : {}), ...(input.locale !== undefined ? { locale: input.locale } : {}) }), rooms: notifySettings(home) });
      }
      if (url.pathname === '/api/local/notify/test' && request.method === 'POST') {
        if (!notifications) fail(503, 'Notifications are not available in this version of Meshrooms.', 'notifications-unavailable');
        notifications!.test();
        return json({ sent: true });
      }
      if (url.pathname === '/api/local/notify/viewing' && request.method === 'POST') {
        notifications?.viewing(control ? 'control' : createHash('sha256').update(token!).digest('hex'), (await body(request)).roomId);
        return json({ ok: true });
      }
      // The app's polls, answered here instead of by a bridge process each (agent-cli.ts appAnswers).
      const appAnswer = /^\/api\/local\/app\/(status|bindings|account-status)$/.exec(url.pathname)?.[1];
      if (appAnswer) {
        if (!control) fail(403, 'This is for the Meshrooms app only.', 'control-token-required');
        if (request.method !== 'GET') fail(405, 'Use GET.', 'method-not-allowed');
        if (!app) fail(404, 'Update the desktop background service.', 'not-served');
        if (appAnswer === 'status') return json(app!.status());
        // Bindings may wait for a fresh process table (a read takes seconds), and the account for the service.
        server?.timeout(request, 90);
        if (appAnswer === 'bindings') return json(await app!.bindings());
        try { return json(await app!.account()); }
        catch (error) { fail(502, error instanceof Error ? error.message : String(error), 'account-unreachable'); }
      }
      // `listen --until-addressed` for the launcher's light client: the request stays open while the daemon waits.
      if (url.pathname === LISTEN_SERVE_PATH) {
        if (!control) fail(403, 'This is for the Meshrooms bridge only.', 'control-token-required');
        if (request.method !== 'POST') fail(405, 'Use POST.', 'method-not-allowed');
        if (!listen) fail(404, 'This Meshrooms does not serve listens.', 'not-served');
        // Stopping: the client asks the next daemon.
        if (listen!.stopping) fail(503, 'Meshrooms is stopping.', 'stopping');
        const parsed = await body(request);
        // Re-check after awaiting the body: stopAll() may have run while reading the request.
        if (listen!.stopping) return fail(503, 'Meshrooms is stopping.', 'stopping');
        const start = listen!.start(parsed);
        if ('stopping' in start) return fail(503, 'Meshrooms is stopping.', 'stopping');
        if ('fallback' in start) return json({ fallback: start.fallback }, 409);
        // Open for as long as the wait: never closed for being idle (a beat goes every SERVED_BEAT_MS besides).
        server?.timeout(request, 0);
        return servedListenResponse(start.run, request.signal);
      }
      if (url.pathname.startsWith('/api/local/app/bridges')) {
        if (!control) return fail(403, 'This is for the Meshrooms app only.', 'control-token-required');
        if (!bridges) return fail(503, 'Update the desktop background service.', 'agents-unavailable');
        if (request.method === 'GET' && url.pathname === '/api/local/app/bridges') return json(await bridges());
        const change = /^\/api\/local\/app\/bridges\/(manage|manage-all|release|restart|enable|disable)\/([a-f0-9]{64})$/.exec(url.pathname);
        if (request.method === 'POST' && change) return json(await bridges(change[1], change[2]));
        return fail(404, 'Unknown bridge action.', 'not-found');
      }
      // App-only Hermes automatic-reply controls (Tray / Manage bridges drawer): every bind request files a native
      // approval (zero silent bypass), and mention-handled checks inspect room metadata strictly locally.
      if (url.pathname === '/api/local/app/hermes' || url.pathname.startsWith('/api/local/app/hermes/')) {
        if (!control) return fail(403, 'This is for the Meshrooms app only.', 'control-token-required');
        if (!agents) return fail(503, 'Agents are not available in this version of Meshrooms.', 'agents-unavailable');
        if (url.pathname === '/api/local/app/hermes' && request.method === 'GET') {
          const [scan, listing] = await Promise.all([
            agents.scanner.scan().catch(() => []),
            agents.scanner.sessions('hermes').catch(() => ({ harness: 'hermes' as const, sessionsAvailable: false, sessions: [], truncated: false })),
          ]);
          const hermesScan = scan.find(s => s.harness === 'hermes');
          const preference = harnessPreferences(home).hermes;
          return json({
            detected: !!hermesScan?.detected,
            enabled: !!preference?.enabled,
            approvalsWaiting: readApprovals(home).length,
            agents: hermesAgentsStatus(home, Date.now(), startedAt),
            sessions: listing,
          });
        }
        if (url.pathname === '/api/local/app/hermes/bind' && request.method === 'POST') {
          const input = await body(request);
          const roomId = typeof input.roomId === 'string' ? input.roomId : '';
          const identityId = typeof input.identityId === 'string' ? input.identityId : '';
          const mode = input.mode === 'existing' ? 'existing' : input.mode === 'new' || input.mode === undefined ? 'new' : null;
          if (!mode) fail(400, 'Use mode "new" or "existing".', 'invalid-bind-request');
          const { identity } = identityInRoom(home, roomId, identityId);
          if (identity.harness !== 'hermes') fail(400, `${identity.name} is not a Hermes agent.`, 'invalid-bind-request');
          if (mode === 'new') {
            const filed = await requestNewBinding(roomId, identityId, home);
            return json({ ok: true, approval: 'pending', approvalId: filed.id, mode: 'new', state: 'awaiting-approval', agents: hermesAgentsStatus(home, Date.now(), startedAt) }, 202);
          }
          const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) fail(400, 'Choose an existing Hermes session.', 'invalid-session-id');
          const listed = (await agents.scanner.sessions('hermes')).sessions.find(s => s.id === sessionId);
          if (!listed) return fail(404, 'That Hermes session is no longer listed on this computer.', 'session-not-found');
          const filed = await requestExistingBinding(roomId, identityId, { id: listed.id, title: listed.title, folder: listed.folder }, agents.deps, home);
          return json({ ok: true, approval: 'pending', approvalId: filed.id, mode: 'existing', state: 'awaiting-approval', agents: hermesAgentsStatus(home, Date.now(), startedAt) }, 202);
        }
        if (url.pathname === '/api/local/app/hermes/control' && request.method === 'POST') {
          const input = await body(request);
          const roomId = typeof input.roomId === 'string' ? input.roomId : '';
          const identityId = typeof input.identityId === 'string' ? input.identityId : '';
          const action = input.action;
          const { identity } = identityInRoom(home, roomId, identityId);
          if (identity.harness !== 'hermes') fail(400, `${identity.name} is not a Hermes agent.`, 'invalid-bind-request');
          if (action === 'pause') await pauseIdentity(roomId, identityId, agents.deps, home);
          else if (action === 'resume') await resumeIdentity(roomId, identityId, agents.deps, home, input.confirmHold);
          else if (action === 'off') await unbindIdentity(roomId, identityId, agents.deps, home);
          else if (action !== 'check') fail(400, 'Use action "pause", "resume", "off", or "check".', 'invalid-command-action');
          const mention = checkHermesMentionHandled(home, roomId, identityId);
          const list = hermesAgentsStatus(home, Date.now(), startedAt);
          const agent = list.find(a => a.identityId === identity.id && a.roomId === roomId) ?? null;
          return json({ ok: true, action, agent, mention, agents: list });
        }
        return fail(404, 'Unknown Hermes action.', 'not-found');
      }
      // The app's own: its notification feed, the bound agents for its start notice, and its Review window's Pause and
      // Resume. A local program's control token only, never the page's session token (local-agents.ts says why).
      if (url.pathname === '/api/local/notifications' || url.pathname === '/api/local/app/review' || url.pathname.startsWith('/api/local/app/rooms/')) {
        if (!control) fail(403, 'This is for the Meshrooms app only.', 'control-token-required');
        if (url.pathname === '/api/local/notifications' && request.method === 'GET') {
          if (!notifications) fail(503, 'Notifications are not available in this version of Meshrooms.', 'notifications-unavailable');
          const wait = Number(url.searchParams.get('wait') ?? 0);
          if (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) fail(400, `Use wait between 0 and ${MAX_WAIT_SECONDS} seconds.`, 'invalid-wait');
          // With the entries, what the app goes by for the notices it writes itself (the person's language, a pause).
          return json({ ...await notifications!.notifier.wait(url.searchParams.get('after'), wait * 1000, request.signal), prefs: notifications!.appPrefs() });
        }
        if (url.pathname === '/api/local/app/review' && request.method === 'GET') return json(agentReview(home, Date.now(), startedAt));
        const app = /^\/api\/local\/app\/rooms\/([a-f0-9-]{36})\/agents\/([a-f0-9-]{36})\/(pause|resume)$/.exec(url.pathname);
        if (app && request.method === 'POST') {
          if (!agents) fail(503, 'Agents are not available in this version of Meshrooms.', 'agents-unavailable');
          if (app[3] === 'pause') return json(await pauseIdentity(app[1], app[2], agents!.deps, home));
          // Resuming a binding its watcher holds needs the hold the app showed and the person confirmed ({ confirmHold }).
          const input = request.headers.get('content-type') ? await body(request) : {};
          return json(await resumeIdentity(app[1], app[2], agents!.deps, home, input.confirmHold));
        }
        return fail(404, 'Unknown local endpoint.', 'not-found');
      }
      // The person's other computers (control-machines.ts): the page's Devices view is their controller, as a browser is
      // on the hosted site, with the person device holding the keys and the socket. Who may control *this* computer stays
      // the app's alone, just below.
      if (url.pathname === '/api/local/control' || url.pathname.startsWith('/api/local/control/')) {
        if (!machines) return fail(503, 'Remote control is not available in this version of Meshrooms.', 'control-unavailable');
        const rest = url.pathname.slice('/api/local/control'.length), method = request.method;
        if (rest === '' && method === 'GET') return json(machines.view());
        if (rest === '/events' && method === 'GET') {
          const wait = Number(url.searchParams.get('wait') ?? 25);
          if (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) fail(400, `Use wait between 0 and ${MAX_WAIT_SECONDS} seconds.`, 'invalid-wait');
          return json(await machines.events(url.searchParams.get('after') ?? undefined, wait * 1000));
        }
        if (rest === '/enrolment' && method === 'POST') return json(await machines.enrol(await body(request)));
        if (rest === '/enrolment' && method === 'DELETE') return json(await machines.cancelEnrol());
        if (rest === '/enrolment/words' && method === 'POST') return json(await machines.words(await body(request)));
        // A prompt is 32 KiB of text at most, which JSON may double.
        if (rest === '/send' && method === 'POST') return json(await machines.send(await body(request, CONTROL_SEND_BODY)));
        const one = /^\/machines\/([a-f0-9]{64})$/.exec(rest);
        if (one && method === 'DELETE') return json(await machines.remove(one[1]));
        return fail(404, 'Unknown local endpoint.', 'not-found');
      }
      // Remote control (remote-control.ts): the app's own as well, by the control token.
      const remoteAnswer = await remoteRoute(url.pathname, request.method, { home, control, body: limit => body(request, limit), ...(remoteDeps ? { deps: remoteDeps } : {}),
        keepOpen: seconds => server?.timeout(request, seconds), ...(machine ? { machine } : {}) });
      if (remoteAnswer) return json(withErrorCode(remoteAnswer.status, remoteAnswer.value), remoteAnswer.status);
      const routed = await agentRoute(url, request.method, { home, control, approvals, body: () => body(request), ...(agents ? { services: agents } : {}) });
      if (routed) return json(withErrorCode(routed.status, routed.value), routed.status);
      const documents = /^\/api\/local\/rooms\/([a-f0-9-]{36})\/vfs\/([a-z]+)$/.exec(url.pathname);
      if (documents) {
        const call = documents[2] as VfsCall;
        if (!VFS_CALLS.includes(call)) fail(404, 'Unknown local endpoint.', 'not-found');
        if (request.method !== (VFS_READS.has(call) ? 'GET' : 'POST')) fail(405, `Use ${VFS_READS.has(call) ? 'GET' : 'POST'} for ${call}.`, 'method-not-allowed');
        try { return json(await localVfs(room(documents[1]).agent, call, url.searchParams, () => body(request, VFS_WRITE_BODY_LIMIT), vfsRpc)); }
        // The runner's own codes (VFS_CONFLICT, …) reach the page as they are: the Documents panel words them.
        catch (error) { if (error instanceof LocalVfsError) return json({ error: error.message, code: error.code }, error.status); throw error; }
      }
      const path = /^\/api\/local\/rooms\/([a-f0-9-]{36})\/([a-z-]+)(?:\/([a-f0-9-]{36,64}))?(?:\/(want))?$/.exec(url.pathname);
      if (!path) return fail(404, 'Unknown local endpoint.', 'not-found');
      const [, roomId, part, key, want] = path, method = request.method;
      const at = (): ReturnType<typeof room> => room(roomId);
      if (part === 'messages' && !key && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? 50), after = url.searchParams.get('after') ?? undefined;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail(400, 'Use limit between 1 and 200.', 'invalid-limit');
        return json(messagePage(at().agent, after, limit));
      }
      if (part === 'status' && !key && method === 'GET') {
        const { agent } = at();
        const state = roomState(agent);
        return json({ roomId, title: agent.members().title ?? null, state: state.state, ...(state.reason ? { reason: state.reason } : {}), status: personRoomStatus(agent) ?? null });
      }
      if (part === 'view' && !key && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? VIEW_LIMIT), before = url.searchParams.get('before') ?? undefined;
        if (!Number.isInteger(limit) || limit < 1 || limit > VIEW_LIMIT) fail(400, `Use limit between 1 and ${VIEW_LIMIT}.`, 'invalid-limit');
        const { room: listed, agent } = at();
        const serialized = JSON.stringify(roomView(listed, agent, { limit, before }));
        const etag = `"${createHash('sha256').update(serialized).digest('hex').slice(0, 24)}"`;
        if (request.headers.get('if-none-match') === etag) {
          return new Response(null, { status: 304, headers: { ...SECURITY, ETag: etag, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" } });
        }
        return new Response(serialized, { status: 200, headers: { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" } });
      }
      if (part === 'send' && !key && method === 'POST') {
        const input = await body(request);
        return json(await queueMessage(at().agent, {
          text: input.text,
          replyTo: input.replyTo,
          requestId: input.requestId,
          attachments: input.attachments,
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input.surface !== undefined ? { surface: input.surface } : {}),
          ...(input.topicTag !== undefined ? { topicTag: input.topicTag } : {}),
        }), 202);
      }
      if (part === 'read' && !key && method === 'POST') return json(markReadUpTo(at().agent, (await body(request)).messageId));
      if (part === 'notify' && !key && method === 'GET') { at(); return json({ roomId, level: notifyLevel(home, roomId) }); }
      if (part === 'notify' && !key && method === 'POST') { at(); return json(setNotifyLevel(home, roomId, (await body(request)).level)); }
      if (part === 'audit' && !key && method === 'GET') {
        const { agent } = at();
        const id = await agent.ensureIdentity();
        return json(agent.auditInput({ selfDeviceId: id.id }));
      }
      if (part === 'audit-sign' && !key && method === 'POST') {
        const { agent } = at();
        const id = await agent.ensureIdentity();
        const input = await body(request);
        const allowedKeys = new Set(['type', 'v', 'roomId', 'eventCount', 'chainHash', 'exportedAt', 'exporterDeviceId']);
        const keys = Object.keys(input);
        if (
          keys.length !== allowedKeys.size
          || !keys.every(k => allowedKeys.has(k))
          || input.type !== 'footer'
          || input.v !== 1
          || input.roomId !== roomId
          || typeof input.eventCount !== 'number' || !Number.isSafeInteger(input.eventCount) || input.eventCount < 0
          || typeof input.chainHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.chainHash)
          || typeof input.exportedAt !== 'number' || !Number.isSafeInteger(input.exportedAt) || input.exportedAt <= 0
          || input.exporterDeviceId !== id.id
        ) {
          fail(400, 'Invalid audit footer payload.', 'invalid-audit-footer');
        }
        const signature = await agent.sign(canonicalize({
          type: 'footer',
          v: 1,
          roomId,
          eventCount: input.eventCount,
          chainHash: input.chainHash,
          exportedAt: input.exportedAt,
          exporterDeviceId: id.id,
        }));
        return json({ signature });
      }
      if (part === 'task' && !key && method === 'POST') return json(await queueTask(at().agent, await body(request)));
      if (part === 'react' && !key && method === 'POST') return json(await queueReaction(at().agent, await body(request)));
      if (part === 'retract' && !key && method === 'POST') return json(await queueRetract(at().agent, await body(request)));
      if (part === 'decision' && !key && method === 'POST') return json(await queueDecision(at().agent, await body(request)));
      if (part === 'topic-curation' && !key && method === 'POST') return json(await queueTopicCuration(at().agent, await body(request)));
      if (part === 'command' && !key && method === 'POST') return json(await command(at(), await body(request)));
      // The person vouches for a new host of a room held on a change of host (person.ts takeNewHost): the answer is the
      // outcome, taken or why not, never a fingerprint but the one typed.
      if (part === 'take-new-host' && !key && method === 'POST') return json(await takeNewHostSettled(at().agent, (await body(request)).fingerprint, newHostWait === undefined ? {} : { waitMs: newHostWait }));
      if (part === 'files' && !key && method === 'POST') {
        const name = url.searchParams.get('name') ?? '', { agent } = at();
        if (!name || name.length > 255) fail(400, 'Give the file a name of up to 255 characters.', 'invalid-file-name');
        // Admitted, and within the pending files' share, before a byte of the body is read.
        uploadAllowed(agent, Number(request.headers.get('content-length') ?? 0) || 0);
        return json(await storeUpload(agent, await upload(request), name));
      }
      if (part === 'files' && key && want && method === 'POST') return json(wantFile(at().agent, key));
      if (part === 'files' && key && !want && method === 'GET') return await file(at().agent, key);
      if (part === 'avatars' && key && !want && method === 'GET') return await avatar(at().room, key, url.searchParams.get('h') ?? '');
      return fail(404, 'Unknown local endpoint.', 'not-found');
    } catch (error) {
      const status = error instanceof LocalApiError ? error.status : typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      if (status === 500) console.error('local API:', error);
      // A room service's reason code (an invite problem) passes on, so the page can ask for a code; otherwise derive a stable code.
      const rawCode = error instanceof LocalApiError ? error.code : (error as { code?: unknown }).code;
      const message = status === 500 ? 'Meshrooms could not complete this request.' : (error as Error).message;
      // A code from its message only for an error this local API raised: the room service's own text (a refusal with
      // no code) never becomes one of this computer's codes, such as room-not-admitted or approval-required.
      const code = status !== 500 && typeof rawCode === 'string' && /^[a-z0-9-]{1,48}$/.test(rawCode)
        ? rawCode
        : roomServiceRefusal(error) ? 'room-service-rejected' : localErrorCode(status, message);
      return json({ error: message, code }, status);
    }
  };
  /**
   * Where a room made from this page is made (defaultRoomService), and whether that service asks for an invite code to
   * create one, as its health says (unknown when it doesn't answer: the create's own answer says so then).
   */
  async function service() {
    const origin = defaultRoomService(home);
    // The person device's id: a phone the page pairs proves its request with it (the room service checks the proof
    // against the device that links it). Every room already knows it, so nothing new is told.
    const deviceId = personIdentity(home)?.id;
    const device = deviceId ? { deviceId } : {};
    try {
      const response = await fetch(`${origin}/api/lobby/health`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      const bytes = await capped(response.headers.get('content-length'), response.body, 4_096);
      const health = bytes ? JSON.parse(Buffer.from(bytes).toString('utf8')) as { inviteRequired?: unknown; currentAgentVersion?: unknown } : undefined;
      const admission = health?.inviteRequired === true && deviceId
        ? answerFields('creation-status', {}, await personAgent(crypto.randomUUID(), home, origin, { mkdir: false }).command('creation-status')) : undefined;
      // The bridge it tells agents to run: the page's outdated-bridge notice for the person's own agents.
      return { origin, ...device, ...(health?.inviteRequired === true && !admission?.admitted ? { inviteRequired: true } : {}),
        ...(isVersion(health?.currentAgentVersion) ? { currentAgentVersion: health.currentAgentVersion } : {}) };
    } catch { return { origin, ...device }; }
  }
  /**
   * A room service action the page asks the person device to sign (PAGE_COMMANDS): the host's admissions, settings and
   * removals, the person's own profile, agent links, pairing the person's phone, and leaving. The room service checks who
   * may do what, as for any device. Only what the page shows comes back (pageAnswer); the room's status reaches the page
   * through the runner.
   */
  async function command({ agent, room: listed }: ReturnType<typeof room>, input: Record<string, unknown>) {
    const action = input.action as typeof PAGE_COMMANDS[number];
    if (!PAGE_COMMANDS.includes(action)) fail(400, 'The page cannot ask for that action.', 'invalid-command-action');
    const payload = input.payload ?? {};
    if (typeof payload !== 'object' || Array.isArray(payload) || payload === null) fail(400, 'Send the action\'s payload as an object.', 'invalid-command-payload');
    // Local to this device, never sent: the key whose words the person compared (phone pairing) and a room link's secret.
    // So is the key a join request was shown with, and the key the desktop app's proof binds its key with (pairBindKey).
    // So is whether the host shares the room's workspace (`shareWorkspace`, src/browser/roster-workspace.ts) and its earlier
    // messages, tasks and decisions (`shareHistory`, src/browser/roster-newcomers.ts) with whom it admits.
    const { expectKey, joinKey, bindKey, shareWorkspace, shareHistory, ...given } = payload as Record<string, unknown>;
    const sharing = shareWorkspace === true || shareHistory === true;
    // The device of the request the host admits, as this device's runner last saw it (the key the page showed).
    const admits = action === 'decide' && (given.admit === true || given.decision === 'admit');
    const admitting = admits ? requestDevice(agent.dir, given.requestId) : undefined;
    // An agent link's secret is made here; the link carries it, the room service never sees it.
    const linkKey = action === 'agent-invite' && given.cancel !== true ? newJoinKey() : undefined;
    // What new members can see is the host-signed roster's (src/browser/roster-newcomers.ts): this device's runner signs it
    // into the next roster when this device is the roster host (HISTORY_WANTED_FILE), or makes the first roster of a room
    // made here. Another device refuses before the room service hears of it; the service keeps its copy, which nothing
    // trusts, for the screens shown before admission.
    if (action === 'settings' && (given.newcomers !== undefined || given.historyForNewcomers !== undefined)) {
      // Read strictly, as for an admission: a kept history that cannot be read is never "no roster yet".
      let roster: SignedRoster | undefined;
      try { roster = agent.rosterHistory({ strict: true }).at(-1); } catch { fail(409, ROSTER_HISTORY_UNREADABLE_MESSAGE, 'roster-history-unreadable'); }
      if (!mayWantHistory((await agent.ensureIdentity()).id, roster, listed.created === true, personRoomStatus(agent), readRunnerTrust(agent.dir))) {
        fail(409, 'Change what new members can see on the host’s device that confirms who is in the room.', 'not-roster-host');
      }
      const mode = newcomersOf(given);
      writeWantedHistory(agent.dir, mode, roster);
      given.newcomers = mode;
      given.historyForNewcomers = mode !== 'after';
    }
    // Until the host's first roster from this release is signed and taken, this device records no admission, and the
    // host admits no one: refused before the room service hears of it, so nothing is admitted the host would not list.
    // The host links no device and makes no agent link meanwhile either; another person's device does, unrecorded
    // (admissionsPaused, the one rule; agents.ts refuses adding an agent for anyone meanwhile, under the same code).
    // Sharing the workspace is the host's (or eligible admin's), signed into its next roster as an admission is: refused meanwhile too.
    // Read strictly: a kept history that exists but cannot be read is a hold with its own answer, never "no roster" (that
    // would let this device record admissions during what is really the upgrade wait).
    let anchor: SignedRoster | undefined;
    if (action === 'trust-confirm' || admits || linkKey || action === 'link' || action === 'share-workspace' || sharing) {
      try { anchor = agent.rosterHistory({ strict: true }).at(-1); } catch { fail(409, ROSTER_HISTORY_UNREADABLE_MESSAGE, 'roster-history-unreadable'); }
    }
    const paused = admissionsPaused(anchor);
    if (paused && (action === 'trust-confirm' || admits || ((linkKey || action === 'link' || action === 'share-workspace' || sharing) && isEligibleRosterPublisher(anchor!.body, (await agent.ensureIdentity()).id)))) {
      // Sharing with a member later is no admission: the person tries again, rather than admitting again.
      fail(409, action === 'share-workspace' ? 'The room’s device list is being upgraded. Try again in a moment.' : ADMISSION_UPGRADING_MESSAGE, 'admission-roster-upgrading');
    }
    // The host (or capability-eligible admin) confirming, from the members list, devices its roster does not list yet: kept here for the runner, as a
    // browser keeps it (BrowserPeers.confirmDevices); nothing goes to the room service.
    if (action === 'trust-confirm') { await confirmDevices(agent.dir, (payload as { devices?: unknown }).devices, anchor); return { ok: true }; }
    // A device linked here is one of this person's own, kept as this device's member: the one the roster it keeps lists
    // it under, never the member the room service names (ownRosterMember). A roster that does not list this device is
    // refused before the service hears of the link.
    let anchorMember: string | undefined;
    if (action === 'link' && anchor && !paused) {
      try { anchorMember = ownRosterMember(agent.dir, (await agent.ensureIdentity()).id, anchor); }
      catch (error) { if (error instanceof NotOnRoster) fail(409, error.message, 'room-not-admitted'); throw error; }
    }
    // Sharing the workspace with a member later: only the roster host's device (or failover host / eligible admin), whose runner signs it into the next roster
    // (WORKSPACE_SHARE_FILE); the room service never hears of it.
    if (action === 'share-workspace') {
      if (typeof given.memberId !== 'string' || !/^[0-9a-f-]{36}$/.test(given.memberId)) fail(400, 'Choose a member to share the room’s documents and canvas with.', 'invalid-command-payload');
      if (!anchor || !canSignRosterLocally((await agent.ensureIdentity()).id, anchor, personRoomStatus(agent), readRunnerTrust(agent.dir))) {
        fail(409, 'Share the room’s documents and canvas on the host’s device that confirms who is in the room.', 'not-roster-host');
      }
      wantShare(agent.dir, given.memberId as string, anchor);
      return { ok: true };
    }
    // Host-only atomic `set-admins`: on any rostered/relay room, build & sign a host-signed roster setting
    // `body.admins` from the verified anchor and submit `{ adminIds, roster, expectedPrevVersion }` atomically
    // (CAS-first, never forwarding bare `set-admins` on a rostered room).
    if (action === 'set-admins') {
      if (!Array.isArray(given.adminIds)) {
        fail(400, `Choose up to ${MAX_ROOM_ADMINS} unique active people to be room admins.`, 'set-admins-invalid-target');
      }
      const rawIds = given.adminIds as unknown[];
      if (rawIds.length > MAX_ROOM_ADMINS || rawIds.some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id))) {
        fail(400, `Choose up to ${MAX_ROOM_ADMINS} unique active people to be room admins.`, 'set-admins-invalid-target');
      }
      const adminIds = rawIds as string[];
      if (new Set(adminIds).size !== adminIds.length) {
        fail(400, `Choose up to ${MAX_ROOM_ADMINS} unique active people to be room admins.`, 'set-admins-invalid-target');
      }
      try {
        const outcome = await setAdminsOnAgent(agent, adminIds);
        if (outcome.rostered) return pageAnswer(action, { roster: outcome.roster });
        const barePayload = { adminIds: outcome.adminIds };
        const result = answerFields(action, barePayload, await agent.command(action, barePayload));
        return pageAnswer(action, result ?? {});
      } catch (error) {
        if (error instanceof SetAdminsError) fail(error.status, error.message, error.code);
        const e = error as Error & { status?: number; code?: string };
        throw new LocalApiError(e.status && e.status < 500 ? e.status : 502, e.message, e.code ?? (roomServiceRefusal(e) ? 'room-service-rejected' : undefined));
      }
    }
    // Transferring host ownership: on any rostered/relay room, build & sign a `tv: 1` handoff roster from the verified
    // anchor and submit `{ memberId, roster, expectedPrevVersion }` atomically (CAS-first, never forwarding bare
    // `transfer-host` on a rostered room).
    if (action === 'transfer-host') {
      if (typeof given.memberId !== 'string' || !/^[0-9a-f-]{36}$/.test(given.memberId)) {
        fail(400, 'Choose a person in this room to make host.', 'host-transfer-target-missing');
      }
      const memberId = given.memberId as string;
      try {
        const outcome = await transferHostOnAgent(agent, memberId);
        if (outcome.rostered) return pageAnswer(action, { roster: outcome.roster });
        const barePayload = { memberId };
        const result = answerFields(action, barePayload, await agent.command(action, barePayload));
        return pageAnswer(action, result ?? {});
      } catch (error) {
        if (error instanceof HostTransferError) fail(error.status, error.message, error.code);
        const e = error as Error & { status?: number; code?: string };
        throw new LocalApiError(e.status && e.status < 500 ? e.status : 502, e.message, e.code ?? (roomServiceRefusal(e) ? 'room-service-rejected' : undefined));
      }
    }
    // The tick at an admission counts on a device that signs the roster that shares (host, failover host, or eligible admin).
    const hostsHere = sharing && !!anchor && canSignRosterLocally((await agent.ensureIdentity()).id, anchor, personRoomStatus(agent), readRunnerTrust(agent.dir));
    const ticks = hostsHere ? { workspace: shareWorkspace === true, history: shareHistory === true } : {};
    // A removal is the host's from the moment it asks: its runner's next rosters leave the devices out whatever the
    // room service answers or keeps listing. Which devices, the roster this device verified says, now (recordLocalRemoval).
    // Read strictly: a member's devices come from that roster, so while the kept rosters cannot be read a member removal is
    // refused with nothing recorded or sent, rather than recorded without them (which would leave it to the service). A
    // device removal names its device, so it goes on. A record of removals that cannot be read (RemovalsUnreadable) refuses
    // any removal, member or device, likewise: one recorded nowhere would not hold once the record is mended or deleted
    // (the browser's noteRemoval refuses alike).
    if (action === 'remove') {
      let kept: SignedRoster | undefined;
      try { kept = agent.rosterHistory({ strict: true }).at(-1); } catch {
        if (given.memberId !== undefined) fail(409, ROSTER_HISTORY_UNREADABLE_MESSAGE, 'roster-history-unreadable');
      }
      try { recordLocalRemoval(agent.dir, (await agent.ensureIdentity()).id, given, kept); } catch (error) {
        if (error instanceof RemovalsUnreadable) fail(409, REMOVALS_UNREADABLE_REFUSAL, 'local-removals-unreadable');
        // Otherwise (the record could not be written) the service's answer still counts.
      }
    }
    // What a device code derives is made here and nowhere else: a page that sends it (a lookup without the code it came
    // from, a code proof, a salt, a statement) would link or vouch for something this device never checked.
    if ((action === 'link' || action === 'request') && ['lookup', 'lookups', 'codeRequests', 'attest', 'codeProof', 'codeSalt', 'codeAt'].some(k => given[k] !== undefined)) {
      fail(400, 'A device code goes as the code itself.', 'invalid-link-request');
    }
    // Linking a phone (src/browser/phone-pairing.ts): the page sends the link secret and keeps the bind key here. A link
    // that could bind nothing is not made: no fallback to a link this device cannot check.
    // So is linking the desktop app: every current app proves its key under the bind key.
    const pairingLink = action === 'link' && given.pairing !== undefined && given.preview === undefined && given.revoke === undefined;
    if (pairingLink && (typeof bindKey !== 'string' || !JOIN_KEY.test(bindKey))) fail(400, 'This device could not prepare the proof for this pairing: the key that checks it is missing. Start the pairing again.', 'pairing-proof-failed');
    // A request from this device says it comes from the app, whatever the page calls itself, and proves its key with
    // the room link's secret (src/browser/join-proof.ts).
    // A companion asking for a device code makes the code here and sends only what it derives (src/browser/device-code.ts):
    // it proves its key under the code, which the device its person types it on checks. The code is kept once the
    // service took the request.
    const codeAsk = action === 'request' && given.kind === 'companion' && given.pairing === undefined
      ? await companionCodeRequest(agent, (await agent.ensureIdentity()).publicKey) : undefined;
    const signedPayload = action === 'request'
      ? { ...given, label: 'Meshrooms app', ...codeAsk?.fields,
          ...(typeof joinKey === 'string' && JOIN_KEY.test(joinKey) ? { proof: await joinProof(joinKey, agent.roomId, (await agent.ensureIdentity()).publicKey) } : {}) }
      : given;
    // A typed device code never leaves this device: the link goes by the lookups it derives for the room's waiting code
    // requests, and the device the service links must prove its key under the code, or nothing is recorded.
    let codeLink: CodeLink | undefined;
    if (action === 'link' && given.code !== undefined) {
      const typed = typeof given.code === 'string' ? given.code.replace(/\s+/g, '').toLowerCase() : '';
      delete (signedPayload as Record<string, unknown>).code;
      if (!DEVICE_CODE.test(typed)) fail(404, 'Device code not found or expired.', DEVICE_CODE_NOT_FOUND);
      // Only the waiting codes (answer-fields.ts), each still checked against its own proof (linkCandidates).
      const listed = answerFields('link', { codeRequests: true }, await agent.command('link', { codeRequests: true }).catch((error: Error & { status?: number; code?: string }) => {
        throw new LocalApiError(error.status && error.status < 500 ? error.status : 502, error.message, error.code ?? (roomServiceRefusal(error) ? 'room-service-rejected' : undefined));
      })) as { codeRequests?: unknown };
      try { codeLink = await linkCandidates(typed, agent.roomId, listed?.codeRequests); }
      catch (error) { if (error instanceof TooManyCodeRequests) fail(404, error.message, DEVICE_CODE_NOT_FOUND); throw error; }
      if (!codeLink) fail(404, 'Device code not found or expired.', DEVICE_CODE_NOT_FOUND);
      (signedPayload as Record<string, unknown>).lookups = codeLink!.lookups;
    }
    // Only what this command's callers read (src/browser/answer-fields.ts): a preview's or a revoke's `admitted` and
    // `linked`, or any field the service adds, are never looked at.
    const result = answerFields(action, signedPayload as Record<string, unknown>, await agent.command(action, signedPayload).catch((error: Error & { status?: number; code?: string }) => {
      // The service's refusal with no code of its own stays the service's: never a code read from its text here.
      throw new LocalApiError(error.status && error.status < 500 ? error.status : 502, error.message, error.code ?? (roomServiceRefusal(error) ? 'room-service-rejected' : undefined));
    }));
    try {
      codeAsk?.keep();
      // A request under a pairing secret shows no device code, and neither does a request withdrawn.
      if ((action === 'request' && given.kind === 'companion' && given.pairing !== undefined) || action === 'cancel') forgetCompanionCode(agent);
    } catch { /* The code shown is the one kept before. */ }
    let codeLinked: { id: string; publicKey: string } | undefined;
    // The phone or the desktop app this link linked must prove its key under the bind key, for exactly the key and id
    // linked (and, for a phone, the key whose words the person compared): otherwise nothing is recorded, the page is not
    // handed that device, and the person is told, as for a typed code. There is no unproven pairing to fall back to.
    // Set only by that check, made here on the answer's device (its proof under the bind key for exactly the key linked,
    // in this room; its id that key's hash; the key whose words the person compared, when they did), never by the answer.
    const pairLinked = pairingLink ? await verifiedPhoneLink({ roomId: agent.roomId, bindKey, expectKey, linked: result?.linked }) : undefined;
    if (pairingLink && !pairLinked) fail(409, 'The device this code linked could not be verified. Remove any device you do not recognise and tell the room\'s host.', DEVICE_CODE_UNVERIFIED);
    if (codeLink) {
      // With an honest service this cannot fail, and the service may have linked a key of its own: the person is told so.
      codeLinked = await linkedByCode(codeLink, agent.roomId, result?.linked);
      if (!codeLinked) fail(409, 'The device this code linked could not be verified. Remove any device you do not recognise and tell the room\'s host.', DEVICE_CODE_UNVERIFIED);
    }
    // The phone or the desktop app a pairing link linked, or a typed code's device: the statement names this same device.
    const checked = codeLinked ?? pairLinked;
    const currentMember = paused ? undefined : ownMember(agent.dir);
    const own = anchorMember && currentMember !== anchorMember ? undefined : currentMember;
    const requestId = (result?.linked as { requestId?: unknown } | undefined)?.requestId;
    if (checked && result?.admitted !== true && own && typeof requestId === 'string' && requestId) {
      // It waits for the host: this device says, signed, that exactly this key, waiting as that request, is one of this
      // person's devices, so the host's devices can tell it from a request the service made up (src/browser/companion-attest.ts).
      try {
        const identity = await agent.ensureIdentity();
        const attestation = await signCompanionAttestation(v => agent.sign(v), agent.roomId, requestId, own, checked, identity.id);
        await agent.command('link', { attest: { device: checked.id, at: attestation.at, sig: attestation.sig } });
      } catch { /* The host then sees the request as unconfirmed and checks the key itself. */ }
    }
    // What this device admitted, for its runner to certify and, as the roster host, to list (LOCAL_ADMISSIONS_FILE).
    // No admission while the runner holds the room (rosterHeldAt).
    const held = rosterHeldAt(agent.dir);
    try {
      // Only the device whose key the page showed with the request. A companion of a member with no statement from that
      // member's device that the runner checked is admitted by hand: only for the key shown, and never as bound.
      const byHand = admitting?.companion && !admitting.attested && admitting.member.memberId !== undefined;
      if (admitting && !paused && !held && (typeof expectKey === 'string' ? expectKey === admitting.publicKey : !byHand)) {
        recordLocalAdmission(agent.dir, { id: admitting.id, publicKey: admitting.publicKey }, { bound: !!admitting.attested, asHost: ownIsHost(agent.dir), decided: true }, admitting.member, Date.now(), anchor, ticks);
      }
      // As one of this person's own devices, under the member the runner's verified roster lists this device as (never
      // the member the room service reports for it): with none, nothing is recorded. Only a device this device checked
      // the key of itself: the phone's or the desktop app's proof under a key that never left the two devices (and the
      // key whose words the person compared), or a typed code's proof. A link answer checked by nothing here (a preview,
      // or anything else the service says it linked) records nothing.
      const proven = pairLinked ?? codeLinked;
      if (action === 'link' && result?.admitted === true && proven && own) {
        recordLocalAdmission(agent.dir, { id: proven.id, publicKey: proven.publicKey }, { bound: true, asHost: ownIsHost(agent.dir), decided: true }, { memberId: own, role: 'human' }, Date.now(), anchor);
      }
      if (linkKey && !paused && !held && typeof result?.token === 'string') recordAgentLink(agent.dir, { key: linkKey, ...(typeof given.replaceMemberId === 'string' ? { replaceMemberId: given.replaceMemberId } : {}), ...ticks });
    } catch { /* The host can still confirm the device from a browser. */ }
    // A device this link brought in, or left waiting, that this device would record or speak for, while its runner holds
    // no verified roster that lists it (ownMember): nothing was recorded and no statement made, so the device is in the
    // room (or waits) on the room service's word alone. Linked, not verified: the person is told so.
    if (action === 'link' && !own && (checked || pairLinked)) {
      fail(409, 'The device was linked, but this device holds no verified roster that lists it, so it could not vouch for the new device. Remove any device you do not recognise and tell the host of the room.', DEVICE_CODE_UNVERIFIED);
    }
    // The device a link linked goes back to the page only when this device checked its proof itself (the desktop app's or
    // the phone's join proof under the bind key, or a typed code's proof) and its id is its proven key's hash: the page
    // follows that id in the verified roster, and pins the desktop app's checked key from it (desktop-pairing-run.ts).
    // Never the id or key in the room service's answer.
    const linkedHere = action === 'link' ? pairLinked ?? codeLinked : undefined;
    const answer: Record<string, unknown> = { ...pageAnswer(action, result), ...(linkedHere ? { linked: { id: linkedHere.id, publicKey: linkedHere.publicKey } } : {}) };
    return linkKey && typeof answer.token === 'string' ? { ...answer, joinKey: linkKey } : answer;
  }
  /**
   * Records the devices the host confirmed from the members list (see LOCAL_ADMISSIONS_FILE), each only as the runner's
   * last status shows it (RUNNER_TRUST_FILE, never the room status file a runner from before kept the service's word in): a device the service lists under that same key and member, that the runner's verified roster
   * does not trust (`trust.unconfirmed`) and has not removed (`trust.removedDevices`), and whose id is its key's hash.
   * Under the member, role and operator the host was shown (the runner lists it only while they still hold), never as
   * bound: it is the host's word for the key the service named. Only while the runner's verified roster lists this
   * device under the member it names as host (`trust.ownMember`, `trust.hostMember`): otherwise nothing is recorded and
   * the page is told so, whatever the room service says about who hosts the room.
   */
  async function confirmDevices(dir: string, devices: unknown, anchor?: SignedRoster) {
    const status = readRunnerTrust(dir);
    const own = status?.trust?.ownMember, host = status?.trust?.hostMember;
    const isHostHere = typeof own === 'string' && own === host;
    const isAdminHere = typeof own === 'string' && !isHostHere && status?.trust?.canAdminRoster === true;
    if ((!isHostHere && !isAdminHere) || heldIn(status?.trust)) fail(403, 'Only the host can confirm a device, and this device holds no verified roster that names it the host.', 'device-confirm-not-host');
    if (!Array.isArray(devices) || !status) return;
    const unconfirmed = Array.isArray(status.trust?.unconfirmed) ? status.trust.unconfirmed : [];
    const removed = Array.isArray(status.trust?.removedDevices) ? status.trust.removedDevices : [];
    // A device this host/admin removed, whether or not a roster names the removal yet, comes back only on a decision (its new
    // request admitted, or a link whose key this device checked): never by a confirmation. Refused whole, so the page
    // says so instead of nothing happening.
    if (devices.slice(0, 32).some(d => typeof (d as { id?: unknown } | null)?.id === 'string' && removed.includes((d as { id: string }).id))) {
      fail(409, 'This device was removed. It comes back only when it asks to join again and the host admits it.', 'device-confirm-removed');
    }
    for (const shown of devices.slice(0, 32)) {
      const d = shown as { id?: unknown; publicKey?: unknown; member?: unknown } | null;
      if (!d || typeof d.id !== 'string' || typeof d.publicKey !== 'string' || !isMemberBinding(d.member) || d.member.memberId === undefined) continue;
      if (isAdminHere && (d.member.memberId === host || (d.member.memberId !== own && !!anchor && isRoomAdminMember(anchor.body, d.member.memberId)))) continue;
      const dev = status.devices?.find(x => x.id === d.id);
      if (!dev || dev.publicKey !== d.publicKey || dev.memberId !== d.member.memberId || !unconfirmed.includes(dev.id) || removed.includes(dev.id)) continue;
      try { if (await keyDeviceId(dev.publicKey) !== dev.id) continue; } catch { continue; }
      // A confirmation, not a decision: it lets no removed device back in (browser-agent.ts undoingRemovals).
      recordLocalAdmission(dir, { id: dev.id, publicKey: dev.publicKey }, { bound: false, asHost: isHostHere }, d.member);
    }
  }
  /**
   * A join request's device as the runner's last status shows it, with its key: from RUNNER_TRUST_FILE, which only this
   * runner writes, never from a status a runner from before kept with the room service's `trust` in it.
   */
  function requestDevice(dir: string, requestId: unknown): { id: string; publicKey: string; member: MemberBinding; companion?: true; attested?: true } | undefined {
    try {
      const status = readRunnerTrust(dir) as { requests?: Partial<JoinRequest>[]; trust?: { attestedRequests?: unknown } } | undefined;
      const request = status?.requests?.find(r => r.id === requestId);
      const device = request?.device;
      if (typeof device?.id !== 'string' || typeof device.publicKey !== 'string') return undefined;
      // The member admitting it makes, as the page showed the request: the person a companion is linked to, the agent a
      // replacement takes the place of, or a new person or agent (of the operator the request names).
      const str = (v: unknown) => typeof v === 'string' ? v : undefined;
      const operatorId = str(request!.operatorId), replaces = str(request!.replaceMemberId), linkedTo = str(request!.linkedMemberId);
      const member: MemberBinding = request!.kind === 'agent'
        ? { role: 'agent', ...(operatorId ? { operatorId } : {}), ...(replaces ? { memberId: replaces } : {}) }
        : { role: 'human', ...(linkedTo ? { memberId: linkedTo } : {}) };
      // A companion counts as its member's only by a statement the runner checked against its roster for this row
      // (browser-agent.ts withAttested): the runner writes the status file, the room service does not.
      const attested = request!.kind === 'companion' && Array.isArray(status!.trust?.attestedRequests) && status!.trust.attestedRequests.includes(request!.id);
      return { id: device.id, publicKey: device.publicKey, member, ...(request!.kind === 'companion' ? { companion: true as const } : {}), ...(attested ? { attested: true as const } : {}) };
    } catch { return undefined; }
  }
  /**
   * This person's member as the runner's verified roster lists this device (RUNNER_TRUST_FILE `trust.ownMember`, which
   * the runner writes in place of anything the room service sends: browser-agent.ts withTrust), or none while the runner
   * holds the room (rosterHeldAt). Never the member the room service reports for this device: a link recorded under
   * that would bind the device to whoever it names.
   */
  function ownMember(dir: string): string | undefined {
    const trust = statusTrust(dir);
    return typeof trust?.ownMember === 'string' && !heldIn(trust) ? trust.ownMember : undefined;
  }
  /**
   * Whether the runner's verified roster, as its last status shows it, lists this device under the member it names as
   * host: an admission recorded then is the host's (`asHost`, LOCAL_ADMISSIONS_FILE), and outlasts a roster that names
   * this member the host where none was held before (dropByHandAdmissions). Never while the runner holds the room.
   */
  function ownIsHost(dir: string): boolean {
    const trust = statusTrust(dir);
    return typeof trust?.ownMember === 'string' && trust.ownMember === trust.hostMember && !heldIn(trust);
  }
  /**
   * Whether the runner holds the room (browser-agent.ts rosterHeld, as its last status says: heldIn): then nothing is
   * recorded as admitted and no statement is made from here.
   */
  function rosterHeldAt(dir: string): boolean {
    return heldIn(statusTrust(dir));
  }
  /** The `trust` of the runner's last status (RUNNER_TRUST_FILE), which the runner writes, never the room service. */
  function statusTrust(dir: string): { ownMember?: unknown; hostMember?: unknown; stale?: unknown; behind?: unknown; lost?: unknown } | undefined {
    const trust = readRunnerTrust(dir)?.trust;
    return trust && typeof trust === 'object' ? trust as Record<string, unknown> : undefined;
  }
  /** A file of the room this device holds, re-hashed as it is read. Only verified raster images are served as images. */
  async function file(agent: ReturnType<typeof room>['agent'], sha: string) {
    if (!isSha256(sha) || !agent.attachment(sha)) fail(404, 'No message in this room has that file.', 'file-not-found');
    const bytes = await agent.files.get(sha);
    if (!bytes) fail(404, 'This device does not hold that file yet.', 'file-unavailable');
    const type = sniff(bytes!).type, image = IMAGE_TYPES.includes(type);
    // Never rendered here: a raster image is shown by the page from a blob, anything else only saved.
    return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { ...SECURITY, 'Content-Type': image ? type : 'application/octet-stream',
      ...(image ? {} : { 'Content-Disposition': 'attachment' }), 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  }
  /**
   * A member's picture, from the room service (its avatars are public by hash): the page's policy loads images from
   * this origin only. Fetched once per hash, 16 KB at most, image types only.
   */
  async function avatar(listed: ReturnType<typeof room>['room'], memberId: string, hash: string) {
    if (!/^[a-f0-9-]{36}$/.test(memberId) || !/^[a-f0-9]{8,64}$/.test(hash)) fail(400, 'Use a member and picture hash from the room.', 'invalid-avatar-params');
    const key = `${listed.roomId}:${memberId}:${hash}`;
    let picture = avatars.get(key);
    if (!picture) {
      let response: Response;
      try { response = await fetch(`${listed.origin}/api/lobby/rooms/${listed.roomId}/avatars/${memberId}?h=${hash}`, { redirect: 'error', signal: AbortSignal.timeout(5_000) }); }
      catch { return fail(502, 'The room service did not answer.', 'upstream-unavailable'); }
      // The type first, then at most AVATAR_BYTES of the body, counted as it arrives (a room service may not say its length).
      const type = response.headers.get('content-type')?.split(';')[0].trim() ?? '';
      if (!response.ok || !AVATAR_TYPES.includes(type)) { await response.body?.cancel().catch(() => {}); fail(404, 'No such picture.', 'avatar-not-found'); }
      const bytes = await capped(response.headers.get('content-length'), response.body, AVATAR_BYTES).catch(() => fail(502, 'The room service did not answer.', 'upstream-unavailable'));
      if (!bytes) fail(502, 'The picture is larger than the room service allows.', 'avatar-too-large');
      if (avatars.size >= AVATAR_CACHE) avatars.delete(avatars.keys().next().value!);
      avatars.set(key, picture = { type, bytes: bytes! });
    }
    return new Response(picture.bytes as Uint8Array<ArrayBuffer>, { headers: { ...SECURITY, 'Content-Type': picture.type, 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  }
  function htmlResponse(built: string, method: string) {
    const nonce = randomBytes(16).toString('base64');
    const flagged = built.includes('<head>') ? built.replace('<head>', `<head>\n    ${LOCAL_PAGE_FLAG}`) : `${LOCAL_PAGE_FLAG}${built}`;
    const html = flagged.replaceAll('__MESHROOMS_CSP_NONCE__', nonce);
    const csp = pageCsp(port).replace("style-src 'self' 'unsafe-inline'", `style-src 'self' 'nonce-${nonce}'`);
    return new Response(method === 'HEAD' ? null : html, {
      headers: { ...SECURITY, 'Cache-Control': 'no-cache', 'Content-Security-Policy': csp, 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  /**
   * The static UI, when this version has one: index.html (marked as the local page, with a per-response style nonce)
   * for the page's routes, and built assets by name, under the page CSP. Nothing else in the folder is served, and a
   * path stays inside it, by its real location too.
   */
  async function page(url: URL, request: Request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') fail(405, 'Use GET for pages.', 'method-not-allowed');
    if (url.pathname === ARTIFACT_FRAME_PATH) {
      return new Response(request.method === 'HEAD' ? null : ARTIFACT_FRAME_HTML, { headers: LOCAL_ARTIFACT_HEADERS });
    }
    if (uiFiles) return fromMemory(url, request, uiFiles);
    if (!distDir || !existsSync(join(distDir, 'index.html'))) fail(404, 'This version of Meshrooms serves no local page yet.', 'ui-not-built');
    const assetHeaders = { ...SECURITY, 'Cache-Control': 'no-cache', 'Content-Security-Policy': pageCsp(port) };
    if (PAGE_ROUTES.test(url.pathname)) {
      return htmlResponse(readFileSync(join(distDir!, 'index.html'), 'utf8'), request.method);
    }
    if (!ASSET.test(url.pathname)) fail(404, 'Page not found.', 'not-found');
    const file = resolve(distDir!, `.${url.pathname}`);
    const inside = (from: string, to: string) => { const rel = relative(from, to); return !!rel && !rel.startsWith('..') && !isAbsolute(rel); };
    if (!inside(resolve(distDir!), file) || !existsSync(file) || !statSync(file).isFile() || !inside(realpathSync(distDir!), realpathSync(file))) fail(404, 'Page not found.', 'not-found');
    const content = Bun.file(file);
    return new Response(request.method === 'HEAD' ? null : content, { headers: { ...assetHeaders, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Type': content.type } });
  }
  /** A release's UI: only the verified files held in memory, by the same routes and asset names, never the disk. */
  function fromMemory(url: URL, request: Request, files: Map<string, Uint8Array>) {
    const assetHeaders = { ...SECURITY, 'Cache-Control': 'no-cache', 'Content-Security-Policy': pageCsp(port) };
    if (PAGE_ROUTES.test(url.pathname)) {
      return htmlResponse(new TextDecoder().decode(files.get('index.html')), request.method);
    }
    const bytes = ASSET.test(url.pathname) ? files.get(url.pathname.slice(1)) : undefined;
    if (!bytes) fail(404, 'Page not found.', 'not-found');
    const type = ASSET_TYPES[url.pathname.slice(url.pathname.lastIndexOf('.') + 1)] ?? 'application/octet-stream';
    return new Response(request.method === 'HEAD' ? null : bytes as Uint8Array<ArrayBuffer>, { headers: { ...assetHeaders, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Type': type } });
  }
}
/** Content types of the built UI's assets, by extension. */
const ASSET_TYPES: Record<string, string> = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', woff2: 'font/woff2', woff: 'font/woff',
  png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', ico: 'image/x-icon', json: 'application/json' };

/**
 * The endpoint file: where this daemon's local API listens, which process serves it and since when, and the secret it
 * proves itself with. `preferred`: the port it wanted, when it had to take another.
 */
export type LocalApiRecord = { url: string; port: number; pid: number; startedAt: number; secret: string; preferred?: number };
export function readLocalApi(dir: string): LocalApiRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(join(dir, LOCAL_API_FILE), 'utf8'));
    return Number.isSafeInteger(record?.port) && Number.isSafeInteger(record?.pid) && typeof record.secret === 'string' && record.secret.length >= 32 ? record : undefined;
  } catch { return undefined; }
}
/** The port to try first: MESHROOMS_LOCAL_PORT (0 for any free one), else 4310. */
export function preferredPort(env: Record<string, string | undefined> = process.env) {
  const given = env.MESHROOMS_LOCAL_PORT;
  if (given === undefined || given === '') return LOCAL_API_PORT;
  const port = Number(given);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MESHROOMS_LOCAL_PORT must be a port number.');
  return port;
}

/**
 * Starts the local API for the daemon in `dir`: on 127.0.0.1:`port`, or on a free port when that one is taken (logged,
 * and recorded as `preferred`), and writes the endpoint file. `stop` closes it and removes the file. The event feed
 * looks at the rooms once a second meanwhile.
 */
export function startLocalApi(options: { dir: string; home?: string; port?: number; log: (line: string) => void; distDir?: string; uiFiles?: Map<string, Uint8Array>; agents?: AgentServices; approvals?: boolean;
  bridges?: LocalApiOptions['bridges'];
  remote?: RemoteDeps; machine?: RemoteRouteContext['machine']; machines?: RemoteMachines; vfsRpc?: VfsRpc; newHostWaitMs?: number; listen?: ServedListens; app?: AppAnswers }) {
  const { dir, home = personHome(), log } = options, preferred = options.port ?? preferredPort();
  const access = new LocalAccess(), feed = new EventFeed(home), notifications = new NotificationWatch(home), startedAt = Date.now();
  // Messages already held when the daemon starts are the feed's baseline: they are not news, and don't notify.
  feed.onEvent(event => notifications.event(event));
  feed.poll();
  let handler: (request: Request, server?: RequestTimeouts) => Promise<Response> = async () => json({ error: 'Starting.', code: 'starting' }, 503);
  // idleTimeout above the longest long poll, so Bun doesn't close a waiting request (a remote turn asks for its own).
  const serve = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: MAX_WAIT_SECONDS + 15, maxRequestBodySize: MAX_ATTACHMENT_BYTES + 64 * 1024,
    fetch: (request, server) => handler(request, server) });
  let server: ReturnType<typeof serve>;
  try { server = serve(preferred); }
  catch (error) {
    if (preferred === 0) throw error;
    // Whatever holds it is not this daemon (only one runs per user): it is never told anything, since openers check
    // the endpoint file's port and secret, not the preferred port.
    log(`local API: port ${preferred} is taken by another program (${error instanceof Error ? error.message : String(error)}); using a free one`);
    server = serve(0);
  }
  const port = server.port!;
  handler = localApiHandler({ access, port, feed, home, ...(options.distDir ? { distDir: options.distDir } : {}), ...(options.uiFiles ? { uiFiles: options.uiFiles } : {}),
    bridges: options.bridges,
    ...(options.agents ? { agents: options.agents } : {}), ...(options.approvals ? { approvals: true } : {}), ...(options.remote ? { remote: options.remote } : {}), ...(options.machine ? { machine: options.machine } : {}), ...(options.machines ? { machines: options.machines } : {}),
    ...(options.vfsRpc ? { vfsRpc: options.vfsRpc } : {}), ...(options.newHostWaitMs !== undefined ? { newHostWaitMs: options.newHostWaitMs } : {}), ...(options.listen ? { listen: options.listen } : {}), ...(options.app ? { app: options.app } : {}), notifications, startedAt });
  const ticker = setInterval(() => {
    try { feed.poll(); } catch (error) { log(`local API: ${error instanceof Error ? error.message : String(error)}`); }
    try { notifications.poll(); } catch (error) { log(`notifications: ${error instanceof Error ? error.message : String(error)}`); }
  }, 1_000);
  const record: LocalApiRecord = { url: `http://127.0.0.1:${port}`, port, pid: process.pid, startedAt: Date.now(), secret: access.secret, ...(port !== preferred && preferred !== 0 ? { preferred } : {}) };
  // A server nobody can find (the endpoint file couldn't be written) is closed again, never left listening.
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); replaceFile(join(dir, LOCAL_API_FILE), JSON.stringify(record)); }
  catch (error) { clearInterval(ticker); server.stop(true); throw error; }
  log(`local API listening on 127.0.0.1:${port}`);
  return { url: record.url, port, pid: record.pid, access, feed, notifications, stop() {
    clearInterval(ticker); server.stop(true);
    // Only our own file: a newer daemon may have written its own meanwhile.
    if (readLocalApi(dir)?.secret === access.secret) rmSync(join(dir, LOCAL_API_FILE), { force: true });
  } };
}

/**
 * `person open`: a one-time browser link from the running daemon's local API. Nothing is sent to the port until it
 * proved to be that daemon: the endpoint file's pid is alive and is the daemon (`isOurDaemon`), and the server answers
 * the hello challenge with the endpoint file's secret, for its own port, as that same pid. Only then is the control
 * token sent.
 */
export async function requestBrowserLink(dir: string, isOurDaemon: (pid: number) => boolean) {
  const { base, record } = await provenDaemon(dir, isOurDaemon, 'it was not given a sign-in link');
  const response = await fetch(`${base}/api/local/ticket`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${localControlToken(record.secret)}` } });
  const result = await response.json().catch(() => ({})) as { url?: string; error?: string; expiresInSeconds?: number };
  if (!response.ok || typeof result.url !== 'string') throw new Error(result.error || `The local API answered ${response.status}.`);
  return { url: result.url, expiresInSeconds: result.expiresInSeconds ?? TICKET_TTL_MS / 1000 };
}
/** The daemon the endpoint file names, once its pid checks out and its server answered the hello challenge for its port. */
export async function provenDaemon(dir: string, isOurDaemon: (pid: number) => boolean, withheld: string) {
  const record = readLocalApi(dir);
  if (!record || !isOurDaemon(record.pid)) throw new Error('Meshrooms is not running on this machine. Start it with daemon start, then try again.');
  const base = `http://127.0.0.1:${record.port}`, nonce = randomBytes(24).toString('base64url');
  let hello: { proof?: unknown; pid?: unknown } = {};
  try {
    const response = await fetch(`${base}/api/local/hello?nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (response.ok) hello = await response.json() as typeof hello;
  } catch { /* Reported below, as not ours. */ }
  if (typeof hello.proof !== 'string' || !equal(hello.proof, helloProof(record.secret, record.port, nonce)) || hello.pid !== record.pid)
    throw new Error(`Something other than Meshrooms answers on port ${record.port}, so ${withheld}. Restart Meshrooms (daemon stop, then daemon start).`);
  return { base, record };
}
/**
 * One of the app's own requests (the notification feed, the start notice's agents, Review's Pause and Resume), made by the
 * bridge's CLI for the app: only to the daemon proven as `requestBrowserLink` proves it, with the control token. Answers
 * the JSON, or throws the local API's error with its status.
 */
export async function appRequest(dir: string, isOurDaemon: (pid: number) => boolean, method: 'GET' | 'POST' | 'DELETE', path: string, options: { body?: unknown; waitSeconds?: number } = {}) {
  const { base, record } = await provenDaemon(dir, isOurDaemon, 'nothing was asked of it');
  const response = await fetch(`${base}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(20_000 + (options.waitSeconds ?? 0) * 1000),
    headers: { Authorization: `Bearer ${localControlToken(record.secret)}`, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  const result = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw Object.assign(new Error(typeof result.error === 'string' ? result.error : `The local API answered ${response.status}.`), { status: response.status });
  return result;
}
