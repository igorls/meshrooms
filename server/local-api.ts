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
 *                                                         and the agent bridge that service names as current
 *   GET    /api/local/rooms/:id/messages?after=&limit=    oldest first; reading moves the room's read cursor
 *   GET    /api/local/rooms/:id/view?before=&limit=       the room as the page shows it (person.ts roomView)
 *   POST   /api/local/rooms/:id/send {text, replyTo?, requestId?, attachments?: [{sha256, name}]}
 *   POST   /api/local/rooms/:id/read {messageId}          the read position moves there
 *   POST   /api/local/rooms/:id/task {requestId?, taskId?, change, removed?}
 *   POST   /api/local/rooms/:id/react {requestId?, messageId, emoji}
 *   POST   /api/local/rooms/:id/retract {requestId?, messageId}  deletes the person's own message for everyone
 *   POST   /api/local/rooms/:id/decision {requestId?, action: open|vote|option|close|withdraw, ...}
 *   POST   /api/local/rooms/:id/command {action, payload} a room service action the person device signs (PAGE_COMMANDS)
 *   POST   /api/local/rooms/:id/files?name=               (application/octet-stream, 10 MB) a file for the next message
 *   GET    /api/local/rooms/:id/files/:sha256             a file of the room this device holds
 *   POST   /api/local/rooms/:id/files/:sha256/want        asks the runner to fetch a file of the room
 *   GET    /api/local/rooms/:id/avatars/:member?h=        a member's picture, from the room service
 *   GET|POST /api/local/rooms/:id/vfs/<call>              the room's shared documents, through the person device's
 *                                                         runner (local-vfs.ts lists the calls)
 *   GET    /api/local/events?after=<cursor>&wait=<s>      long poll, see EventFeed
 *   GET    /api/local/rooms/:id/notify                    the person's notification level for the room (notifications.ts)
 *   POST   /api/local/rooms/:id/notify {level}            mentions (the default), all or off; kept in the person folder
 *   GET    /api/local/rooms/:id/audit                     locally held signed room records for the Layer 1 audit trail
 *   POST   /api/local/rooms/:id/audit-sign {type:'footer',v:1,roomId,eventCount,chainHash,exportedAt,exporterDeviceId}
 *                                                         signs the fixed audit JSONL footer shape with this device key
 *                                                         (attests that this device's holder signed the hash; content-blind)
 *   GET    /api/local/notifications?after=<cursor>        (control token only) the app's notification feed, see Notifier
 *   GET    /api/local/app/review                          (control token only) the bound agents, for the app's start notice
 *   POST   /api/local/app/rooms/:id/agents/:member/pause|resume   (control token only) the app's Review window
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
import { PERSON_STATUS_FILE, VFS_CHANGED_FILE, replaceFile } from './browser-agent';
import { canonicalize } from '../src/browser/relay-crypto';
import { isVersion } from '../src/browser/versions';
import { LocalVfsError, VFS_CALLS, VFS_READS, VFS_WRITE_BODY_LIMIT, localVfs, type VfsCall, type VfsRpc } from './local-vfs';
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, ARTIFACT_FRAME_PATH } from '../src/browser/artifact-frame';
import { IMAGE_TYPES, MAX_ATTACHMENT_BYTES, isSha256 } from '../src/browser/files';
import { sniff } from '../src/attachments';
import {
  VIEW_LIMIT, listedAgents, localMessages, markReadUpTo, messagePage, queueDecision, queueMessage, queueReaction, queueRetract, queueTask, queueTopicCuration, roomMembers, roomState, roomSummary, roomView,
  personHome, personAgent, personIdentity, storeUpload, uploadAllowed, wantFile, createRoom, defaultRoomService, type LocalMessage,
} from './person';
import { agentRoute, type AgentServices } from './local-agents';
import { agentReview, pauseIdentity, resumeIdentity } from './agents';
import { NotificationWatch, notifyLevel, setNotifyLevel } from './notifications';
import { machineRemoteDeps, remoteRoute, sweepPromptFiles, type RemoteDeps, type RemoteRouteContext } from './remote-control';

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
  /** Anything else of the room the page shows changed: its board, decisions, reactions, files, status, read position or a message deleted. */
  | { type: 'room'; roomId: string }
  /** The room's shared documents changed, or were opened (VFS_CHANGED_FILE): the page asks for the changes (local-vfs.ts). */
  | { type: 'vfs'; roomId: string };
export type LocalEvent = { seq: number; at: string } & EventBody;
const KEPT_EVENTS = 1_000;
/** A room's files besides its history and roster whose changes the page hears of as one `room` event. */
const ROOM_FILES = ['tasks.json', 'decisions.json', 'reactions.json', 'topic-curation.json', PERSON_STATUS_FILE, 'transfers.json', 'read.json'];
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
  private rooms = new Map<string, { messages: string; ids: Set<string>; deleted: number; members: string; shown: string; rest: string; vfs: string }>();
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
      const rest = ROOM_FILES.map(f => stamp(join(agent.dir, f))).join('|'), vfs = stamp(join(agent.dir, VFS_CHANGED_FILE));
      if (known && known.messages === messages && known.members === members && known.rest === rest && known.vfs === vfs) continue;
      const entry = known ?? { messages: '', ids: new Set<string>(), deleted: 0, members: '', shown: '', rest: '', vfs: '' };
      if (known && known.rest !== rest) this.push({ type: 'room', roomId: room.roomId });
      if (known && known.vfs !== vfs) this.push({ type: 'vfs', roomId: room.roomId });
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
/** The page's policy, as the old local node's: its own scripts, styles and images (plus data/blob images for isolated previews), never framed. */
export const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const MAX_BODY = 32_768, MAX_WAIT_SECONDS = 30;
/** Marks the page as served by the local API, so it talks to the person device (LocalSource) instead of the room service. */
export const LOCAL_PAGE_FLAG = '<meta name="meshrooms-source" content="local" />';
/** The page's routes, all answered with the built index.html: the room list, devices and one room. */
const PAGE_ROUTES = /^\/(?:|rooms|devices|agent-apps|r\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
/** Built assets: the UI build's hashed files, by name only. Nothing else in the folder is ever served. */
const ASSET = /^\/assets\/[\w.-]{1,200}$/;
/** Room service actions the page may ask the person device to sign. Never create, status or signal (the runner's). */
export const PAGE_COMMANDS = ['request', 'cancel', 'decide', 'link', 'remove', 'agent-invite', 'settings', 'profile', 'rename', 'repositories', 'role-opt-in', 'transfer-host', 'close'] as const;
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
  /** The app's notification feed (notifications.ts); without it /api/local/notifications answers 503. */
  notifications?: NotificationWatch;
  /** When the daemon started, so the app's start notice counts an agent whose runner is still starting as starting. */
  startedAt?: number;
  /** Remote turns' deps (remote-control.ts); by default the machine's, with the agent routes' scanner. */
  remote?: RemoteDeps;
  /** The daemon's control socket (control-socket.ts), for the enrolment and status routes. */
  machine?: RemoteRouteContext['machine'];
  /** How the documents routes reach a room's runner (local-vfs.ts); vfsRpcCall unless a test says otherwise. */
  vfsRpc?: VfsRpc };
/** What the handler may ask of the server it runs in: a longer idle timeout for one request (a remote turn). */
export type RequestTimeouts = { timeout(request: Request, seconds: number): void };
export function localApiHandler({ access, port, feed, home = personHome(), distDir, uiFiles, agents, approvals = false, notifications, startedAt = Date.now(), remote, machine, vfsRpc }: LocalApiOptions) {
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
      const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
      // Another localhost port is the same site, so same-site is refused like cross-site.
      if ((origin !== null && origin !== pageOrigin) || site === 'cross-site' || site === 'same-site') fail(403, 'Meshrooms does not accept requests from other sites.', 'forbidden-origin');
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
      if (url.pathname === '/api/local/rooms' && request.method === 'GET') return json({ rooms: listedAgents(home).map(({ room, agent }) => roomSummary(room, agent)) });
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
      // The app's own: its notification feed, the bound agents for its start notice, and its Review window's Pause and
      // Resume. A local program's control token only, never the page's session token (local-agents.ts says why).
      if (url.pathname === '/api/local/notifications' || url.pathname === '/api/local/app/review' || url.pathname.startsWith('/api/local/app/rooms/')) {
        if (!control) fail(403, 'This is for the Meshrooms app only.', 'control-token-required');
        if (url.pathname === '/api/local/notifications' && request.method === 'GET') {
          if (!notifications) fail(503, 'Notifications are not available in this version of Meshrooms.', 'notifications-unavailable');
          const wait = Number(url.searchParams.get('wait') ?? 0);
          if (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) fail(400, `Use wait between 0 and ${MAX_WAIT_SECONDS} seconds.`, 'invalid-wait');
          return json(await notifications!.notifier.wait(url.searchParams.get('after'), wait * 1000, request.signal));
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
      if (part === 'view' && !key && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? VIEW_LIMIT), before = url.searchParams.get('before') ?? undefined;
        if (!Number.isInteger(limit) || limit < 1 || limit > VIEW_LIMIT) fail(400, `Use limit between 1 and ${VIEW_LIMIT}.`, 'invalid-limit');
        const { room: listed, agent } = at();
        return json(roomView(listed, agent, { limit, before }));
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
      const code = status !== 500 && typeof rawCode === 'string' && /^[a-z0-9-]{1,48}$/.test(rawCode)
        ? rawCode
        : localErrorCode(status, message);
      return json({ error: message, code }, status);
    }
  };
  /**
   * Where a room made from this page is made (defaultRoomService), and whether that service asks for an invite code to
   * create one, as its health says (unknown when it doesn't answer: the create's own answer says so then).
   */
  async function service() {
    const origin = defaultRoomService(home);
    try {
      const response = await fetch(`${origin}/api/lobby/health`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      const bytes = await capped(response.headers.get('content-length'), response.body, 4_096);
      const health = bytes ? JSON.parse(Buffer.from(bytes).toString('utf8')) as { inviteRequired?: unknown; currentAgentVersion?: unknown } : undefined;
      const admission = health?.inviteRequired === true && personIdentity(home) ? await personAgent(crypto.randomUUID(), home, origin, { mkdir: false }).command('creation-status') : undefined;
      // The bridge it tells agents to run: the page's outdated-bridge notice for the person's own agents.
      return { origin, ...(health?.inviteRequired === true && !admission?.admitted ? { inviteRequired: true } : {}),
        ...(isVersion(health?.currentAgentVersion) ? { currentAgentVersion: health.currentAgentVersion } : {}) };
    } catch { return { origin }; }
  }
  /**
   * A room service action the page asks the person device to sign (PAGE_COMMANDS): the host's admissions, settings and
   * removals, the person's own profile, agent links, and leaving. The room service checks who may do what, as for any
   * device. Only an agent link's token comes back (shown once); the room's status reaches the page through the runner.
   */
  async function command({ agent }: ReturnType<typeof room>, input: Record<string, unknown>) {
    const action = input.action as typeof PAGE_COMMANDS[number];
    if (!PAGE_COMMANDS.includes(action)) fail(400, 'The page cannot ask for that action.', 'invalid-command-action');
    const payload = input.payload ?? {};
    if (typeof payload !== 'object' || Array.isArray(payload) || payload === null) fail(400, 'Send the action\'s payload as an object.', 'invalid-command-payload');
    // A request from this device says it comes from the app, whatever the page calls itself.
    const signedPayload = action === 'request' ? { ...payload as Record<string, unknown>, label: 'Meshrooms app' } : payload as Record<string, unknown>;
    const result = await agent.command(action, signedPayload).catch((error: Error & { status?: number; code?: string }) => {
      throw new LocalApiError(error.status && error.status < 500 ? error.status : 502, error.message, error.code);
    });
    return action === 'agent-invite' && typeof result?.token === 'string'
      ? { token: result.token }
      : action === 'role-opt-in' && result?.roleOptIn
        ? { roleOptIn: result.roleOptIn }
        : { ok: true };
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
    const csp = PAGE_CSP.replace("style-src 'self' 'unsafe-inline'", `style-src 'self' 'nonce-${nonce}'`);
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
      return new Response(request.method === 'HEAD' ? null : ARTIFACT_FRAME_HTML, { headers: ARTIFACT_FRAME_HEADERS });
    }
    if (uiFiles) return fromMemory(url, request, uiFiles);
    if (!distDir || !existsSync(join(distDir, 'index.html'))) fail(404, 'This version of Meshrooms serves no local page yet.', 'ui-not-built');
    const assetHeaders = { ...SECURITY, 'Cache-Control': 'no-cache', 'Content-Security-Policy': PAGE_CSP };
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
    const assetHeaders = { ...SECURITY, 'Cache-Control': 'no-cache', 'Content-Security-Policy': PAGE_CSP };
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
  remote?: RemoteDeps; machine?: RemoteRouteContext['machine']; vfsRpc?: VfsRpc }) {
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
    ...(options.agents ? { agents: options.agents } : {}), ...(options.approvals ? { approvals: true } : {}), ...(options.remote ? { remote: options.remote } : {}), ...(options.machine ? { machine: options.machine } : {}),
    ...(options.vfsRpc ? { vfsRpc: options.vfsRpc } : {}), notifications, startedAt });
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
async function provenDaemon(dir: string, isOurDaemon: (pid: number) => boolean, withheld: string) {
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
