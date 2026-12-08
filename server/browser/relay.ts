import { Database } from 'bun:sqlite';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { ServerWebSocket, WebSocketHandler } from 'bun';
import { ROOM_CLOSED, type SignedCommand } from '../../src/browser/protocol';
import {
  isValidRelayEnvelopeShape,
  RELAY_MAX_FRAME_BYTES,
  SEALED_STATE_MAX_BYTES,
  type RelayEnvelope,
} from '../../src/browser/relay-crypto';
import { BrowserLobby, LobbyError } from './lobby';
import { WAKE_FROM, WakeConnector, WakeValidationError, type WakeFrom, type WakeProvider } from './wake-connector';

/**
 * How long a socket may take to answer its challenge before it is closed. A client signs the challenge as soon as it
 * arrives (one signature, one round trip), so 5 s covers a slow network while a socket nobody answers holds a file
 * descriptor for at most this long.
 */
export const RELAY_AUTH_TIMEOUT_MS = 5_000;
/**
 * Relay sockets one address (an IPv4 address, or an IPv6 /64) may hold open, authenticated or not. One address is often
 * a whole network: behind the proxy it may make 3,600 lobby requests a minute, about 90 devices polling, and each device
 * holds one socket per room it has open.
 */
export const RELAY_MAX_SOCKETS_PER_ADDRESS = 256;
/** Of those, how many may be waiting to authenticate at once: enough for a network's devices reconnecting together. */
export const RELAY_MAX_PENDING_PER_ADDRESS = 32;
/** An IPv6 /48 gets this many times one /64's share of sockets, like its request quota (http.ts). */
export const RELAY_WIDE_SOCKET_FACTOR = 4;
/**
 * Messages and bytes one socket may send a minute, counted before any parsing. A device may send 240 frames and 2 MB a
 * minute (RELAY_RATE_FRAMES_PER_MIN, RELAY_RATE_BYTES_PER_MIN); the rest is acknowledgements, pings and status acks, so
 * five times the frames and twice the bytes leave a busy room's traffic well inside.
 */
export const RELAY_SOCKET_MESSAGES_PER_MIN = 1_200;
export const RELAY_SOCKET_BYTES_PER_MIN = 4 * 1024 * 1024;
/** Refusals in a row before a socket over its message rate is closed. */
export const RELAY_MAX_REFUSALS = 20;
/** WSS heartbeat ping interval (25s) to keep reverse proxies and NATs alive. */
export const RELAY_HEARTBEAT_MS = 25_000;
/**
 * How often a socket that watches its room's status gets it even when nothing changed: inside the room service's
 * 25 s presence window, so a watching device stays present, and fresh TURN credentials and peers that went away reach it.
 */
export const RELAY_STATUS_REFRESH_MS = 10_000;
/**
 * A refresh goes only to a client heard from this recently (its heartbeat pings every 25 s): a frozen tab or a stuck
 * runner whose socket stays open must not stay present for the others.
 */
const STATUS_CLIENT_QUIET_MS = 60_000;
/** Changes that arrive together (a burst of signals, a decision and its votes) make one push per socket. */
const STATUS_PUSH_DEBOUNCE_MS = 50;
/** Frame id deduplication window (10 minutes). */
export const RELAY_DEDUP_WINDOW_MS = 10 * 60_000;
/** Per-device outer rate limits (240 frames/min and 2 MB/min, sized for ~25-member room connect bursts). */
export const RELAY_RATE_FRAMES_PER_MIN = 240;
export const RELAY_RATE_BYTES_PER_MIN = 2 * 1024 * 1024;
/** Per-device in-flight cap for the `file` lane (1 MB). */
export const RELAY_FILE_LANE_INFLIGHT_BYTES = 1024 * 1024;
/** Maximum HTTPS long-poll wait duration (25s). */
export const RELAY_MAX_LONG_POLL_SECONDS = 25;
/** Maximum HTTP request body size for `/api/relay/v1/{open,send,poll,wake-register}` (64 KB). */
export const RELAY_SEND_MAX_BODY_BYTES = 64 * 1024;
/** Maximum HTTP request body size for `/api/relay/v1/state` (300 KB). */
export const RELAY_STATE_MAX_BODY_BYTES = 300 * 1024;
/** Bounded ciphertext inbox limits per Section 6.2. */
export const INBOX_MAX_FRAMES_PER_DEVICE = 500;
export const INBOX_MAX_BYTES_PER_DEVICE = 8 * 1024 * 1024;
/** Fair per-sender share inside each recipient's inbox so one noisy sender cannot evict other senders' frames. */
export const INBOX_MAX_FRAMES_PER_SENDER = 125;
export const INBOX_MAX_BYTES_PER_SENDER = 2 * 1024 * 1024;
export const INBOX_MAX_BYTES_PER_ROOM = 32 * 1024 * 1024;
export const INBOX_TTL_MS = 72 * 3_600_000;
/**
 * Bytes waiting to go out on one socket (queued here and buffered by the server) before it is closed as a slow
 * consumer: a full inbox replayed when it authenticates (INBOX_MAX_BYTES_PER_DEVICE) and 2 MB of live traffic on top.
 */
export const RELAY_MAX_OUTBOUND_BYTES = INBOX_MAX_BYTES_PER_DEVICE + 2 * 1024 * 1024;
/** Maximum envelopes accepted in a single HTTPS `/send` batch (sized for ~25-member room fanout). */
export const RELAY_MAX_SEND_BATCH = 32;
/** Ephemeral in-memory live HTTPS session TTL between consecutive polls (35s). */
const DEFAULT_HTTPS_SESSION_TTL_MS = 35_000;
/** Backpressure threshold above which `file` lane pauses so `primary` frames jump ahead. */
const FILE_BACKPRESSURE_BYTES = 256 * 1024;
/** Replay-protection TTL for signed relay HTTPS commands (> 2x the ±60s clock skew window). */
const COMMAND_REPLAY_TTL_MS = 125_000;
const BASE64_STD = /^[A-Za-z0-9+/]*={0,2}$/;

type QueuedOutbound = { payload: string; bytes: number };

export type RelaySocketData = {
  remoteKey: string;
  /** The IPv6 /48 the address belongs to, counted as well (http.ts wideKey); none for IPv4. */
  wideKey?: string;
  /** Counted against its address's sockets (and, while `pending`, its sockets waiting to authenticate). */
  counted?: boolean;
  pending?: boolean;
  /** Messages and bytes the client sent in the current minute, and refusals in a row (see RELAY_SOCKET_MESSAGES_PER_MIN). */
  inbound?: { at: number; count: number; bytes: number };
  refusals?: number;
  /** Bytes in `primaryQueue`. */
  primaryQueuedBytes?: number;
  nonce: string;
  nonceUsed: boolean;
  openedAt: number;
  authTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  authenticated: boolean;
  roomId?: string;
  deviceId?: string;
  session?: string;
  lastSeq: number;
  primaryQueue: QueuedOutbound[];
  fileQueue: QueuedOutbound[];
  fileQueuedBytes: number;
  /**
   * The room status this socket watches (`status-watch`): the lobby session it polls as, and the epoch and signal
   * cursor it last confirmed (`status-ack`). Pushed on every change and every RELAY_STATUS_REFRESH_MS.
   */
  watch?: { session: string; epoch?: string; cursor: number };
  /** When the client last sent anything (a ping, an ack, a frame). */
  heardAt?: number;
  /** The service address the socket authenticated through: pushed status names the relay there. */
  origin?: string;
  statusTimer?: ReturnType<typeof setInterval>;
  statusPending?: ReturnType<typeof setTimeout>;
};

type PollWaiter = {
  resolve: (result: { frames: { cursor: number; envelope: RelayEnvelope }[]; cursor: number }) => void;
  reject: (error: LobbyError) => void;
  timer: ReturnType<typeof setTimeout>;
  after: number;
  cleanupAbort?: () => void;
};

type HttpsSessionState = {
  session: string;
  lastSeq: number;
  lastActivityAt: number;
  /** Ephemeral live delivery queues (in memory only, never persisted to disk) for non-wakeable HTTPS fallback clients between polls. */
  primaryQueue: { envelope: RelayEnvelope; bytes: number }[];
  fileQueue: { envelope: RelayEnvelope; bytes: number }[];
  fileQueuedBytes: number;
  waiter?: PollWaiter;
};

type RateEntry = { at: number; bytes: number };

export type RelayServiceOptions = {
  lobby: BrowserLobby;
  wakeConnector?: WakeConnector;
  /** SQLite path for ciphertext inbox & sealed state (default `:memory:`). Completely separate from admission/OAuth. */
  dbPath?: string;
  now?: () => number;
  authTimeoutMs?: number;
  heartbeatMs?: number;
  dedupWindowMs?: number;
  rateFramesPerMin?: number;
  rateBytesPerMin?: number;
  fileLaneBudgetBytes?: number;
  inboxMaxFrames?: number;
  inboxMaxBytes?: number;
  inboxMaxFramesPerSender?: number;
  inboxMaxBytesPerSender?: number;
  inboxMaxRoomBytes?: number;
  inboxTtlMs?: number;
  httpsSessionTtlMs?: number;
  /** How often a watched status is pushed when nothing changed (default RELAY_STATUS_REFRESH_MS). */
  statusRefreshMs?: number;
  maxSocketsPerAddress?: number;
  maxPendingPerAddress?: number;
  socketMessagesPerMin?: number;
  socketBytesPerMin?: number;
  maxOutboundBytes?: number;
  log?: (line: string) => void;
};

function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && !/[\r\n\0]/.test(value);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * E2E encrypted WSS + HTTPS fallback relay with bounded per-device ciphertext inbox and sealed agent state.
 * Forwards and stores opaque `RelayEnvelope` ciphertext only; never holds plaintext, DEKs, or OAuth/account links.
 */
export class RelayService {
  private lobby: BrowserLobby;
  private wakeConnector?: WakeConnector;
  private db: Database;
  private now: () => number;
  private authTimeoutMs: number;
  private heartbeatMs: number;
  private statusRefreshMs: number;
  private dedupWindowMs: number;
  private rateFramesPerMin: number;
  private rateBytesPerMin: number;
  private fileLaneBudgetBytes: number;
  private inboxMaxFrames: number;
  private inboxMaxBytes: number;
  private inboxMaxFramesPerSender: number;
  private inboxMaxBytesPerSender: number;
  private inboxMaxRoomBytes: number;
  private inboxTtlMs: number;
  private httpsSessionTtlMs: number;
  private maxSocketsPerAddress: number;
  private maxPendingPerAddress: number;
  private socketMessagesPerMin: number;
  private socketBytesPerMin: number;
  private maxOutboundBytes: number;
  private writeLog: (line: string) => void;
  /** Open sockets and sockets waiting to authenticate, by address key and by IPv6 /48 (`wide:` keys). */
  private perAddress = new Map<string, { open: number; pending: number }>();

  /** Active authenticated WSS sockets keyed by `${roomId}:${deviceId}` (one active socket per device per room). */
  private sockets = new Map<string, ServerWebSocket<RelaySocketData>>();
  /** All open WSS sockets (including pre-auth) for clean shutdown. */
  private openSockets = new Set<ServerWebSocket<RelaySocketData>>();
  /** Active HTTPS fallback sessions keyed by `${roomId}:${deviceId}`. */
  private httpsSessions = new Map<string, HttpsSessionState>();
  /** Room- and sender-scoped 10-minute frame id dedup cache (`${roomId}:${senderId}:${envelope.id}` -> timestamp). */
  private seenFrames = new Map<string, number>();
  /** Per-device sliding 1-minute outer rate limit windows (`${roomId}:${deviceId}` -> entries). */
  private rateWindows = new Map<string, RateEntry[]>();
  /** Short-lived command id replay cache for mutating signed relay HTTPS commands (`${deviceId}:${command.id}` -> timestamp). */
  private seenCommandIds = new Map<string, number>();

  private unsubRemoved: () => void;
  private unsubClosed: () => void;
  private unsubChanged: () => void;

  constructor(options: RelayServiceOptions) {
    this.lobby = options.lobby;
    this.wakeConnector = options.wakeConnector;
    this.now = options.now ?? Date.now;
    this.authTimeoutMs = options.authTimeoutMs ?? RELAY_AUTH_TIMEOUT_MS;
    this.heartbeatMs = options.heartbeatMs ?? RELAY_HEARTBEAT_MS;
    this.statusRefreshMs = options.statusRefreshMs ?? RELAY_STATUS_REFRESH_MS;
    this.dedupWindowMs = options.dedupWindowMs ?? RELAY_DEDUP_WINDOW_MS;
    this.rateFramesPerMin = options.rateFramesPerMin ?? RELAY_RATE_FRAMES_PER_MIN;
    this.rateBytesPerMin = options.rateBytesPerMin ?? RELAY_RATE_BYTES_PER_MIN;
    this.fileLaneBudgetBytes = options.fileLaneBudgetBytes ?? RELAY_FILE_LANE_INFLIGHT_BYTES;
    this.inboxMaxFrames = options.inboxMaxFrames ?? INBOX_MAX_FRAMES_PER_DEVICE;
    this.inboxMaxBytes = options.inboxMaxBytes ?? INBOX_MAX_BYTES_PER_DEVICE;
    this.inboxMaxFramesPerSender = Math.min(this.inboxMaxFrames, options.inboxMaxFramesPerSender ?? INBOX_MAX_FRAMES_PER_SENDER);
    this.inboxMaxBytesPerSender = Math.min(this.inboxMaxBytes, options.inboxMaxBytesPerSender ?? INBOX_MAX_BYTES_PER_SENDER);
    this.inboxMaxRoomBytes = options.inboxMaxRoomBytes ?? INBOX_MAX_BYTES_PER_ROOM;
    this.inboxTtlMs = options.inboxTtlMs ?? INBOX_TTL_MS;
    this.httpsSessionTtlMs = options.httpsSessionTtlMs ?? DEFAULT_HTTPS_SESSION_TTL_MS;
    this.maxSocketsPerAddress = options.maxSocketsPerAddress ?? RELAY_MAX_SOCKETS_PER_ADDRESS;
    this.maxPendingPerAddress = options.maxPendingPerAddress ?? RELAY_MAX_PENDING_PER_ADDRESS;
    this.socketMessagesPerMin = options.socketMessagesPerMin ?? RELAY_SOCKET_MESSAGES_PER_MIN;
    this.socketBytesPerMin = options.socketBytesPerMin ?? RELAY_SOCKET_BYTES_PER_MIN;
    this.maxOutboundBytes = options.maxOutboundBytes ?? RELAY_MAX_OUTBOUND_BYTES;
    this.writeLog = options.log ?? (() => {});

    this.db = new Database(options.dbPath ?? ':memory:', { create: true });
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS relay_inbox (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        frame_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        addressed INTEGER NOT NULL DEFAULT 0,
        UNIQUE(room_id, recipient_id, sender_id, frame_id)
      );
      CREATE INDEX IF NOT EXISTS relay_inbox_recipient ON relay_inbox(room_id, recipient_id, cursor);
      CREATE INDEX IF NOT EXISTS relay_inbox_room ON relay_inbox(room_id, cursor);
      CREATE INDEX IF NOT EXISTS relay_inbox_expires ON relay_inbox(expires_at);

      CREATE TABLE IF NOT EXISTS relay_sealed_state (
        room_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        state TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, device_id)
      );
    `);

    // Older databases predate `addressed` or scoped dedupe only by (room_id, recipient_id, frame_id) without sender_id.
    const columns = this.db.query('PRAGMA table_info(relay_inbox)').all() as { name: string }[];
    if (!columns.some(c => c.name === 'addressed')) this.db.exec('ALTER TABLE relay_inbox ADD COLUMN addressed INTEGER NOT NULL DEFAULT 0');
    const schemaRow = this.db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'relay_inbox'").get() as { sql: string } | null;
    if (schemaRow && !/UNIQUE\s*\(\s*room_id\s*,\s*recipient_id\s*,\s*sender_id\s*,\s*frame_id\s*\)/i.test(schemaRow.sql)) {
      this.db.transaction(() => {
        // Carry AUTOINCREMENT sequence across the rebuild even when higher-cursor rows were already acked/deleted,
        // so connected clients resuming with `after = ackedCursor` never miss or delete new frames.
        const hasSeqTable = !!this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
        const oldSeq = hasSeqTable
          ? ((this.db.query("SELECT seq FROM sqlite_sequence WHERE name = 'relay_inbox'").get() as { seq: number } | null)?.seq ?? 0)
          : 0;
        const maxCursor = (this.db.query('SELECT COALESCE(MAX(cursor), 0) AS m FROM relay_inbox').get() as { m: number }).m;
        const nextSeq = Math.max(oldSeq, maxCursor);
        this.db.exec(`
          CREATE TABLE relay_inbox_migrated (
            cursor INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id TEXT NOT NULL,
            recipient_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            frame_id TEXT NOT NULL,
            envelope_json TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            addressed INTEGER NOT NULL DEFAULT 0,
            UNIQUE(room_id, recipient_id, sender_id, frame_id)
          );
          INSERT INTO relay_inbox_migrated (cursor, room_id, recipient_id, sender_id, frame_id, envelope_json, bytes, created_at, expires_at, addressed)
          SELECT cursor, room_id, recipient_id, sender_id, frame_id, envelope_json, bytes, created_at, expires_at, addressed FROM relay_inbox;
          DROP TABLE relay_inbox;
          ALTER TABLE relay_inbox_migrated RENAME TO relay_inbox;
          CREATE INDEX IF NOT EXISTS relay_inbox_recipient ON relay_inbox(room_id, recipient_id, cursor);
          CREATE INDEX IF NOT EXISTS relay_inbox_room ON relay_inbox(room_id, cursor);
          CREATE INDEX IF NOT EXISTS relay_inbox_expires ON relay_inbox(expires_at);
        `);
        if (nextSeq > 0) {
          const existingSeq = this.db.query("SELECT seq FROM sqlite_sequence WHERE name = 'relay_inbox'").get() as { seq: number } | null;
          if (existingSeq) {
            this.db.query("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'relay_inbox'").run(nextSeq);
          } else {
            this.db.query("INSERT INTO sqlite_sequence (name, seq) VALUES ('relay_inbox', ?)").run(nextSeq);
          }
        }
      }).immediate();
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS relay_inbox_sender ON relay_inbox(room_id, recipient_id, sender_id, addressed, cursor)');

    // Clear any pre-existing wakeable flags or webhook rows belonging to non-agent devices.
    for (const { roomId, deviceId } of this.lobby.pruneNonAgentWakeable()) {
      this.wakeConnector?.unregister(roomId, deviceId);
    }

    this.unsubRemoved = this.lobby.onDeviceRemoved((roomId, deviceId) => this.handleDeviceRemoved(roomId, deviceId));
    this.unsubClosed = this.lobby.onRoomClosed(roomId => this.handleRoomClosed(roomId));
    this.unsubChanged = this.lobby.onRoomChanged((roomId, deviceId) => this.handleRoomChanged(roomId, deviceId));
  }

  /** Creates initial per-connection state passed to `server.upgrade(request, { data })`. */
  createSocketData(remoteKey: string, origin?: string, wideKey?: string): RelaySocketData {
    return {
      remoteKey,
      ...(wideKey ? { wideKey } : {}),
      ...(origin ? { origin } : {}),
      nonce: randomBytes(32).toString('hex'),
      nonceUsed: false,
      openedAt: this.now(),
      authenticated: false,
      lastSeq: 0,
      primaryQueue: [],
      primaryQueuedBytes: 0,
      fileQueue: [],
      fileQueuedBytes: 0,
    };
  }

  /**
   * Whether an address may open another relay socket: under its share of open sockets and of sockets waiting to
   * authenticate, and its /48's (for IPv6). Asked before the upgrade, and again when the socket opens.
   */
  acceptsSocket(remoteKey: string, wideKey?: string): boolean {
    const own = this.perAddress.get(remoteKey), wide = wideKey ? this.perAddress.get(`wide:${wideKey}`) : undefined;
    if (own && (own.open >= this.maxSocketsPerAddress || own.pending >= this.maxPendingPerAddress)) return false;
    return !wide || (wide.open < this.maxSocketsPerAddress * RELAY_WIDE_SOCKET_FACTOR && wide.pending < this.maxPendingPerAddress * RELAY_WIDE_SOCKET_FACTOR);
  }

  private countSocket(data: RelaySocketData, open: number, pending: number) {
    for (const key of data.wideKey ? [data.remoteKey, `wide:${data.wideKey}`] : [data.remoteKey]) {
      const entry = this.perAddress.get(key) ?? { open: 0, pending: 0 };
      entry.open += open; entry.pending += pending;
      if (entry.open <= 0 && entry.pending <= 0) this.perAddress.delete(key);
      else this.perAddress.set(key, entry);
    }
  }

  /** The socket authenticated: it no longer counts as waiting. */
  private settleSocket(data: RelaySocketData) {
    if (!data.counted || !data.pending) return;
    data.pending = false;
    this.countSocket(data, 0, -1);
  }

  /**
   * Charges one inbound message to its socket's minute, by its size as received, before it is parsed or anything is
   * looked up for it. Returns false when the socket is over its rate.
   */
  private chargeSocket(data: RelaySocketData, size: number): boolean {
    const now = this.now();
    if (!data.inbound || now - data.inbound.at >= 60_000) data.inbound = { at: now, count: 0, bytes: 0 };
    if (data.inbound.count + 1 > this.socketMessagesPerMin || data.inbound.bytes + size > this.socketBytesPerMin) return false;
    data.inbound.count++;
    data.inbound.bytes += size;
    return true;
  }

  /** Closes a socket that does not read what is sent to it, before its backlog grows past RELAY_MAX_OUTBOUND_BYTES. */
  private closeSlowConsumer(ws: ServerWebSocket<RelaySocketData>) {
    ws.data.primaryQueue = [];
    ws.data.primaryQueuedBytes = 0;
    ws.data.fileQueue = [];
    ws.data.fileQueuedBytes = 0;
    this.logOp('ws-slow-consumer', 'closed');
    try { ws.close(1013, 'Slow consumer'); } catch { /* ignore */ }
  }

  private logOp(op: string, status: number | string, extra: Record<string, string | number> = {}) {
    // Strictly operational telemetry: NEVER log roomId, deviceId, ciphertext, keys, URLs, or account info.
    this.writeLog(JSON.stringify({ time: new Date(this.now()).toISOString(), event: 'relay', op, status, ...extra }));
  }

  /** Bun.serve WebSocketHandler wired at `/api/relay/v1`. */
  get websocket(): WebSocketHandler<RelaySocketData> {
    return {
      maxPayloadLength: RELAY_MAX_FRAME_BYTES + 4096,
      idleTimeout: 75,
      open: ws => this.onWsOpen(ws),
      message: (ws, message) => { void this.onWsMessage(ws, message); },
      drain: ws => this.flushSocket(ws),
      close: ws => this.onWsClose(ws),
    };
  }

  private onWsOpen(ws: ServerWebSocket<RelaySocketData>) {
    // Checked again here: upgrades from one address that arrive together all passed the check made before them.
    if (!this.acceptsSocket(ws.data.remoteKey, ws.data.wideKey)) {
      this.logOp('ws-open', 'too-many-sockets');
      this.sendImmediate(ws, { t: 'error', code: 'too-many-sockets', message: 'Too many relay connections from your network. Try again shortly.' });
      try { ws.close(4029, 'Too many sockets'); } catch { /* ignore */ }
      return;
    }
    ws.data.counted = true;
    ws.data.pending = true;
    this.countSocket(ws.data, 1, 1);
    this.openSockets.add(ws);
    ws.data.authTimer = setTimeout(() => {
      if (!ws.data.authenticated) {
        this.sendImmediate(ws, { t: 'error', code: 'auth-timeout', message: 'Authentication timed out.' });
        try { ws.close(4001, 'Auth timeout'); } catch { /* ignore */ }
      }
    }, this.authTimeoutMs);
    this.sendImmediate(ws, { t: 'challenge', nonce: ws.data.nonce });
    this.logOp('ws-open', 'ok');
  }

  private onWsClose(ws: ServerWebSocket<RelaySocketData>) {
    this.openSockets.delete(ws);
    if (ws.data.counted) {
      this.countSocket(ws.data, -1, ws.data.pending ? -1 : 0);
      ws.data.counted = false;
      ws.data.pending = false;
    }
    if (ws.data.authTimer) { clearTimeout(ws.data.authTimer); ws.data.authTimer = undefined; }
    if (ws.data.heartbeatTimer) { clearInterval(ws.data.heartbeatTimer); ws.data.heartbeatTimer = undefined; }
    this.unwatch(ws);
    if (ws.data.authenticated && ws.data.roomId && ws.data.deviceId) {
      const key = `${ws.data.roomId}:${ws.data.deviceId}`;
      if (this.sockets.get(key) === ws) this.sockets.delete(key);
    }
    ws.data.primaryQueue = [];
    ws.data.primaryQueuedBytes = 0;
    ws.data.fileQueue = [];
    ws.data.fileQueuedBytes = 0;
  }

  private sendImmediate(ws: ServerWebSocket<RelaySocketData>, payload: unknown) {
    try { ws.send(JSON.stringify(payload)); } catch { /* ignore closed socket */ }
  }

  private enqueueSocket(ws: ServerWebSocket<RelaySocketData>, lane: 'primary' | 'file', messageObj: unknown): boolean {
    const payload = JSON.stringify(messageObj);
    const bytes = utf8Bytes(payload);
    if (lane === 'primary') {
      // Bounded: what waits here and in the server's own buffer for a client that doesn't read closes it instead.
      if ((ws.data.primaryQueuedBytes ?? 0) + this.bufferedAmount(ws) + bytes > this.maxOutboundBytes) {
        this.closeSlowConsumer(ws);
        return false;
      }
      ws.data.primaryQueue.push({ payload, bytes });
      ws.data.primaryQueuedBytes = (ws.data.primaryQueuedBytes ?? 0) + bytes;
      this.flushSocket(ws);
      return true;
    }
    if (ws.data.fileQueuedBytes + bytes > this.fileLaneBudgetBytes) {
      return false;
    }
    ws.data.fileQueue.push({ payload, bytes });
    ws.data.fileQueuedBytes += bytes;
    this.flushSocket(ws);
    return true;
  }

  private bufferedAmount(ws: ServerWebSocket<RelaySocketData>): number {
    try { return typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0; } catch { return 0; }
  }

  /** Two-lane drain: always drains `primary` completely before sending any `file` frame. */
  private flushSocket(ws: ServerWebSocket<RelaySocketData>) {
    while (ws.data.primaryQueue.length > 0) {
      const next = ws.data.primaryQueue.shift()!;
      ws.data.primaryQueuedBytes = Math.max(0, (ws.data.primaryQueuedBytes ?? 0) - next.bytes);
      try {
        const res = ws.send(next.payload);
        if (res === 0) return;
      } catch {
        return;
      }
    }
    while (ws.data.primaryQueue.length === 0 && ws.data.fileQueue.length > 0) {
      if (ws.getBufferedAmount() > FILE_BACKPRESSURE_BYTES) return;
      const next = ws.data.fileQueue.shift()!;
      ws.data.fileQueuedBytes = Math.max(0, ws.data.fileQueuedBytes - next.bytes);
      try {
        const res = ws.send(next.payload);
        if (res === 0 || res === -1) return;
      } catch {
        return;
      }
    }
  }

  private async onWsMessage(ws: ServerWebSocket<RelaySocketData>, raw: string | Buffer) {
    // A socket refused when it opened, or already closed, is not served.
    if (!this.openSockets.has(ws)) return;
    // Every message is charged first, by its size as received: nothing is parsed or looked up for one over the rate.
    if (!this.chargeSocket(ws.data, typeof raw === 'string' ? raw.length : raw.byteLength)) {
      ws.data.refusals = (ws.data.refusals ?? 0) + 1;
      if (ws.data.refusals > RELAY_MAX_REFUSALS) {
        this.logOp('ws-rate', 'closed');
        this.sendImmediate(ws, { t: 'error', code: 'rate-limit', message: 'Too many messages. Reconnect later.' });
        try { ws.close(4008, 'Rate limit'); } catch { /* ignore */ }
        return;
      }
      // Once per minute over the rate is enough to tell the client; acknowledgements and watches are cumulative, and a
      // frame it gets no answer for is sent again after it reconnects.
      if (ws.data.refusals === 1) this.sendImmediate(ws, { t: 'error', code: 'rate-limit', message: 'Too many messages. Slow down.' });
      return;
    }
    ws.data.refusals = 0;
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    if (utf8Bytes(text) > RELAY_MAX_FRAME_BYTES + 4096) {
      this.sendImmediate(ws, { t: 'error', code: 'frame-too-large', message: 'Frame exceeds maximum size.' });
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
      msg = parsed as Record<string, unknown>;
    } catch {
      this.sendImmediate(ws, { t: 'error', code: 'invalid-json', message: 'Invalid JSON frame.' });
      return;
    }

    if (!ws.data.authenticated) {
      if (msg.t !== 'auth') {
        this.sendImmediate(ws, { t: 'error', code: 'unauthenticated', message: 'Authenticate with challenge first.' });
        try { ws.close(4001, 'Unauthenticated'); } catch { /* ignore */ }
        return;
      }
      await this.handleWsAuth(ws, msg.signed as SignedCommand);
      return;
    }

    const roomId = ws.data.roomId!;
    const deviceId = ws.data.deviceId!;
    ws.data.heardAt = this.now();

    switch (msg.t) {
      case 'ping': {
        this.enqueueSocket(ws, 'primary', { t: 'pong', at: this.now() });
        return;
      }
      case 'pong':
        return;
      case 'ack': {
        if (typeof msg.cursor === 'number' && Number.isInteger(msg.cursor) && msg.cursor > 0) {
          this.ackInbox(roomId, deviceId, msg.cursor);
        }
        return;
      }
      case 'status-watch': {
        // The lobby session this device polls as: the push stands in for its status polls (presence, signals).
        const session = msg.session, epoch = msg.epoch, cursor = msg.cursor ?? 0;
        if (typeof session !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)
          || (epoch !== undefined && typeof epoch !== 'string') || typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
          this.enqueueSocket(ws, 'primary', { t: 'error', code: 'invalid-watch', message: 'Invalid status watch.' });
          return;
        }
        // One watch per socket (a client re-sends it on each new socket): a repeat would only cost the service pushes.
        if (ws.data.watch) {
          this.enqueueSocket(ws, 'primary', { t: 'error', code: 'already-watching', message: 'This socket already watches its room.' });
          return;
        }
        ws.data.watch = { session, ...(typeof epoch === 'string' ? { epoch } : {}), cursor };
        ws.data.statusTimer = setInterval(() => this.pushStatus(ws), this.statusRefreshMs);
        this.pushStatus(ws);
        return;
      }
      case 'status-ack': {
        // Signals up to `cursor` were handled: the next push leaves them out. Nothing is pushed for an ack itself.
        const watch = ws.data.watch;
        if (watch && typeof msg.cursor === 'number' && Number.isSafeInteger(msg.cursor) && msg.cursor >= 0) {
          watch.cursor = msg.cursor;
          if (typeof msg.epoch === 'string') watch.epoch = msg.epoch;
        }
        return;
      }
      case 'status-unwatch': {
        this.unwatch(ws);
        return;
      }
      case 'frame': {
        const result = this.processFrame(roomId, deviceId, ws.data, msg.envelope);
        if (!result.ok) {
          this.enqueueSocket(ws, 'primary', { t: 'rejected', id: result.id, reason: result.reason });
          return;
        }
        this.enqueueSocket(ws, 'primary', { t: 'accepted', id: result.id });
        return;
      }
      default: {
        this.enqueueSocket(ws, 'primary', { t: 'error', code: 'unknown-type', message: 'Unsupported message type.' });
      }
    }
  }

  private async handleWsAuth(ws: ServerWebSocket<RelaySocketData>, signed: SignedCommand) {
    if (ws.data.nonceUsed) {
      this.sendImmediate(ws, { t: 'error', code: 'nonce-reused', message: 'Challenge nonce already used.' });
      try { ws.close(4001, 'Nonce reused'); } catch { /* ignore */ }
      return;
    }
    // Single-use nonce: mark consumed immediately before any await so concurrent auth frames cannot race it.
    ws.data.nonceUsed = true;
    if (ws.data.authTimer) { clearTimeout(ws.data.authTimer); ws.data.authTimer = undefined; }

    try {
      const verified = await this.lobby.verifySignedCommand(signed, 'relay-open');
      const { command, deviceId } = verified;
      // Signed for this service, by the origin the socket came through: a challenge answered for another address cannot be used here.
      if (ws.data.origin && command.origin !== ws.data.origin) {
        throw new LobbyError(400, 'This request has expired or is invalid. Try again.');
      }
      const roomId = command.roomId;
      const nonce = command.payload.nonce;
      if (typeof nonce !== 'string' || !timingSafeStringEqual(nonce, ws.data.nonce)) {
        throw new LobbyError(401, 'Challenge nonce mismatch.');
      }
      const session = command.payload.session;
      if (!isValidSessionId(session)) {
        throw new LobbyError(400, 'Invalid relay session.');
      }
      const after = typeof command.payload.after === 'number' && Number.isInteger(command.payload.after) && command.payload.after > 0
        ? command.payload.after : 0;

      this.lobby.assertAdmittedDevice(roomId, deviceId);

      // Guard against socket closing while awaiting signature verification.
      if (!this.openSockets.has(ws)) return;

      const key = `${roomId}:${deviceId}`;
      const existing = this.sockets.get(key);
      if (existing && existing !== ws) {
        this.sendImmediate(existing, { t: 'error', code: 'session-replaced', message: 'Session replaced by a newer connection.' });
        try { existing.close(4009, 'Session replaced'); } catch { /* ignore */ }
        this.sockets.delete(key);
      }

      ws.data.authenticated = true;
      this.settleSocket(ws.data);
      ws.data.roomId = roomId;
      ws.data.deviceId = deviceId;
      ws.data.session = session;
      ws.data.origin = command.origin;
      ws.data.lastSeq = 0;
      this.sockets.set(key, ws);
      this.wakeConnector?.clearPending(roomId, deviceId);

      // Start heartbeat ping every 25s.
      ws.data.heartbeatTimer = setInterval(() => {
        if (!this.openSockets.has(ws)) return;
        this.enqueueSocket(ws, 'primary', { t: 'ping', at: this.now() });
        try { ws.ping(); } catch { /* ignore */ }
      }, this.heartbeatMs);

      const pending = this.readInbox(roomId, deviceId, after);
      const maxCursor = this.getMaxInboxCursor(roomId, deviceId);
      const rosterVersion = this.lobby.getRoomRoster(roomId)?.body.version ?? 0;

      this.enqueueSocket(ws, 'primary', {
        t: 'ready',
        roomId,
        deviceId,
        session,
        cursor: maxCursor,
        rosterVersion,
        // This service pushes room status to a socket that watches it (status-watch): no status polling needed.
        status: true,
      });

      for (const item of pending) {
        this.enqueueSocket(ws, item.envelope.lane, { t: 'frame', envelope: item.envelope, cursor: item.cursor });
      }
      this.logOp('ws-auth', 200);
    } catch (error) {
      const status = error instanceof LobbyError ? error.status : 401;
      const code = error instanceof LobbyError && error.code ? error.code : status === 403 ? 'forbidden' : status === 410 ? ROOM_CLOSED : 'auth-failed';
      const message = error instanceof Error ? error.message : 'Authentication failed.';
      this.logOp('ws-auth', status);
      this.sendImmediate(ws, { t: 'error', code, message });
      try { ws.close(status === 403 ? 4003 : status === 410 ? 4010 : 4001, code); } catch { /* ignore */ }
    }
  }

  /**
   * Validates, rate-limits, deduplicates, and forwards a single `RelayEnvelope` (shared by WSS and HTTPS `/send`).
   */
  private processFrame(
    roomId: string,
    deviceId: string,
    sessionState: { lastSeq: number },
    rawEnvelope: unknown,
  ): { ok: true; id: string } | { ok: false; id: string; reason: string } {
    const rawId = rawEnvelope && typeof rawEnvelope === 'object' && typeof (rawEnvelope as { id?: unknown }).id === 'string'
      ? (rawEnvelope as { id: string }).id
      : '';

    if (!this.lobby.isAdmittedDevice(roomId, deviceId)) {
      return { ok: false, id: rawId, reason: 'not-admitted' };
    }
    if (!isValidRelayEnvelopeShape(rawEnvelope)) {
      return { ok: false, id: rawId, reason: 'invalid-envelope' };
    }
    const envelope: RelayEnvelope = rawEnvelope;
    if (envelope.room !== roomId) {
      return { ok: false, id: envelope.id, reason: 'cross-room' };
    }
    if (envelope.from !== deviceId) {
      return { ok: false, id: envelope.id, reason: 'sender-mismatch' };
    }

    const envelopeJson = JSON.stringify(envelope);
    const frameBytes = utf8Bytes(envelopeJson);
    if (frameBytes > RELAY_MAX_FRAME_BYTES) {
      return { ok: false, id: envelope.id, reason: 'frame-too-large' };
    }

    const recipients = Object.keys(envelope.to);
    if (recipients.length === 0) {
      return { ok: false, id: envelope.id, reason: 'no-recipients' };
    }
    if (recipients.includes(deviceId)) {
      return { ok: false, id: envelope.id, reason: 'reflected' };
    }

    const admitted = this.lobby.admittedDeviceIds(roomId);
    for (const r of recipients) {
      if (!admitted.has(r)) {
        return { ok: false, id: envelope.id, reason: 'recipient-not-admitted' };
      }
    }

    // A repeated envelope id is reported as a duplicate even though its seq is also stale: the sender should learn
    // "already accepted", not "out of order", and must not treat it as a sequencing bug.
    const now = this.now();
    this.pruneDedup(now);
    const dedupKey = `${roomId}:${deviceId}:${envelope.id}`;
    const seenAt = this.seenFrames.get(dedupKey);
    if (seenAt !== undefined && now - seenAt < this.dedupWindowMs) {
      return { ok: false, id: envelope.id, reason: 'duplicate' };
    }

    if (envelope.seq <= sessionState.lastSeq) {
      return { ok: false, id: envelope.id, reason: 'seq-out-of-order' };
    }

    if (!this.chargeRateLimit(`${roomId}:${deviceId}`, frameBytes, now)) {
      return { ok: false, id: envelope.id, reason: 'rate-limit' };
    }

    sessionState.lastSeq = envelope.seq;
    this.seenFrames.set(dedupKey, now);

    // Only admitted wakeable agents qualify for sender-side offline inbox hold (so human devices cannot self-promote).
    const senderWakeable = this.lobby.isWakeableDevice(roomId, deviceId) && this.lobby.isAgentDevice(roomId, deviceId);
    const wakeTargets = envelope.wake ? new Set(envelope.wake.filter(id => recipients.includes(id))) : undefined;
    // The room is read only for a frame that asks to wake someone whose registration limits who may.
    let parties: ReturnType<BrowserLobby['memberships']> | undefined;
    const party = (id: string) => (parties ??= this.lobby.memberships(roomId, [deviceId, ...(wakeTargets ?? [])])).get(id);
    const mayWake = (recipientId: string) => !!wakeTargets?.has(recipientId) && this.wakeAllowed(roomId, recipientId, deviceId, party);
    // A person's devices and the agents they operate share one wake budget: one member can't use up the room's.
    const wakeBudgetKey = () => {
      const sender = party(deviceId);
      return sender ? `member:${sender.human ? sender.memberId : sender.operatorId ?? sender.memberId}` : `device:${deviceId}`;
    };

    for (const recipientId of recipients) {
      this.deliverToRecipient(roomId, recipientId, deviceId, senderWakeable, envelope, envelopeJson, frameBytes, mayWake(recipientId), wakeBudgetKey);
    }

    return { ok: true, id: envelope.id };
  }

  /**
   * Whether the sending device may wake `recipientId`, by the policy its operator registered with its wake webhook
   * (wake-connector.ts WakeFrom). The relay never reads the message, so this is all it can check; which messages
   * address an agent is the sender's client's call, under the room's rules. Without a registration nothing is woken
   * anyway, and the frame keeps its `addressed` mark as before.
   */
  private wakeAllowed(roomId: string, recipientId: string, senderId: string, party: (id: string) => { memberId: string; human: boolean; operatorId?: string } | undefined): boolean {
    const policy = this.wakeConnector?.wakeFrom(roomId, recipientId);
    if (policy === undefined || policy === 'members') return true;
    const sender = party(senderId);
    if (!sender) return false;
    if (policy === 'people') return sender.human;
    const operatorId = party(recipientId)?.operatorId;
    return !!operatorId && sender.human && sender.memberId === operatorId;
  }

  private deliverToRecipient(
    roomId: string,
    recipientId: string,
    senderId: string,
    senderWakeable: boolean,
    envelope: RelayEnvelope,
    envelopeJson: string,
    frameBytes: number,
    shouldWake: boolean,
    wakeBudgetKey: () => string = () => senderId,
  ) {
    const key = `${roomId}:${recipientId}`;

    // 1. Live WSS socket -> immediate two-lane delivery.
    const liveWs = this.sockets.get(key);
    if (liveWs && liveWs.data.authenticated) {
      this.enqueueSocket(liveWs, envelope.lane, { t: 'frame', envelope });
      return;
    }

    const recipientWakeable = this.lobby.isWakeableDevice(roomId, recipientId) && this.lobby.isAgentDevice(roomId, recipientId);
    const shouldHold = envelope.hold === true && (recipientWakeable || senderWakeable);

    // 2. Waiting HTTPS long-poll -> immediate delivery.
    // For held frames eligible for the bounded inbox, persist FIRST so a dropped response or client crash before
    // `ackCursor` never loses the frame; non-held frames stay strictly ephemeral (zero disk writes).
    const httpsSession = this.httpsSessions.get(key);
    if (httpsSession?.waiter) {
      const waiter = httpsSession.waiter;
      this.clearWaiter(httpsSession);
      if (shouldHold) {
        const stored = this.storeInInbox(roomId, recipientId, senderId, envelope.id, envelopeJson, frameBytes, shouldWake);
        const cursor = stored.cursor > 0 ? stored.cursor : Math.max(waiter.after, this.getMaxInboxCursor(roomId, recipientId));
        waiter.resolve({ frames: [{ cursor, envelope }], cursor });
        return;
      }
      const cursor = Math.max(waiter.after, this.getMaxInboxCursor(roomId, recipientId));
      waiter.resolve({ frames: [{ cursor, envelope }], cursor });
      return;
    }

    // 3. Non-held frame for a client actively on HTTPS fallback (between two long-polls) -> ephemeral in-memory queue only.
    if (!shouldHold && !recipientWakeable && httpsSession && this.now() - httpsSession.lastActivityAt <= this.httpsSessionTtlMs) {
      if (envelope.lane === 'primary') {
        if (httpsSession.primaryQueue.length < 256) httpsSession.primaryQueue.push({ envelope, bytes: frameBytes });
      } else if (httpsSession.fileQueuedBytes + frameBytes <= this.fileLaneBudgetBytes) {
        httpsSession.fileQueue.push({ envelope, bytes: frameBytes });
        httpsSession.fileQueuedBytes += frameBytes;
      }
      return;
    }

    // 4. Offline recipient (or held frame between HTTPS polls): bounded ciphertext inbox ONLY when hold === true AND (recipient or wakeable-agent sender is wakeable).
    // `shouldWake` is the sender's own verdict, made under the room's wake rules, that this frame addresses the
    // recipient (a mention, a reply, an assignment, a decision asking it), already narrowed to the senders the
    // recipient's registration lets wake it (wakeAllowed). The relay never sees plaintext, so that flag is the only way
    // it can tell addressed frames from the rest of the room's traffic.
    let pendingCount = 0, addressedCount = 0;
    if (shouldHold) {
      const stored = this.storeInInbox(roomId, recipientId, senderId, envelope.id, envelopeJson, frameBytes, shouldWake);
      pendingCount = stored.pendingCount;
      addressedCount = stored.addressedCount;
    }

    // 5. Wake trigger ONLY when a frame was actually stored in the inbox (pendingCount > 0), wake lists R, R is wakeable, and R has no live session.
    // Only addressed frames wake, and the count says how many addressed frames wait, not how full the inbox is.
    if (shouldWake && recipientWakeable && addressedCount > 0 && this.wakeConnector) {
      void this.wakeConnector.notify(roomId, recipientId, wakeBudgetKey(), addressedCount);
    }
  }

  private pruneDedup(now: number) {
    if (this.seenFrames.size < 256) return;
    const cutoff = now - this.dedupWindowMs;
    for (const [k, at] of this.seenFrames) {
      if (at <= cutoff) this.seenFrames.delete(k);
      else break; // Map preserves insertion order (oldest first).
    }
  }

  private chargeRateLimit(deviceKey: string, bytes: number, now: number): boolean {
    const cutoff = now - 60_000;
    const existing = this.rateWindows.get(deviceKey);
    const active = existing ? existing.filter(e => e.at > cutoff) : [];
    let totalBytes = 0;
    for (const e of active) totalBytes += e.bytes;
    if (active.length >= this.rateFramesPerMin || totalBytes + bytes > this.rateBytesPerMin) {
      if (active.length) this.rateWindows.set(deviceKey, active);
      else this.rateWindows.delete(deviceKey);
      return false;
    }
    active.push({ at: now, bytes });
    this.rateWindows.set(deviceKey, active);
    return true;
  }

  private storeInInbox(
    roomId: string,
    recipientId: string,
    senderId: string,
    frameId: string,
    envelopeJson: string,
    bytes: number,
    addressed = false,
  ): { cursor: number; pendingCount: number; addressedCount: number } {
    const now = this.now();
    return this.db.transaction(() => {
      this.db.query('DELETE FROM relay_inbox WHERE expires_at <= ?').run(now);
      const existing = this.db.query(
        'SELECT cursor FROM relay_inbox WHERE room_id = ? AND recipient_id = ? AND sender_id = ? AND frame_id = ?',
      ).get(roomId, recipientId, senderId, frameId) as { cursor: number } | null;
      const counts = () => this.db.query(
        'SELECT COUNT(*) AS n, COALESCE(SUM(addressed), 0) AS a FROM relay_inbox WHERE room_id = ? AND recipient_id = ?',
      ).get(roomId, recipientId) as { n: number; a: number };
      if (existing) {
        const now = counts();
        return { cursor: existing.cursor, pendingCount: now.n, addressedCount: now.a };
      }

      if (bytes > this.inboxMaxBytes || bytes > this.inboxMaxRoomBytes || this.inboxMaxFrames <= 0) {
        const current = counts();
        return { cursor: 0, pendingCount: current.n, addressedCount: current.a };
      }

      // Enforce per-device caps (max 500 frames, max 8 MB):
      // - When the inbox has room, a single sender (e.g. a 1:1 room) can use the full 500-frame / 8 MB capacity.
      // - Once at capacity, a sender already at/above its fair share (125 frames / 2 MB) evicts its own oldest frame
      //   first; otherwise eviction always targets the heaviest sender first (by count or bytes) and evicts unaddressed
      //   frames before addressed ones within that sender, so a spammer setting `wake` cannot displace quiet senders.
      let stats = this.db.query(
        'SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS total FROM relay_inbox WHERE room_id = ? AND recipient_id = ?',
      ).get(roomId, recipientId) as { n: number; total: number };
      let senderStats = this.db.query(
        'SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS total FROM relay_inbox WHERE room_id = ? AND recipient_id = ? AND sender_id = ?',
      ).get(roomId, recipientId, senderId) as { n: number; total: number };
      while (stats.n >= this.inboxMaxFrames || stats.total + bytes > this.inboxMaxBytes) {
        let victim: { cursor: number; bytes: number; sender_id: string } | null = null;
        if (senderStats.n > 0 && (senderStats.n >= this.inboxMaxFramesPerSender || senderStats.total + bytes > this.inboxMaxBytesPerSender)) {
          victim = this.db.query(
            'SELECT cursor, bytes, sender_id FROM relay_inbox WHERE room_id = ? AND recipient_id = ? AND sender_id = ? ORDER BY addressed ASC, cursor ASC LIMIT 1',
          ).get(roomId, recipientId, senderId) as { cursor: number; bytes: number; sender_id: string } | null;
        }
        if (!victim) {
          const byBytes = stats.total + bytes > this.inboxMaxBytes ? 1 : 0;
          victim = this.db.query(`
            SELECT r.cursor, r.bytes, r.sender_id
            FROM relay_inbox r
            JOIN (
              SELECT sender_id, COUNT(*) AS cnt, SUM(bytes) AS total_bytes
              FROM relay_inbox
              WHERE room_id = ? AND recipient_id = ?
              GROUP BY sender_id
            ) s ON s.sender_id = r.sender_id
            WHERE r.room_id = ? AND r.recipient_id = ?
            ORDER BY CASE WHEN ? = 1 THEN s.total_bytes ELSE s.cnt END DESC,
                     r.addressed ASC,
                     r.cursor ASC
            LIMIT 1
          `).get(roomId, recipientId, roomId, recipientId, byBytes) as { cursor: number; bytes: number; sender_id: string } | null;
        }
        if (!victim) break;
        this.db.query('DELETE FROM relay_inbox WHERE cursor = ?').run(victim.cursor);
        stats = { n: stats.n - 1, total: stats.total - victim.bytes };
        if (victim.sender_id === senderId) {
          senderStats = { n: senderStats.n - 1, total: senderStats.total - victim.bytes };
        }
      }

      // Enforce per-room cap (max 32 MB): heaviest sender by room bytes first, then unaddressed before addressed within that sender.
      let roomTotal = (this.db.query(
        'SELECT COALESCE(SUM(bytes), 0) AS total FROM relay_inbox WHERE room_id = ?',
      ).get(roomId) as { total: number }).total;
      while (roomTotal + bytes > this.inboxMaxRoomBytes) {
        const victim = this.db.query(`
          SELECT r.cursor, r.bytes
          FROM relay_inbox r
          JOIN (
            SELECT sender_id, SUM(bytes) AS total_bytes
            FROM relay_inbox
            WHERE room_id = ?
            GROUP BY sender_id
          ) s ON s.sender_id = r.sender_id
          WHERE r.room_id = ?
          ORDER BY s.total_bytes DESC, r.addressed ASC, r.cursor ASC
          LIMIT 1
        `).get(roomId, roomId) as { cursor: number; bytes: number } | null;
        if (!victim) break;
        this.db.query('DELETE FROM relay_inbox WHERE cursor = ?').run(victim.cursor);
        roomTotal -= victim.bytes;
      }

      const info = this.db.query(
        'INSERT INTO relay_inbox (room_id, recipient_id, sender_id, frame_id, envelope_json, bytes, created_at, expires_at, addressed) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(roomId, recipientId, senderId, frameId, envelopeJson, bytes, now, now + this.inboxTtlMs, addressed ? 1 : 0);
      const after = counts();
      return { cursor: Number(info.lastInsertRowid), pendingCount: after.n, addressedCount: after.a };
    }).immediate();
  }

  private readInbox(roomId: string, recipientId: string, after: number): { cursor: number; envelope: RelayEnvelope }[] {
    const now = this.now();
    this.db.query('DELETE FROM relay_inbox WHERE expires_at <= ?').run(now);
    const rows = this.db.query(
      'SELECT cursor, envelope_json FROM relay_inbox WHERE room_id = ? AND recipient_id = ? AND cursor > ? ORDER BY cursor ASC',
    ).all(roomId, recipientId, after) as { cursor: number; envelope_json: string }[];
    return rows.map(r => ({ cursor: r.cursor, envelope: JSON.parse(r.envelope_json) as RelayEnvelope }));
  }

  private ackInbox(roomId: string, recipientId: string, ackCursor: number) {
    this.db.query('DELETE FROM relay_inbox WHERE room_id = ? AND recipient_id = ? AND cursor <= ?').run(roomId, recipientId, ackCursor);
  }

  private getMaxInboxCursor(roomId: string, recipientId: string): number {
    const row = this.db.query(
      'SELECT COALESCE(MAX(cursor), 0) AS c FROM relay_inbox WHERE room_id = ? AND recipient_id = ?',
    ).get(roomId, recipientId) as { c: number };
    return row.c;
  }

  /** Returns current inbox count and byte total for a device (useful for diagnostics and tests). */
  inboxStats(roomId: string, recipientId: string): { count: number; bytes: number } {
    const now = this.now();
    this.db.query('DELETE FROM relay_inbox WHERE expires_at <= ?').run(now);
    const row = this.db.query(
      'SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM relay_inbox WHERE room_id = ? AND recipient_id = ?',
    ).get(roomId, recipientId) as { count: number; bytes: number };
    return row;
  }

  private getOrCreateHttpsSession(roomId: string, deviceId: string, sessionId: string): HttpsSessionState {
    const key = `${roomId}:${deviceId}`;
    const existing = this.httpsSessions.get(key);
    const now = this.now();
    if (existing && existing.session === sessionId) {
      existing.lastActivityAt = now;
      return existing;
    }
    if (existing?.waiter) {
      const waiter = existing.waiter;
      this.clearWaiter(existing);
      waiter.resolve({ frames: [], cursor: waiter.after });
    }
    const fresh: HttpsSessionState = {
      session: sessionId,
      lastSeq: 0,
      lastActivityAt: now,
      primaryQueue: [],
      fileQueue: [],
      fileQueuedBytes: 0,
    };
    this.httpsSessions.set(key, fresh);
    return fresh;
  }

  private clearWaiter(state: HttpsSessionState) {
    if (!state.waiter) return;
    clearTimeout(state.waiter.timer);
    state.waiter.cleanupAbort?.();
    state.waiter = undefined;
  }

  private drainHttpsLiveQueues(state: HttpsSessionState, fallbackCursor: number): { cursor: number; envelope: RelayEnvelope }[] {
    const out: { cursor: number; envelope: RelayEnvelope }[] = [];
    // Two-lane priority: drain primary before file.
    while (state.primaryQueue.length > 0) {
      out.push({ cursor: fallbackCursor, envelope: state.primaryQueue.shift()!.envelope });
    }
    while (state.fileQueue.length > 0) {
      const next = state.fileQueue.shift()!;
      state.fileQueuedBytes = Math.max(0, state.fileQueuedBytes - next.bytes);
      out.push({ cursor: fallbackCursor, envelope: next.envelope });
    }
    return out;
  }

  /**
   * Handles HTTPS fallback routes under `/api/relay/v1/{open,send,poll,wake-register,state}`.
   * All endpoints authenticate with a `SignedCommand` verified via `BrowserLobby.verifySignedCommand`.
   */
  async handleHttp(pathname: string, input: SignedCommand, signal?: AbortSignal): Promise<unknown> {
    switch (pathname) {
      case '/api/relay/v1/open':
        return this.handleHttpOpen(input);
      case '/api/relay/v1/send':
        return this.handleHttpSend(input);
      case '/api/relay/v1/poll':
        return this.handleHttpPoll(input, signal);
      case '/api/relay/v1/wake-register':
        return this.handleHttpWakeRegister(input);
      case '/api/relay/v1/state':
        return this.handleHttpState(input);
      default:
        throw new LobbyError(404, 'Not found.');
    }
  }

  private consumeCommandId(deviceId: string, commandId: string) {
    const now = this.now();
    const cutoff = now - COMMAND_REPLAY_TTL_MS;
    for (const [k, at] of this.seenCommandIds) {
      if (at <= cutoff) this.seenCommandIds.delete(k);
      else break;
    }
    const key = `${deviceId}:${commandId}`;
    const seenAt = this.seenCommandIds.get(key);
    if (seenAt !== undefined && now - seenAt <= COMMAND_REPLAY_TTL_MS) {
      throw new LobbyError(409, 'That request ID was already used.');
    }
    this.seenCommandIds.set(key, now);
  }

  private async handleHttpOpen(input: SignedCommand) {
    const { command, deviceId } = await this.lobby.verifySignedCommand(input, 'relay-open');
    const roomId = command.roomId;
    this.lobby.assertAdmittedDevice(roomId, deviceId);
    this.consumeCommandId(deviceId, command.id);
    const requestedSession = command.payload.session;
    const session = requestedSession === undefined
      ? crypto.randomUUID()
      : isValidSessionId(requestedSession)
        ? requestedSession
        : (() => { throw new LobbyError(400, 'Invalid relay session.'); })();

    this.getOrCreateHttpsSession(roomId, deviceId, session);
    this.wakeConnector?.clearPending(roomId, deviceId);
    const cursor = this.getMaxInboxCursor(roomId, deviceId);
    const rosterVersion = this.lobby.getRoomRoster(roomId)?.body.version ?? 0;
    this.logOp('http-open', 200);
    return { session, cursor, rosterVersion };
  }

  private async handleHttpSend(input: SignedCommand) {
    const { command, deviceId } = await this.lobby.verifySignedCommand(input, 'relay-send');
    const roomId = command.roomId;
    this.lobby.assertAdmittedDevice(roomId, deviceId);
    this.consumeCommandId(deviceId, command.id);
    const { session, envelopes } = command.payload;
    if (!isValidSessionId(session)) throw new LobbyError(400, 'Invalid relay session.');
    if (!Array.isArray(envelopes) || envelopes.length === 0 || envelopes.length > RELAY_MAX_SEND_BATCH) {
      throw new LobbyError(400, `Provide between 1 and ${RELAY_MAX_SEND_BATCH} envelopes.`);
    }
    const state = this.getOrCreateHttpsSession(roomId, deviceId, session);
    const accepted: string[] = [];
    const rejected: { id: string; reason: string }[] = [];
    for (const env of envelopes) {
      const verdict = this.processFrame(roomId, deviceId, state, env);
      if (verdict.ok) accepted.push(verdict.id);
      else rejected.push({ id: verdict.id, reason: verdict.reason });
    }
    this.logOp('http-send', 200, { accepted: accepted.length, rejected: rejected.length });
    return { accepted, rejected };
  }

  private async handleHttpPoll(input: SignedCommand, signal?: AbortSignal) {
    const { command, deviceId } = await this.lobby.verifySignedCommand(input, 'relay-poll');
    const roomId = command.roomId;
    this.lobby.assertAdmittedDevice(roomId, deviceId);
    this.consumeCommandId(deviceId, command.id);
    const { session, after: rawAfter, waitSeconds: rawWait, ackCursor } = command.payload;
    if (!isValidSessionId(session)) throw new LobbyError(400, 'Invalid relay session.');
    if (ackCursor !== undefined) {
      if (typeof ackCursor !== 'number' || !Number.isInteger(ackCursor) || ackCursor < 0) {
        throw new LobbyError(400, 'Invalid ackCursor.');
      }
      if (ackCursor > 0) this.ackInbox(roomId, deviceId, ackCursor);
    }
    const after = rawAfter === undefined ? 0 : (typeof rawAfter === 'number' && Number.isInteger(rawAfter) && rawAfter >= 0 ? rawAfter : (() => { throw new LobbyError(400, 'Invalid after cursor.'); })());
    const waitSeconds = rawWait === undefined ? 0 : (typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait >= 0 ? Math.min(rawWait, RELAY_MAX_LONG_POLL_SECONDS) : (() => { throw new LobbyError(400, 'Invalid waitSeconds.'); })());

    const state = this.getOrCreateHttpsSession(roomId, deviceId, session);
    this.wakeConnector?.clearPending(roomId, deviceId);

    const inboxFrames = this.readInbox(roomId, deviceId, after);
    const maxInboxCursor = inboxFrames.length > 0 ? inboxFrames[inboxFrames.length - 1].cursor : Math.max(after, this.getMaxInboxCursor(roomId, deviceId));
    const liveFrames = this.drainHttpsLiveQueues(state, maxInboxCursor);
    const combined = [...inboxFrames, ...liveFrames];
    if (combined.length > 0 || waitSeconds <= 0) {
      this.logOp('http-poll', 200, { frames: combined.length });
      return { frames: combined, cursor: maxInboxCursor };
    }

    if (signal?.aborted) {
      return { frames: [], cursor: maxInboxCursor };
    }

    // Replace any stale waiter on this session before parking the new long-poll.
    if (state.waiter) {
      const prev = state.waiter;
      this.clearWaiter(state);
      prev.resolve({ frames: [], cursor: prev.after });
    }

    const result = await new Promise<{ frames: { cursor: number; envelope: RelayEnvelope }[]; cursor: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (state.waiter?.resolve === resolve) {
          this.clearWaiter(state);
          resolve({ frames: [], cursor: Math.max(after, this.getMaxInboxCursor(roomId, deviceId)) });
        }
      }, Math.round(waitSeconds * 1000));

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          if (state.waiter?.resolve === resolve) {
            this.clearWaiter(state);
            resolve({ frames: [], cursor: Math.max(after, this.getMaxInboxCursor(roomId, deviceId)) });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      state.waiter = { resolve, reject, timer, after: maxInboxCursor, cleanupAbort };
    });

    this.logOp('http-poll', 200, { frames: result.frames.length });
    return result;
  }

  private async handleHttpWakeRegister(input: SignedCommand) {
    const { command, deviceId } = await this.lobby.verifySignedCommand(input, 'relay-wake-register');
    const roomId = command.roomId;
    this.lobby.assertAdmittedDevice(roomId, deviceId);
    this.consumeCommandId(deviceId, command.id);
    if (!this.wakeConnector) throw new LobbyError(503, 'Wake connector is not enabled on this relay.');

    const { url, key, provider, wakeFrom } = command.payload;
    if (url === null) {
      this.wakeConnector.unregister(roomId, deviceId);
      this.lobby.setDeviceWakeable(roomId, deviceId, false);
      this.logOp('http-wake-register', 200, { wakeable: 0 });
      return { inboxId: null, wakeable: false };
    }
    if (!this.lobby.isAgentDevice(roomId, deviceId)) {
      throw new LobbyError(403, 'Only agents can register a wake endpoint.', 'agent-required');
    }
    if (typeof url !== 'string' || typeof key !== 'string') {
      throw new LobbyError(400, 'Provide both webhook url and bearer key, or url: null to unregister.');
    }
    // Who may wake it is signed with the rest of the registration; left out, any member may, as before it existed.
    if (wakeFrom !== undefined && !WAKE_FROM.includes(wakeFrom as WakeFrom)) {
      throw new LobbyError(400, `Choose who may wake this agent: ${WAKE_FROM.join(', ')}.`, 'invalid-wake-from');
    }
    try {
      const registered = this.wakeConnector.register(roomId, deviceId, url, key, provider as WakeProvider | undefined, wakeFrom as WakeFrom | undefined);
      this.lobby.setDeviceWakeable(roomId, deviceId, true);
      this.logOp('http-wake-register', 200, { wakeable: 1 });
      return { inboxId: registered.inboxId, wakeable: true, provider: registered.provider, wakeFrom: registered.wakeFrom };
    } catch (error) {
      if (error instanceof WakeValidationError) throw new LobbyError(400, error.message);
      throw error;
    }
  }

  private async handleHttpState(input: SignedCommand) {
    const { command, deviceId } = await this.lobby.verifySignedCommand(input, ['relay-state-get', 'relay-state-put']);
    const roomId = command.roomId;
    this.lobby.assertAdmittedDevice(roomId, deviceId);

    if (command.action === 'relay-state-get') {
      const row = this.db.query(
        'SELECT state, updated_at FROM relay_sealed_state WHERE room_id = ? AND device_id = ?',
      ).get(roomId, deviceId) as { state: string; updated_at: number } | null;
      this.logOp('http-state-get', 200);
      return { state: row?.state ?? null, updatedAt: row?.updated_at ?? null };
    }

    this.consumeCommandId(deviceId, command.id);
    const blob = command.payload.state;
    if (blob === null) {
      this.db.query('DELETE FROM relay_sealed_state WHERE room_id = ? AND device_id = ?').run(roomId, deviceId);
      this.logOp('http-state-put', 200);
      return { state: null, updatedAt: null };
    }
    if (typeof blob !== 'string' || blob.length === 0 || blob.length % 4 !== 0 || !BASE64_STD.test(blob)) {
      throw new LobbyError(400, 'Sealed state must be a valid base64 string or null.');
    }
    if (blob.length > SEALED_STATE_MAX_BYTES) {
      throw new LobbyError(413, `Sealed state exceeds maximum ${SEALED_STATE_MAX_BYTES} bytes.`);
    }
    const updatedAt = this.now();
    this.db.query(
      'INSERT OR REPLACE INTO relay_sealed_state (room_id, device_id, state, bytes, updated_at) VALUES (?,?,?,?,?)',
    ).run(roomId, deviceId, blob, blob.length, updatedAt);
    this.logOp('http-state-put', 200);
    return { state: blob, updatedAt };
  }

  /** Immediately closes removed device sockets/polls and deletes its inbox, sealed state, and wake registration. */
  private handleDeviceRemoved(roomId: string, deviceId: string) {
    const key = `${roomId}:${deviceId}`;
    const ws = this.sockets.get(key);
    if (ws) {
      this.sockets.delete(key);
      this.unwatch(ws);
      this.sendImmediate(ws, { t: 'error', code: 'removed', message: 'This device was removed from the room.' });
      try { ws.close(4003, 'Removed'); } catch { /* ignore */ }
    }
    const httpsSession = this.httpsSessions.get(key);
    if (httpsSession) {
      if (httpsSession.waiter) {
        const waiter = httpsSession.waiter;
        this.clearWaiter(httpsSession);
        waiter.reject(new LobbyError(403, 'This device was removed from the room.'));
      }
      this.httpsSessions.delete(key);
    }
    this.rateWindows.delete(key);
    const senderPrefix = `${roomId}:${deviceId}:`;
    for (const seenKey of this.seenFrames.keys()) {
      if (seenKey.startsWith(senderPrefix)) this.seenFrames.delete(seenKey);
    }
    this.db.query('DELETE FROM relay_inbox WHERE room_id = ? AND recipient_id = ?').run(roomId, deviceId);
    this.db.query('DELETE FROM relay_sealed_state WHERE room_id = ? AND device_id = ?').run(roomId, deviceId);
    this.wakeConnector?.unregister(roomId, deviceId);
    this.logOp('device-removed', 200);
  }

  /** Immediately closes all sockets/polls in a closed or expired room and deletes all relay data for it. */
  private handleRoomClosed(roomId: string) {
    const prefix = `${roomId}:`;
    for (const [key, ws] of this.sockets) {
      if (!key.startsWith(prefix)) continue;
      this.sockets.delete(key);
      this.unwatch(ws);
      this.sendImmediate(ws, { t: 'error', code: ROOM_CLOSED, message: 'This room was closed.' });
      try { ws.close(4010, ROOM_CLOSED); } catch { /* ignore */ }
    }
    for (const [key, session] of this.httpsSessions) {
      if (!key.startsWith(prefix)) continue;
      if (session.waiter) {
        const waiter = session.waiter;
        this.clearWaiter(session);
        waiter.reject(new LobbyError(410, 'This room was closed.', ROOM_CLOSED));
      }
      this.httpsSessions.delete(key);
    }
    for (const key of this.rateWindows.keys()) {
      if (key.startsWith(prefix)) this.rateWindows.delete(key);
    }
    for (const key of this.seenFrames.keys()) {
      if (key.startsWith(prefix)) this.seenFrames.delete(key);
    }
    this.db.query('DELETE FROM relay_inbox WHERE room_id = ?').run(roomId);
    this.db.query('DELETE FROM relay_sealed_state WHERE room_id = ?').run(roomId);
    this.wakeConnector?.deleteRoom(roomId);
    this.logOp('room-closed', 200);
  }

  /** A socket that watches its room's status, pushed the status now (presence and signals as a status poll would). */
  private pushStatus(ws: ServerWebSocket<RelaySocketData>) {
    const watch = ws.data.watch;
    if (!watch || !ws.data.authenticated || !this.openSockets.has(ws)) return;
    // A push keeps the device present: none for a client gone quiet, whatever brought the push.
    if (this.now() - (ws.data.heardAt ?? 0) > STATUS_CLIENT_QUIET_MS) return;
    if (ws.data.statusPending) { clearTimeout(ws.data.statusPending); ws.data.statusPending = undefined; }
    try {
      const status = this.lobby.statusFor(ws.data.roomId!, ws.data.deviceId!, { session: watch.session, cursor: watch.cursor, ...(watch.epoch ? { epoch: watch.epoch } : {}) }, ws.data.origin);
      this.enqueueSocket(ws, 'primary', { t: 'status', status });
    } catch (error) {
      // A closed room or a removed device also closes the socket (handleRoomClosed, handleDeviceRemoved).
      const status = error instanceof LobbyError ? error.status : 500;
      const code = error instanceof LobbyError && error.code ? error.code : undefined;
      // Only the room service's own messages go out; anything else (a database error) stays on the server.
      this.enqueueSocket(ws, 'primary', { t: 'status-error', status, ...(code ? { code } : {}), message: error instanceof LobbyError ? error.message : 'Status unavailable.' });
    }
  }
  private schedulePush(ws: ServerWebSocket<RelaySocketData>) {
    if (!ws.data.watch || ws.data.statusPending) return;
    ws.data.statusPending = setTimeout(() => { ws.data.statusPending = undefined; this.pushStatus(ws); }, STATUS_PUSH_DEBOUNCE_MS);
  }
  private unwatch(ws: ServerWebSocket<RelaySocketData>) {
    if (ws.data.statusTimer) { clearInterval(ws.data.statusTimer); ws.data.statusTimer = undefined; }
    if (ws.data.statusPending) { clearTimeout(ws.data.statusPending); ws.data.statusPending = undefined; }
    ws.data.watch = undefined;
  }
  /** A room's status changed: the sockets watching it (or, for a signal, its recipient's) get it pushed. */
  private handleRoomChanged(roomId: string, deviceId?: string) {
    if (deviceId) {
      const ws = this.sockets.get(`${roomId}:${deviceId}`);
      if (ws) this.schedulePush(ws);
      return;
    }
    const prefix = `${roomId}:`;
    for (const [key, ws] of this.sockets) if (key.startsWith(prefix)) this.schedulePush(ws);
  }

  /** Cleanly stops all timers, closes open sockets, resolves waiting long-polls, and closes the relay SQLite DB. */
  close() {
    this.unsubRemoved();
    this.unsubClosed();
    this.unsubChanged();
    for (const ws of this.openSockets) {
      if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
      if (ws.data.heartbeatTimer) clearInterval(ws.data.heartbeatTimer);
      this.unwatch(ws);
      try { ws.close(1001, 'Server shutting down'); } catch { /* ignore */ }
    }
    this.openSockets.clear();
    this.sockets.clear();
    for (const session of this.httpsSessions.values()) {
      if (session.waiter) {
        const waiter = session.waiter;
        this.clearWaiter(session);
        waiter.resolve({ frames: [], cursor: waiter.after });
      }
    }
    this.httpsSessions.clear();
    this.db.close();
  }
}
