import { cleanName } from '../attachments';
import { domainError } from './errors';
import { isSha256 } from './files';

/**
 * Direct files (docs/flows/direct-files.md): a large file *offered* in a signed message, fetched only by whoever asks,
 * piece by piece between devices on a direct WebRTC path. The signed offer names the manifest (every piece's SHA-256),
 * so each piece is checked on arrival, a transfer resumes from verified pieces, and several holders can send at once.
 * The control packets are unsigned envelopes like `file-*`; the bytes go on one pre-negotiated binary channel.
 */
export type DirectOffer = { id: string; name: string; type: string; size: number; pieceSize: number; pieces: number; manifest: string };
export const MAX_MESSAGE_OFFERS = 4;
export const MiB = 1024 * 1024;
export const PIECE_SIZE = 4 * MiB, LARGE_PIECE_SIZE = 16 * MiB, LARGE_ABOVE = 64 * 1024 * MiB;
/** The largest file an offer may name (4 TiB), which keeps its manifest under the attachment limit. */
export const MAX_OFFER_SIZE = 2 ** 42;
/** Both ends create this channel with the connection (`negotiated: true`), so using it never renegotiates. */
export const DIRECT_CHANNEL_LABEL = 'meshrooms-direct-v1', DIRECT_CHANNEL_ID = 1000;
/** Manifest bytes (32), piece index (u32), offset within the piece (u32). */
export const FRAME_HEADER = 40;
/** The SCTP message size every browser and the bridge accept; larger only when the connection says so. */
export const MIN_MESSAGE_SIZE = 16 * 1024, MAX_FRAME = 64 * 1024;
export const HIGH_WATER = 16 * MiB, LOW_WATER = 4 * MiB;
const STALL_MS = 15_000, RETRY_MS = 20_000, BAD_MS = 10 * 60_000, CHECKPOINT_BYTES = 64 * MiB, CHECKPOINT_MS = 30_000;
const HOLDERS = 3, PIECES_PER_HOLDER = 4, INFLIGHT_BYTES = 64 * MiB, RECEIVERS = 2, MAX_RANGES = 1000;
/** How often an upload checks, within a piece, that its path is still direct (it also checks before every piece). */
const PATH_CHECK_MS = 2000;

export const pieceSizeFor = (size: number) => size > LARGE_ABOVE ? LARGE_PIECE_SIZE : PIECE_SIZE;
export const pieceLength = (offer: Pick<DirectOffer, 'size' | 'pieceSize'>, piece: number) => Math.min(offer.pieceSize, offer.size - piece * offer.pieceSize);

export function validOffers(list: unknown): list is DirectOffer[] {
  if (!Array.isArray(list) || !list.length || list.length > MAX_MESSAGE_OFFERS) return false;
  const ids = new Set<string>();
  for (const o of list) {
    if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !/^[a-f0-9-]{36}$/.test(o.id) || ids.has(o.id)) return false;
    if (typeof o.name !== 'string' || !o.name || cleanName(o.name, '') !== o.name || typeof o.type !== 'string' || o.type.length > 100) return false;
    if (!Number.isSafeInteger(o.size) || o.size < 1 || o.size > MAX_OFFER_SIZE || o.pieceSize !== pieceSizeFor(o.size) || o.pieces !== Math.ceil(o.size / o.pieceSize)) return false;
    if (!isSha256(o.manifest) || Object.keys(o).some(k => !['id', 'name', 'type', 'size', 'pieceSize', 'pieces', 'manifest'].includes(k))) return false;
    ids.add(o.id);
  }
  return true;
}

/** "2.3 GB", "640 KB": decimal units, as file managers show them. */
export function formatSize(bytes: number) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return unit === 0 ? `${bytes} bytes` : `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')} ${units[unit]}`;
}
/** What older devices show; current devices recognize it and show the offers instead. */
export const offerText = (offers: DirectOffer[]) => `Offered ${offers.map(o => `${o.name} (${formatSize(o.size)})`).join(', ')} to download directly`;

const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
export const fromHex = (value: string) => Uint8Array.from(value.match(/../g)!, h => parseInt(h, 16));
async function digest(bytes: Uint8Array) { return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)); }

/**
 * Hashes a file piece by piece into its manifest and offer. Only one piece is in memory at a time, so a file of any
 * size prepares in flat memory; `progress` gets the fraction done.
 */
export async function prepareOffer(file: Blob, name: string, progress?: (done: number) => void, id = crypto.randomUUID()) {
  if (!file.size) throw new Error('That file is empty.');
  if (!Number.isSafeInteger(file.size) || file.size > MAX_OFFER_SIZE) throw domainError('direct-file-too-large', 'That file is too large to send directly. The limit is 4 TiB.');
  const pieceSize = pieceSizeFor(file.size), pieces = Math.ceil(file.size / pieceSize);
  const manifest = new Uint8Array(pieces * 32);
  for (let i = 0; i < pieces; i++) {
    const bytes = new Uint8Array(await file.slice(i * pieceSize, Math.min(file.size, (i + 1) * pieceSize)).arrayBuffer());
    manifest.set(await digest(bytes), i * 32);
    progress?.((i + 1) / pieces);
  }
  const offer: DirectOffer = { id, name: cleanName(name, 'file'), type: (file.type || 'application/octet-stream').slice(0, 100), size: file.size, pieceSize, pieces, manifest: hex(await digest(manifest)) };
  return { offer, manifest };
}
export async function validManifest(offer: DirectOffer, manifest: Uint8Array) {
  return manifest.length === offer.pieces * 32 && hex(await digest(manifest)) === offer.manifest;
}

/** Held pieces as a bit set. */
export class Pieces {
  readonly bits: Uint8Array;
  count = 0;
  constructor(readonly total: number, bits?: Uint8Array) {
    this.bits = new Uint8Array(Math.ceil(total / 8));
    if (bits) for (let i = 0; i < total; i++) if (bits[i >> 3] & (1 << (i & 7))) this.add(i);
  }
  has(i: number) { return (this.bits[i >> 3] & (1 << (i & 7))) !== 0; }
  add(i: number) { if (i >= 0 && i < this.total && !this.has(i)) { this.bits[i >> 3] |= 1 << (i & 7); this.count++; } }
  get complete() { return this.count === this.total; }
  /** Inclusive ranges of held pieces. */
  ranges() {
    const out: [number, number][] = [];
    for (let i = 0; i < this.total; i++) if (this.has(i)) { const from = i; while (i + 1 < this.total && this.has(i + 1)) i++; out.push([from, i]); }
    return out;
  }
  static fromRanges(total: number, ranges: unknown): Pieces | undefined {
    if (!Array.isArray(ranges)) return undefined;
    const set = new Pieces(total);
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 2 || !Number.isSafeInteger(r[0]) || !Number.isSafeInteger(r[1]) || r[0] < 0 || r[1] < r[0] || r[1] >= total) return undefined;
      for (let i = r[0]; i <= r[1]; i++) set.add(i);
    }
    return set;
  }
}

export function encodeFrame(manifest: Uint8Array, piece: number, offset: number, data: Uint8Array) {
  const frame = new Uint8Array(FRAME_HEADER + data.length);
  frame.set(manifest, 0);
  const view = new DataView(frame.buffer);
  view.setUint32(32, piece); view.setUint32(36, offset);
  frame.set(data, FRAME_HEADER);
  return frame;
}
export function decodeFrame(buffer: ArrayBuffer | Uint8Array) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length <= FRAME_HEADER) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { manifest: hex(bytes.subarray(0, 32)), piece: view.getUint32(32), offset: view.getUint32(36), data: bytes.subarray(FRAME_HEADER) };
}
/** Data bytes per frame: the connection's message limit, never below what every peer accepts, never above 64 KiB. */
export const frameData = (maxMessageSize?: number) => Math.min(MAX_FRAME, Math.max(MIN_MESSAGE_SIZE, maxMessageSize || MIN_MESSAGE_SIZE)) - FRAME_HEADER;

export type DirectPacket =
  | { kind: 'direct-have'; roomId: string; manifest: string; all?: true; ranges?: [number, number][]; part?: number; parts?: number }
  | { kind: 'direct-want'; roomId: string; manifest: string; pieces: [number, number][] }
  | { kind: 'direct-cancel'; roomId: string; manifest: string }
  | { kind: 'direct-done'; roomId: string; manifest: string; piece: number }
  | { kind: 'direct-refuse'; roomId: string; manifest: string; reason: 'not-direct' | 'busy' | 'missing' | 'stopped' };
export const isDirectPacket = (p: unknown): p is DirectPacket => typeof (p as { kind?: unknown })?.kind === 'string' && (p as { kind: string }).kind.startsWith('direct-');

export interface BinaryChannel {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold?: number;
  send(data: Uint8Array): void;
  addEventListener?(type: string, listener: () => void, options?: { once?: boolean }): void;
  removeEventListener?(type: string, listener: () => void): void;
}
/** Where a download's verified pieces go: written in place, made durable by `commit`, finished by `close`. */
export interface DirectSink {
  write(offset: number, bytes: Uint8Array): Promise<void>;
  commit(): Promise<void>;
  close(): Promise<void>;
  /** Lets go of the file without keeping what isn't committed (Cancel), after the writes already under way. */
  abort?(): Promise<void>;
  /** The finished file, for sharing it on and for Save. */
  file(): Promise<Blob>;
}
export type Download = {
  offer: DirectOffer; digests: Uint8Array; have: Pieces; sink: DirectSink;
  /** Pieces verified and written but not yet committed: they count as held after the next commit. */
  pending: number[]; pendingBytes: number; committedAt: number;
  /**
   * Pieces that arrived in full and are being checked and written, with their sizes (their bytes are still in memory),
   * and pieces whose commit is under way. Neither is asked for again; a bad piece or a failure lets them go.
   */
  writing: Map<number, number>; committing: Set<number>;
  inflight: Map<number, { peer: string; buffer: Uint8Array; received: number; since: number }>;
  holders: Map<string, Pieces | 'all'>; refused: Map<string, { reason: string; until: number }>; distrusted: Map<string, number>;
  paused: boolean; damaged: boolean; done: boolean; failed?: string;
  /** Bytes received in the last few seconds, for speed. */
  samples: { at: number; bytes: number }[];
};
export type DirectState =
  | { state: 'waiting' | 'no-direct' | 'paused' | 'fetching' | 'done' | 'failed'; received: number; size: number; speed: number; sources: number; reason?: string };
type Share = { offer: DirectOffer; manifest: Uint8Array; source: Blob; uploads: Map<string, { cancelled: boolean; wake?: () => void; queue: number[] }> };
type Options = {
  roomId: string;
  control: (peer: string, packet: DirectPacket) => boolean;
  binary: (peer: string) => (BinaryChannel & { maxMessageSize?: number }) | undefined;
  /** Connected, admitted devices that announced direct files. */
  peers: () => string[];
  /** Whether bytes may go to or come from this peer now: a direct path, checked strictly (fails closed). */
  allowed: (peer: string) => Promise<boolean>;
  /** The offer, when a verified message `peer` may see names this manifest. */
  offered: (manifest: string, peer: string) => DirectOffer | undefined;
  /** The device that made the offer, asked first. */
  author: (manifest: string) => string | undefined;
  /** Saves which pieces are held after each commit, for resume after a reload. */
  persist?: (download: Download) => void;
  /** A download finished: the caller may share it on. */
  finished?: (download: Download) => void;
  changed?: () => void; now?: () => number;
};

/** Serves shared files and pulls downloads, over each peer's binary channel. */
export class DirectTransfers {
  private shares = new Map<string, Share>();
  private downloads = new Map<string, Download>();
  /** Pieces being checked and written right now, so `stop` can wait for them. */
  private verifying = new Set<Promise<void>>();
  private stopped = false;
  constructor(private o: Options) {}
  private now() { return this.o.now?.() ?? Date.now(); }
  private control(peer: string, packet: DirectPacket) { try { return this.o.control(peer, packet); } catch { return false; } }

  // ---- Sharing ----
  share(offer: DirectOffer, manifest: Uint8Array, source: Blob) {
    this.shares.set(offer.manifest, { offer, manifest, source, uploads: new Map() });
    for (const peer of this.o.peers()) this.control(peer, { kind: 'direct-have', roomId: this.o.roomId, manifest: offer.manifest, all: true });
    this.o.changed?.();
  }
  sharing(manifest: string) { const s = this.shares.get(manifest); return s ? { uploads: s.uploads.size } : undefined; }
  /** Something here would stop if the page closed: a file shared from here, or a download under way. */
  busy() { return this.shares.size > 0 || [...this.downloads.values()].some(d => !d.done && !d.paused && !d.failed); }
  unshare(manifest: string) {
    const share = this.shares.get(manifest); if (!share) return;
    this.shares.delete(manifest);
    for (const [peer, upload] of share.uploads) { upload.cancelled = true; upload.wake?.(); this.control(peer, { kind: 'direct-refuse', roomId: this.o.roomId, manifest, reason: 'stopped' }); }
    this.o.changed?.();
  }
  /** A peer that can take direct files connected: tell it what is shared here. */
  opened(peer: string) {
    for (const manifest of this.shares.keys()) this.control(peer, { kind: 'direct-have', roomId: this.o.roomId, manifest, all: true });
    this.pump();
  }
  closed(peer: string) {
    for (const share of this.shares.values()) { const up = share.uploads.get(peer); if (up) { up.cancelled = true; up.wake?.(); share.uploads.delete(peer); } }
    for (const d of this.downloads.values()) for (const [piece, f] of d.inflight) if (f.peer === peer) d.inflight.delete(piece);
    this.pump();
  }

  // ---- Downloading ----
  download(offer: DirectOffer, digests: Uint8Array, sink: DirectSink, held?: Pieces) {
    if (this.stopped || this.downloads.has(offer.manifest)) return;
    this.downloads.set(offer.manifest, {
      offer, digests, sink, have: held ?? new Pieces(offer.pieces), pending: [], pendingBytes: 0, committedAt: this.now(), writing: new Map(), committing: new Set(),
      inflight: new Map(), holders: new Map(), refused: new Map(), distrusted: new Map(), paused: false, damaged: false, done: false, samples: [],
    });
    this.pump();
  }
  pause(manifest: string, paused: boolean) {
    const d = this.downloads.get(manifest); if (!d) return;
    d.paused = paused;
    if (paused) { for (const peer of new Set([...d.inflight.values()].map(f => f.peer))) this.control(peer, { kind: 'direct-cancel', roomId: this.o.roomId, manifest }); d.inflight.clear(); void this.checkpoint(d, true); }
    this.pump();
  }
  /** Stops a download and forgets it. Resolves once its sink has let go of the file, so the caller can remove it. */
  cancel(manifest: string): Promise<void> {
    const d = this.downloads.get(manifest); if (!d) return Promise.resolve();
    for (const peer of new Set([...d.inflight.values()].map(f => f.peer))) this.control(peer, { kind: 'direct-cancel', roomId: this.o.roomId, manifest });
    d.inflight.clear();
    this.downloads.delete(manifest);
    this.o.changed?.();
    return (d.sink.abort ? d.sink.abort() : d.sink.close()).catch(() => {});
  }
  /**
   * The room is closing: stops every upload and every download's requests, lets the pieces that already arrived be
   * written, commits them (so they are saved as held) and closes each file. Nothing is asked for or served after this.
   */
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const share of this.shares.values()) for (const upload of share.uploads.values()) { upload.cancelled = true; upload.wake?.(); }
    for (const d of this.downloads.values()) {
      for (const peer of new Set([...d.inflight.values()].map(f => f.peer))) this.control(peer, { kind: 'direct-cancel', roomId: this.o.roomId, manifest: d.offer.manifest });
      d.inflight.clear();
    }
    await Promise.all([...this.verifying]);
    await Promise.all([...this.downloads.values()].map(async d => {
      if (d.done || d.failed) return;
      await this.checkpoint(d, true);
      if (!d.done && !d.failed) await d.sink.close().catch(() => {});
    }));
  }
  downloading(manifest: string) { return this.downloads.has(manifest); }
  /** A download's file as written so far (whole once done), for Save. */
  file(manifest: string) { return this.downloads.get(manifest)?.sink.file(); }
  state(manifest: string): DirectState | undefined {
    const d = this.downloads.get(manifest); if (!d) return undefined;
    const received = Math.min(d.offer.size, (d.have.count + d.pending.length + d.writing.size + d.committing.size) * d.offer.pieceSize + [...d.inflight.values()].reduce((n, f) => n + f.received, 0));
    const now = this.now(), recent = d.samples.filter(s => now - s.at <= 5000);
    const speed = recent.length ? recent.reduce((n, s) => n + s.bytes, 0) / Math.max(1, (now - recent[0].at) / 1000) : 0;
    const sources = new Set([...d.inflight.values()].map(f => f.peer)).size;
    const base = { received: d.done ? d.offer.size : received, size: d.offer.size, speed, sources };
    if (d.failed) return { state: 'failed', ...base, reason: d.failed };
    if (d.done) return { state: 'done', ...base };
    if (d.paused) return { state: 'paused', ...base };
    // The last pieces may all be here and still being written or committed: that is fetching, not waiting.
    if (sources || d.writing.size || d.committing.size) return { state: 'fetching', ...base };
    const reachable = this.candidates(d);
    if (!reachable.length && [...d.refused.values()].some(r => r.reason === 'not-direct' && r.until > now)) return { state: 'no-direct', ...base };
    return { state: 'waiting', ...base };
  }
  /** Timeouts, retries and checkpoints; call about once a second. */
  tick() {
    const now = this.now();
    for (const d of this.downloads.values()) {
      for (const [piece, f] of d.inflight) if (now - f.since > STALL_MS) { d.inflight.delete(piece); d.refused.set(f.peer, { reason: 'stalled', until: now + RETRY_MS }); }
      for (const [peer, r] of d.refused) if (r.until <= now) d.refused.delete(peer);
      if (d.pending.length && now - d.committedAt >= CHECKPOINT_MS) void this.checkpoint(d, true);
    }
    this.pump();
  }

  handle(peer: string, packet: unknown): boolean {
    if (!isDirectPacket(packet)) return false;
    const p = packet;
    if (p.roomId !== this.o.roomId || !isSha256(p.manifest)) return true;
    if (p.kind === 'direct-want') void this.serve(peer, p.manifest, p.pieces);
    else if (p.kind === 'direct-cancel') { const up = this.shares.get(p.manifest)?.uploads.get(peer); if (up) { up.cancelled = true; up.wake?.(); } }
    else if (p.kind === 'direct-have') {
      const d = this.downloads.get(p.manifest);
      if (d) {
        const set = p.all ? 'all' : Pieces.fromRanges(d.offer.pieces, p.ranges);
        if (set) d.holders.set(peer, set);
        d.refused.delete(peer);
        this.pump();
      }
    } else if (p.kind === 'direct-refuse') {
      const d = this.downloads.get(p.manifest);
      if (d) {
        for (const [piece, f] of d.inflight) if (f.peer === peer) d.inflight.delete(piece);
        d.refused.set(peer, { reason: p.reason, until: this.now() + (p.reason === 'busy' ? 5000 : RETRY_MS) });
        this.pump();
      }
    } else if (p.kind === 'direct-done') {
      // Pieces finish on their last frame; nothing to do but keep the holder fresh.
    }
    return true;
  }

  /** A binary frame from `peer`. */
  frame(peer: string, data: ArrayBuffer | Uint8Array) {
    const f = decodeFrame(data); if (!f) return;
    const d = this.downloads.get(f.manifest); if (!d || d.done || d.failed) return;
    const slot = d.inflight.get(f.piece);
    if (!slot || slot.peer !== peer || f.offset !== slot.received || slot.received + f.data.length > slot.buffer.length) return;
    slot.buffer.set(f.data, slot.received);
    slot.received += f.data.length; slot.since = this.now();
    d.samples.push({ at: slot.since, bytes: f.data.length });
    if (d.samples.length > 4000) d.samples.splice(0, d.samples.length - 2000);
    if (slot.received === slot.buffer.length) {
      d.inflight.delete(f.piece); d.writing.set(f.piece, slot.buffer.length);
      const work: Promise<void> = this.verify(d, f.piece, slot.buffer, peer).catch(() => { d.writing.delete(f.piece); }).finally(() => { this.verifying.delete(work); });
      this.verifying.add(work);
    }
  }

  private candidates(d: Download) {
    const now = this.now(), author = this.o.author(d.offer.manifest);
    return this.o.peers().filter(peer => {
      if (d.refused.has(peer) || (d.distrusted.get(peer) ?? 0) > now) return false;
      return d.holders.has(peer) || peer === author;
    });
  }
  private pump() {
    if (this.stopped) return;
    for (const d of this.downloads.values()) {
      if (d.paused || d.done || d.failed) continue;
      const busy = new Map<string, number>();
      let bytes = 0;
      for (const f of d.inflight.values()) { busy.set(f.peer, (busy.get(f.peer) ?? 0) + 1); bytes += f.buffer.length; }
      // Pieces being checked and written are still in memory, so they count toward the limit too.
      for (const size of d.writing.values()) bytes += size;
      const holders = this.candidates(d).slice(0, HOLDERS);
      for (const peer of holders) {
        const held = d.holders.get(peer) ?? 'all';
        const want: number[] = [];
        for (let i = 0; i < d.offer.pieces && (busy.get(peer) ?? 0) + want.length < PIECES_PER_HOLDER; i++) {
          if (d.have.has(i) || d.pending.includes(i) || d.inflight.has(i) || d.writing.has(i) || d.committing.has(i) || (held !== 'all' && !held.has(i))) continue;
          const len = pieceLength(d.offer, i);
          if (bytes + len > INFLIGHT_BYTES && (d.inflight.size || d.writing.size)) break;
          want.push(i); bytes += len;
          d.inflight.set(i, { peer, buffer: new Uint8Array(len), received: 0, since: this.now() });
        }
        if (!want.length) continue;
        const ranges: [number, number][] = [];
        for (const i of want) { const last = ranges.at(-1); if (last && last[1] === i - 1) last[1] = i; else ranges.push([i, i]); }
        if (!this.control(peer, { kind: 'direct-want', roomId: this.o.roomId, manifest: d.offer.manifest, pieces: ranges })) for (const i of want) d.inflight.delete(i);
      }
    }
    this.o.changed?.();
  }
  private async verify(d: Download, piece: number, bytes: Uint8Array, peer: string) {
    const expected = d.digests.subarray(piece * 32, piece * 32 + 32), actual = await digest(bytes);
    // Cancelled, finished or failed meanwhile: nothing more is written.
    if (this.downloads.get(d.offer.manifest) !== d || d.done || d.failed) { d.writing.delete(piece); return; }
    if (actual.some((b, i) => b !== expected[i])) { d.writing.delete(piece); d.distrusted.set(peer, this.now() + BAD_MS); d.damaged = true; this.pump(); return; }
    try { await d.sink.write(piece * d.offer.pieceSize, bytes); }
    catch (e) { d.writing.delete(piece); if (!d.done) d.failed = e instanceof Error ? e.message : 'The file could not be written.'; this.o.changed?.(); return; }
    d.writing.delete(piece);
    if (this.downloads.get(d.offer.manifest) !== d) return;
    d.pending.push(piece); d.pendingBytes += bytes.length;
    await this.checkpoint(d, false);
    this.pump();
  }
  /** Commits written pieces every 64 MiB or 30 s (and at the end); only then do they count as held. */
  private async checkpoint(d: Download, force: boolean) {
    if (d.done || d.failed || !d.pending.length) return;
    if (!force && d.pendingBytes < CHECKPOINT_BYTES && d.have.count + d.committing.size + d.pending.length < d.offer.pieces) return;
    const committing = d.pending.splice(0); d.pendingBytes = 0;
    for (const piece of committing) d.committing.add(piece);
    try { await d.sink.commit(); }
    catch (e) { d.failed = e instanceof Error ? e.message : 'The file could not be saved.'; this.o.changed?.(); return; }
    finally { for (const piece of committing) d.committing.delete(piece); }
    // Cancelled while the commit ran: the file is being let go, so nothing is held, saved or finished.
    if (this.downloads.get(d.offer.manifest) !== d) return;
    for (const piece of committing) d.have.add(piece);
    d.committedAt = this.now();
    this.o.persist?.(d);
    if (d.have.complete && !d.done) {
      try { await d.sink.close(); } catch (e) { d.failed = e instanceof Error ? e.message : 'The file could not be finished.'; this.o.changed?.(); return; }
      if (this.downloads.get(d.offer.manifest) !== d) return;
      d.done = true;
      if (!this.stopped) {
        for (const peer of this.o.peers()) this.control(peer, { kind: 'direct-have', roomId: this.o.roomId, manifest: d.offer.manifest, all: true });
        this.o.finished?.(d);
      }
    }
    this.o.changed?.();
  }

  private async serve(peer: string, manifest: string, pieces: unknown) {
    dbg('serve', peer.slice(0, 6), JSON.stringify(pieces), 'shared', this.shares.has(manifest), 'offered', !!this.o.offered(manifest, peer), 'binary', this.o.binary(peer)?.readyState);
    const share = this.shares.get(manifest), refuse = (reason: Extract<DirectPacket, { kind: 'direct-refuse' }>['reason']) => this.control(peer, { kind: 'direct-refuse', roomId: this.o.roomId, manifest, reason });
    if (!share || !this.o.offered(manifest, peer)) { refuse('missing'); return; }
    const wanted = Pieces.fromRanges(share.offer.pieces, pieces);
    if (!wanted || !wanted.count || (pieces as unknown[]).length > 8 || wanted.count > 16) { refuse('missing'); return; }
    if (this.stopped) { refuse('stopped'); return; }
    if (share.uploads.size >= RECEIVERS && !share.uploads.has(peer)) { refuse('busy'); return; }
    // The path is checked on every request, not only the first: one that stopped being direct ends the upload.
    if (!await this.o.allowed(peer)) {
      dbg('not-direct', peer.slice(0, 6));
      const running = share.uploads.get(peer); if (running) { running.cancelled = true; running.wake?.(); }
      refuse('not-direct'); return;
    }
    // Stopped sharing while the path was checked: `unshare` already said so.
    if (this.shares.get(manifest) !== share || this.stopped) return;
    const existing = share.uploads.get(peer);
    if (existing && !existing.cancelled) { for (const [from, to] of wanted.ranges()) for (let i = from; i <= to; i++) if (!existing.queue.includes(i)) existing.queue.push(i); return; }
    if (share.uploads.size >= RECEIVERS && !existing) { refuse('busy'); return; }
    const upload: { cancelled: boolean; wake?: () => void; queue: number[] } = { cancelled: false, queue: [] };
    for (const [from, to] of wanted.ranges()) for (let i = from; i <= to; i++) upload.queue.push(i);
    share.uploads.set(peer, upload); this.o.changed?.();
    const id32 = fromHex(manifest);
    // The path may move to TURN at any time, so it is read again before each piece and every few seconds within one.
    let checked = this.now();
    const direct = async () => {
      checked = this.now();
      if (await this.o.allowed(peer)) return true;
      if (!upload.cancelled) { dbg('not-direct', peer.slice(0, 6)); upload.cancelled = true; refuse('not-direct'); }
      return false;
    };
    try {
      for (let sent = 0; !upload.cancelled && upload.queue.length; sent++) {
        if (sent && !await direct()) break;
        if (upload.cancelled || !upload.queue.length) break;
        const piece = upload.queue.shift()!;
        const start = piece * share.offer.pieceSize, bytes = new Uint8Array(await share.source.slice(start, start + pieceLength(share.offer, piece)).arrayBuffer());
        let channel = this.o.binary(peer);
        const step = frameData(channel?.maxMessageSize);
        for (let at = 0; at < bytes.length && !upload.cancelled; at += step) {
          if (this.now() - checked >= PATH_CHECK_MS && !await direct()) break;
          while (!upload.cancelled) {
            channel = this.o.binary(peer);
            if (channel?.readyState !== 'open') { upload.cancelled = true; break; }
            if (channel.bufferedAmount <= HIGH_WATER) break;
            await drain(channel, upload);
          }
          if (upload.cancelled) break;
          try { channel!.send(encodeFrame(id32, piece, at, bytes.subarray(at, at + step))); } catch { upload.cancelled = true; }
        }
        if (!upload.cancelled) this.control(peer, { kind: 'direct-done', roomId: this.o.roomId, manifest, piece });
      }
    } finally { if (share.uploads.get(peer) === upload) share.uploads.delete(peer); this.o.changed?.(); }
  }
}

const dbg = (...args: unknown[]) => { try { if (globalThis.localStorage?.getItem('meshrooms:debug-direct')) console.info('[direct]', ...args); } catch { /* No storage. */ } };
function drain(channel: BinaryChannel, upload: { wake?: () => void }) {
  return new Promise<void>(resolve => {
    let finished = false;
    const finish = () => {
      if (finished) return; finished = true; clearTimeout(timer);
      if (upload.wake === finish) upload.wake = undefined;
      channel.removeEventListener?.('bufferedamountlow', finish); channel.removeEventListener?.('close', finish);
      resolve();
    };
    upload.wake = finish;
    const timer = setTimeout(finish, channel.addEventListener ? 250 : 5);
    if (channel.addEventListener) {
      try { if (!channel.bufferedAmountLowThreshold) channel.bufferedAmountLowThreshold = LOW_WATER; } catch { /* Read-only in mocks. */ }
      channel.addEventListener('bufferedamountlow', finish, { once: true }); channel.addEventListener('close', finish, { once: true });
    }
  });
}

/** Splits held pieces into `direct-have` parts that stay under the channel's 20,000-character limit. */
export function haveParts(roomId: string, manifest: string, have: Pieces): DirectPacket[] {
  if (have.complete) return [{ kind: 'direct-have', roomId, manifest, all: true }];
  const ranges = have.ranges(), parts = Math.max(1, Math.ceil(ranges.length / MAX_RANGES));
  return Array.from({ length: parts }, (_, part) => ({ kind: 'direct-have' as const, roomId, manifest, ranges: ranges.slice(part * MAX_RANGES, (part + 1) * MAX_RANGES), part, parts }));
}
