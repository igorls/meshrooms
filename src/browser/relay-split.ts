import type { Command, SignedCommand } from './protocol';
import {
  encryptRelayEnvelope,
  isValidRelayEnvelopeShape,
  RELAY_ENVELOPE_ID_PATTERN,
  RELAY_ENVELOPE_VERSION,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_PADDED_PLAINTEXT_BYTES,
  RELAY_PADDING_BUCKETS,
  type EncryptEnvelopeOptions,
  type RelayEnvelope,
  type RosterEntry,
} from './relay-crypto';

const GCM_TAG_BYTES = 16;
const textEncoder = new TextEncoder();

function utf8Len(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function paddedBucketSize(plainBytes: number): number {
  const needed = 4 + plainBytes;
  for (const b of RELAY_PADDING_BUCKETS) {
    const cap = Math.min(b, RELAY_MAX_PADDED_PLAINTEXT_BYTES);
    if (needed <= cap) return cap;
  }
  return 0;
}

/** Deterministic per-slice envelope id (`1..128` printable ASCII chars); returns `baseId` unchanged when `total <= 1`. */
export function sliceEnvelopeId(baseId: string, index: number, total: number): string {
  if (total <= 1) return baseId;
  const suffix = `:${index}`;
  if (baseId.length + suffix.length <= 128) return `${baseId}${suffix}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < baseId.length; i++) h = Math.imul(h ^ baseId.charCodeAt(i), 0x01000193);
  return `${baseId.slice(0, 119 - suffix.length)}-${(h >>> 0).toString(16).padStart(8, '0')}${suffix}`;
}

/** Filters and deduplicates `wake` down to recipients present in `slice`, preserving order. */
export function sliceRelayWake(wake: readonly string[] | undefined, slice: readonly RosterEntry[]): string[] | undefined {
  if (!wake?.length) return undefined;
  const ids = new Set(slice.map(r => r.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of wake) {
    if (ids.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length ? out : undefined;
}

/**
 * Partitions `options.recipients` into the fewest ordered slices whose sealed `RelayEnvelope` JSON wire bytes each
 * stay `<= RELAY_MAX_FRAME_BYTES` (32 KB). Keeps the single-slice fast path whenever all recipients fit one envelope.
 */
export function splitRelayRecipients(packet: unknown, opts: Omit<EncryptEnvelopeOptions, 'sign'>): RosterEntry[][] {
  const { recipients } = opts;
  if (recipients.length <= 1) return [[...recipients]];
  const raw = JSON.stringify(packet);
  const bucket = raw === undefined ? 0 : paddedBucketSize(utf8Len(raw));
  if (!bucket) return [[...recipients]];
  const ctChars = Math.ceil((bucket + GCM_TAG_BYTES) / 3) * 4;
  const base = (id: string, seq: number) =>
    utf8Len(JSON.stringify({
      v: RELAY_ENVELOPE_VERSION,
      room: opts.room,
      from: opts.from,
      id,
      seq,
      roster: opts.rosterVersion,
      ...(opts.rosterHash ? { rh: opts.rosterHash } : {}),
      ...(opts.rosterHead ? { rs: opts.rosterHead } : {}),
      ...(opts.rosterTransfers?.length ? { rt: opts.rosterTransfers } : {}),
      lane: opts.lane,
      to: {},
      ...(opts.hold ? { hold: true } : {}),
      epk: 'A'.repeat(88),
      iv: 'A'.repeat(16),
      ct: '',
      sig: 'A'.repeat(88),
    })) + ctChars;

  const idLens = recipients.map(r => utf8Len(JSON.stringify(r.id)));
  let allBytes = base(opts.id, opts.seq) + recipients.length - 1 + (opts.wake?.length ? 8 + utf8Len(JSON.stringify(opts.wake)) : 0);
  for (const b of idLens) allBytes += b + 83;
  if (allBytes <= RELAY_MAX_FRAME_BYTES) return [[...recipients]];

  const wakeSet = opts.wake?.length ? new Set(opts.wake) : undefined;
  const slices: RosterEntry[][] = [];
  let cur: RosterEntry[] = [];
  let bytes = base(sliceEnvelopeId(opts.id, 0, 2), opts.seq);
  let woken = 0;

  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    const k = idLens[i];
    const w = wakeSet?.has(r.id) === true;
    const add = (cur.length ? 1 : 0) + k + 83 + (!w ? 0 : woken ? 1 + k : 10 + k);
    if (cur.length && bytes + add > RELAY_MAX_FRAME_BYTES) {
      slices.push(cur);
      cur = [r];
      bytes = base(sliceEnvelopeId(opts.id, slices.length, 2), opts.seq + slices.length) + k + 83 + (w ? 10 + k : 0);
      woken = w ? 1 : 0;
    } else {
      cur.push(r);
      bytes += add;
      if (w) woken++;
    }
  }
  if (cur.length) slices.push(cur);
  return slices;
}

/**
 * Encrypts `packet` into one or more protocol-v2 `RelayEnvelope`s, splitting recipients across envelopes only when a
 * single envelope would exceed `RELAY_MAX_FRAME_BYTES` (32 KB).
 */
export async function encryptRelayEnvelopes(packet: unknown, options: EncryptEnvelopeOptions): Promise<RelayEnvelope[]> {
  const seen = new Set<string>();
  for (const r of options.recipients) {
    if (r.id === options.from) throw new Error('Relay envelope cannot be addressed to sender');
    if (seen.has(r.id)) throw new Error(`Duplicate recipient ${r.id}`);
    seen.add(r.id);
  }
  if (!options.id || !RELAY_ENVELOPE_ID_PATTERN.test(options.id)) {
    return [await encryptRelayEnvelope(packet, options)];
  }
  const slices = splitRelayRecipients(packet, options);
  if (slices.length <= 1) return [await encryptRelayEnvelope(packet, options)];
  const out: RelayEnvelope[] = [];
  for (let i = 0; i < slices.length; i++) {
    out.push(await encryptRelayEnvelope(packet, {
      ...options,
      id: sliceEnvelopeId(options.id, i, slices.length),
      seq: options.seq + i,
      recipients: slices[i],
      wake: sliceRelayWake(options.wake, slices[i]),
    }));
  }
  return out;
}

export type SplitSettleFn = (ok: boolean, reason?: string, status?: number) => void;

/** Aggregates per-slice relay settlements into a single logical `onAccepted` / `onRejected` notification. */
export function createSplitSettlement(
  logicalId: string,
  total: number,
  onAccepted?: (id: string) => void,
  onRejected?: (id: string, reason: string, status?: number) => void,
): SplitSettleFn {
  let left = total;
  let okCount = 0;
  let err: [string, number?] | undefined;
  let done = false;
  return (ok, reason, status) => {
    if (done) return;
    if (ok) okCount++;
    else if (!reason?.startsWith('withdrawn')) err ??= [reason ?? 'rejected', status];
    if (--left <= 0) {
      done = true;
      if (err) onRejected?.(logicalId, err[0], err[1]);
      else if (okCount) onAccepted?.(logicalId);
      else onRejected?.(logicalId, reason ?? 'withdrawn: its recipients were removed from the room');
    }
  };
}

export function expandPacketSlices<T extends object>(ctx: {
  entry: T;
  queue: T[];
  limit: number;
  packet: unknown;
  options: Omit<EncryptEnvelopeOptions, 'seq' | 'id' | 'sign'>;
  id: string;
  seqFloor: number;
  without: Set<string>;
  isAddressed: (item: T) => boolean;
  evictTo: (maxLen: number) => boolean;
  noteDropped: () => void;
  mayReceive?: (deviceId: string) => boolean;
  onAccepted?: (id: string) => void;
  onRejected?: (id: string, reason: string, status?: number) => void;
  makeItem: (partId: string, recipients: readonly RosterEntry[], wake: string[] | undefined, settle: SplitSettleFn) => T;
}): void {
  const {
    entry, queue, limit, packet, options, id, seqFloor, without,
    isAddressed, evictTo, noteDropped, mayReceive, onAccepted, onRejected, makeItem,
  } = ctx;
  if (!queue.includes(entry)) return;
  if (mayReceive) {
    for (const r of options.recipients) if (!mayReceive(r.id)) without.add(r.id);
  }
  const active = options.recipients.filter(r => !without.has(r.id));
  if (active.length <= 1) return;
  const activeWake = options.wake ? options.wake.filter(w => !without.has(w)) : undefined;
  const slices = splitRelayRecipients(packet, {
    ...options,
    id,
    seq: Math.max(seqFloor, 999_999_999),
    recipients: active,
    wake: activeWake,
  });
  if (slices.length <= 1) return;

  let pinned = 0;
  for (const it of queue) if (it !== entry && isAddressed(it)) pinned++;
  if (pinned + slices.length > limit || !evictTo(limit - slices.length + 2)) {
    const at = queue.indexOf(entry);
    if (at >= 0) queue.splice(at, 1);
    if (!isAddressed(entry)) noteDropped();
    onRejected?.(id, 'queue-full');
    return;
  }

  const at = queue.indexOf(entry);
  if (at < 0) return;
  const onSettle = createSplitSettlement(id, slices.length, onAccepted, onRejected);
  const items = slices.map((s, i) =>
    makeItem(sliceEnvelopeId(id, i, slices.length), s, sliceRelayWake(activeWake, s), onSettle),
  );
  queue.splice(at, 1, ...items);
}

const HTTPS_SEND_BATCH_MAX_BYTES = 56 * 1024;
const HTTPS_SEND_BATCH_MAX_COUNT = 32;

export interface RelayOneShotHost {
  readonly relayUrl: string;
  readonly WebSocketImpl: (new (url: string) => WebSocket) | undefined;
  readonly wssUpgradeTimeoutMs: number;
  readonly rosterVersionFn: () => number;
  session: string;
  seq: number;
  cursor: number;
  ackedCursor: number;
  isConnected(): boolean;
  mayLeave(envelope: RelayEnvelope): boolean;
  signCommand(action: Command['action'], payload: Record<string, unknown>): Promise<SignedCommand>;
  postRelayJson<T>(
    path: string,
    action: Command['action'],
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
    recheck?: () => boolean,
  ): Promise<T>;
  ackInboxCursor(cursor: number, mayAck?: () => boolean): Promise<void>;
}

export async function drainRelayOnce(
  host: RelayOneShotHost,
  options: { waitSeconds?: number; maxPolls?: number; ack?: boolean; preferHttps?: boolean },
  helpers: {
    makeStatusError: (message: string, status?: number) => Error;
    mapWssCloseStatus: (code: number | undefined) => 403 | 410 | undefined;
    mapWssErrorStatus: (msg: Record<string, unknown>) => number | undefined;
    wssErrorMessage: (msg: Record<string, unknown>) => string;
  },
): Promise<{
  frames: { cursor: number; envelope: RelayEnvelope }[];
  cursor: number;
  carrier: 'wss' | 'https';
}> {
  const waitSeconds = options.waitSeconds ?? 0;
  if (!options.preferHttps && host.WebSocketImpl) {
    const wssResult = await tryDrainOnceWss(host, waitSeconds, options.ack === true, helpers);
    if (wssResult) return wssResult;
  }
  const maxPolls = options.maxPolls ?? 10;
  host.session = crypto.randomUUID();
  host.seq = 0;

  const opened = await host.postRelayJson<{ session?: string; cursor?: number }>(
    '/open',
    'relay-open',
    { session: host.session, rosterVersion: host.rosterVersionFn() },
  );
  if (typeof opened.session === 'string' && opened.session) host.session = opened.session;

  let cursor = host.cursor;
  const frames: { cursor: number; envelope: RelayEnvelope }[] = [];
  for (let i = 0; i < maxPolls; i++) {
    const res = await host.postRelayJson<{
      frames?: { cursor: number; envelope: RelayEnvelope }[];
      cursor?: number;
    }>('/poll', 'relay-poll', {
      session: host.session,
      after: cursor,
      waitSeconds: i === 0 ? waitSeconds : 0,
      ...(options.ack && cursor > 0 ? { ackCursor: cursor } : {}),
    });
    const batch = Array.isArray(res.frames) ? res.frames : [];
    if (!batch.length) {
      if (typeof res.cursor === 'number' && res.cursor > cursor) cursor = res.cursor;
      break;
    }
    for (const item of batch) {
      if (typeof item?.cursor === 'number' && item.cursor > cursor) cursor = item.cursor;
      if (isValidRelayEnvelopeShape(item?.envelope)) {
        frames.push({ cursor: item.cursor, envelope: item.envelope });
      }
    }
    if (typeof res.cursor === 'number' && res.cursor > cursor) cursor = res.cursor;
    if (batch.length < 50) break;
  }
  if (options.ack && cursor > 0) {
    await host.ackInboxCursor(cursor);
  }
  host.cursor = Math.max(host.cursor, cursor);
  return { frames, cursor, carrier: 'https' };
}

function tryDrainOnceWss(
  host: RelayOneShotHost,
  waitSeconds: number,
  ack: boolean,
  helpers: {
    makeStatusError: (message: string, status?: number) => Error;
    mapWssCloseStatus: (code: number | undefined) => 403 | 410 | undefined;
    mapWssErrorStatus: (msg: Record<string, unknown>) => number | undefined;
    wssErrorMessage: (msg: Record<string, unknown>) => string;
  },
): Promise<{
  frames: { cursor: number; envelope: RelayEnvelope }[];
  cursor: number;
  carrier: 'wss';
} | null> {
  const WsCtor = host.WebSocketImpl;
  if (!WsCtor) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WsCtor(host.relayUrl);
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    let authed = false;
    let maxCursor = host.cursor;
    const frames: { cursor: number; envelope: RelayEnvelope }[] = [];
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let upgradeTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
      if (upgradeTimer) { clearTimeout(upgradeTimer); upgradeTimer = undefined; }
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch { /* ignore */ }
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      if (ack && maxCursor > 0 && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ t: 'ack', cursor: maxCursor })); } catch { /* ignore */ }
        host.ackedCursor = Math.max(host.ackedCursor, maxCursor);
      }
      host.cursor = Math.max(host.cursor, maxCursor);
      cleanup();
      resolve({ frames, cursor: maxCursor, carrier: 'wss' });
    };

    const fallbackToHttps = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };

    const failTerminal = (status: number, message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(helpers.makeStatusError(message, status));
    };

    const armIdle = (ms: number) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(finishSuccess, ms);
    };

    upgradeTimer = setTimeout(() => {
      if (!authed) fallbackToHttps();
    }, host.wssUpgradeTimeoutMs);

    ws.onerror = () => {
      if (!authed) fallbackToHttps();
    };

    ws.onclose = event => {
      if (settled) return;
      const terminalClose = helpers.mapWssCloseStatus(event?.code);
      if (terminalClose !== undefined) {
        failTerminal(terminalClose, event?.reason || (terminalClose === 403 ? 'Removed from room.' : 'Room closed.'));
        return;
      }
      if (!authed) fallbackToHttps();
      else finishSuccess();
    };

    ws.onmessage = async event => {
      if (settled) return;
      const raw = typeof event.data === 'string'
        ? event.data
        : event.data instanceof ArrayBuffer
          ? new TextDecoder().decode(event.data)
          : ArrayBuffer.isView(event.data)
            ? new TextDecoder().decode(event.data)
            : '';
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.t === 'challenge' && typeof msg.nonce === 'string') {
        try {
          host.session = crypto.randomUUID();
          host.seq = 0;
          const signed = await host.signCommand('relay-open', {
            nonce: msg.nonce,
            session: host.session,
            rosterVersion: host.rosterVersionFn(),
            ...(host.cursor > 0 ? { after: host.cursor } : {}),
          });
          if (!settled && ws.readyState === 1) ws.send(JSON.stringify({ t: 'auth', signed }));
        } catch {
          fallbackToHttps();
        }
        return;
      }
      if (msg.t === 'error') {
        const status = helpers.mapWssErrorStatus(msg);
        const reason = helpers.wssErrorMessage(msg);
        if (status === 403 || status === 410) { failTerminal(status, reason); return; }
        if (!authed) fallbackToHttps();
        return;
      }
      if (msg.t === 'ready' || msg.t === 'authed' || msg.t === 'open' || msg.t === 'ok') {
        if (upgradeTimer) { clearTimeout(upgradeTimer); upgradeTimer = undefined; }
        authed = true;
        armIdle(waitSeconds > 0 ? waitSeconds * 1000 : 120);
        return;
      }
      if (msg.t === 'frame' && isValidRelayEnvelopeShape(msg.envelope)) {
        const c = typeof msg.cursor === 'number' && Number.isInteger(msg.cursor) ? msg.cursor : maxCursor;
        if (c > maxCursor) maxCursor = c;
        frames.push({ cursor: c, envelope: msg.envelope });
        if (authed) {
          armIdle(waitSeconds > 0 ? Math.min(waitSeconds * 1000, 150) : 80);
        }
      }
    };
  });
}

export async function sendRelayOnce(
  host: RelayOneShotHost,
  envelopes: RelayEnvelope[],
  StaleBatchCtor: new (msg?: string) => Error,
): Promise<{
  accepted: string[];
  rejected: { id: string; reason: string }[];
}> {
  if (!host.isConnected()) {
    const opened = await host.postRelayJson<{ session?: string }>(
      '/open',
      'relay-open',
      { session: host.session, rosterVersion: host.rosterVersionFn() },
    );
    if (typeof opened.session === 'string' && opened.session) host.session = opened.session;
  }
  const accepted: string[] = [];
  const rejected: { id: string; reason: string }[] = [];
  let batch: RelayEnvelope[] = [];
  let batchBytes = 0;

  const withdraw = (env: RelayEnvelope) => rejected.push({ id: env.id, reason: 'withdrawn: its recipients were removed from the room' });
  const flushBatch = async () => {
    let res: { accepted?: string[]; rejected?: { id: string; reason: string }[] } | undefined;
    while (batch.length) {
      const leaving = batch.filter(env => host.mayLeave(env));
      for (const env of batch) if (!leaving.includes(env)) withdraw(env);
      batch = leaving;
      if (!batch.length) break;
      try {
        res = await host.postRelayJson<{
          accepted?: string[];
          rejected?: { id: string; reason: string }[];
        }>('/send', 'relay-send', { session: host.session, envelopes: batch }, undefined, undefined, () => batch.every(env => host.mayLeave(env)));
        break;
      } catch (error) {
        if (!(error instanceof StaleBatchCtor)) throw error;
      }
    }
    if (!res) { batch = []; batchBytes = 0; return; }
    if (Array.isArray(res.accepted)) accepted.push(...res.accepted);
    if (Array.isArray(res.rejected)) rejected.push(...res.rejected);
    batch = [];
    batchBytes = 0;
  };

  for (const env of envelopes) {
    const bytes = utf8Len(JSON.stringify(env));
    if (bytes > RELAY_MAX_FRAME_BYTES) {
      rejected.push({ id: env.id, reason: 'oversized' });
      continue;
    }
    if (!host.mayLeave(env)) { withdraw(env); continue; }
    if (batch.length >= HTTPS_SEND_BATCH_MAX_COUNT || (batch.length > 0 && batchBytes + bytes > HTTPS_SEND_BATCH_MAX_BYTES)) {
      await flushBatch();
    }
    batch.push(env);
    batchBytes += bytes;
  }
  await flushBatch();
  return { accepted, rejected };
}
