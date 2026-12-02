import { describe, expect, test } from 'bun:test';
import {
  DirectTransfers, LARGE_PIECE_SIZE, MAX_OFFER_SIZE, MiB, PIECE_SIZE, Pieces, decodeFrame, encodeFrame, formatSize, frameData, fromHex, haveParts, offerText,
  pieceSizeFor, prepareOffer, validManifest, validOffers, type BinaryChannel, type DirectPacket, type DirectSink,
} from './direct';

const ROOM = 'room-1';
function bytesOf(size: number, seed = 7) { const out = new Uint8Array(size); let x = seed; for (let i = 0; i < size; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 24; } return out; }
const blob = (bytes: Uint8Array) => new Blob([bytes as BlobPart]);
const tick = () => new Promise(r => setTimeout(r, 0));
async function settle(rounds = 200) { for (let i = 0; i < rounds; i++) await tick(); }

class MemorySink implements DirectSink {
  data: Uint8Array; written = new Uint8Array(0); commits = 0; closed = false;
  /** Offsets written, in order, and whether the file was let go of (Cancel). */
  writes: number[] = []; aborted = false;
  constructor(size: number) { this.data = new Uint8Array(size); }
  async write(offset: number, bytes: Uint8Array) { this.writes.push(offset); this.data.set(bytes, offset); }
  async commit() { this.commits++; }
  async close() { this.closed = true; }
  async abort() { this.aborted = true; }
  async file() { return blob(this.data); }
}
/** A sink whose writes each take a turn of the event loop, so a test can act while a transfer is under way. */
class SlowSink extends MemorySink {
  private queue: Promise<unknown> = Promise.resolve();
  override write(offset: number, bytes: Uint8Array) { const next = this.queue.then(tick).then(() => super.write(offset, bytes)); this.queue = next; return next; }
}
/** A sink whose commits wait until `release` is called, like a disk that is slow to save. */
class HeldSink extends MemorySink {
  private waiting: (() => void)[] = []; private open = false;
  override async commit() { if (!this.open) await new Promise<void>(resolve => this.waiting.push(resolve)); this.commits++; }
  release() { this.open = true; for (const resolve of this.waiting.splice(0)) resolve(); }
}

/** Two or more devices whose engines talk through in-memory channels. `corrupt` flips a byte in every frame a device sends. */
function mesh(names: string[], options: { allowed?: boolean | ((me: string, peer: string) => boolean); corrupt?: string[] } = {}) {
  const engines = new Map<string, DirectTransfers>();
  const offers = new Map<string, any>(), authors = new Map<string, string>();
  const persisted: string[] = [], finished: string[] = [];
  /** Every piece each device asked for, in order, and the reasons each device refused with. */
  const wanted = new Map<string, number[]>(names.map(n => [n, []])), refusals = new Map<string, string[]>(names.map(n => [n, []]));
  for (const me of names) {
    const binary = (peer: string): BinaryChannel & { maxMessageSize?: number } => ({
      readyState: 'open', bufferedAmount: 0, maxMessageSize: 65536,
      send: data => { const copy = data.slice(); if (options.corrupt?.includes(me)) copy[copy.length - 1] ^= 0xff; queueMicrotask(() => engines.get(peer)!.frame(me, copy)); },
    });
    engines.set(me, new DirectTransfers({
      roomId: ROOM, binary, peers: () => names.filter(n => n !== me),
      control: (peer, packet: DirectPacket) => {
        const copy = JSON.parse(JSON.stringify(packet));
        if (packet.kind === 'direct-want') for (const [from, to] of packet.pieces) for (let i = from; i <= to; i++) wanted.get(me)!.push(i);
        if (packet.kind === 'direct-refuse') refusals.get(me)!.push(packet.reason);
        queueMicrotask(() => engines.get(peer)!.handle(me, copy)); return true;
      },
      allowed: async peer => typeof options.allowed === 'function' ? options.allowed(me, peer) : options.allowed ?? true,
      offered: manifest => offers.get(manifest), author: manifest => authors.get(manifest),
      persist: () => persisted.push(me), finished: () => finished.push(me),
    }));
  }
  return { engines, offers, authors, persisted, finished, wanted, refusals };
}

describe('offers', () => {
  test('pieces are 4 MiB up to 64 GB and 16 MiB above; offers are checked field by field', async () => {
    expect(pieceSizeFor(10 * MiB)).toBe(PIECE_SIZE);
    expect(pieceSizeFor(65 * 1024 * MiB)).toBe(LARGE_PIECE_SIZE);
    const { offer, manifest } = await prepareOffer(blob(bytesOf(9 * MiB)), 'review cut.mov');
    expect(offer).toMatchObject({ name: 'review cut.mov', size: 9 * MiB, pieceSize: PIECE_SIZE, pieces: 3 });
    expect(manifest.length).toBe(3 * 32);
    expect(await validManifest(offer, manifest)).toBe(true);
    expect(await validManifest(offer, manifest.slice(0, 64))).toBe(false);
    expect(validOffers([offer])).toBe(true);
    expect(validOffers([{ ...offer, pieces: 4 }])).toBe(false);
    expect(validOffers([{ ...offer, pieceSize: LARGE_PIECE_SIZE }])).toBe(false);
    expect(validOffers([{ ...offer, extra: 1 }])).toBe(false);
    expect(validOffers([{ ...offer, name: '../x' }])).toBe(false);
    expect(validOffers([])).toBe(false);
    expect(offerText([offer])).toBe('Offered review cut.mov (9.4 MB) to download directly');
    expect(formatSize(2_469_606_195)).toBe('2.5 GB');
  });

  test('an offer names at most 4 TiB, on the receiving side and where it is prepared', async () => {
    const sized = (size: number) => ({ id: crypto.randomUUID(), name: 'footage.mov', type: 'video/quicktime', size, pieceSize: pieceSizeFor(size), pieces: Math.ceil(size / pieceSizeFor(size)), manifest: 'a'.repeat(64) });
    expect(MAX_OFFER_SIZE).toBe(2 ** 42);
    expect(validOffers([sized(MAX_OFFER_SIZE)])).toBe(true);
    expect(validOffers([sized(MAX_OFFER_SIZE + 1)])).toBe(false);
    expect(validOffers([sized(2 ** 50)])).toBe(false);
    // Refused by its size alone, before a byte is read.
    const huge = { size: MAX_OFFER_SIZE + 1, type: '', slice: () => { throw new Error('read'); } } as unknown as Blob;
    await expect(prepareOffer(huge, 'footage.mov')).rejects.toMatchObject({ code: 'direct-file-too-large' });
  });
});

describe('pieces and frames', () => {
  test('held pieces as ranges, split into parts under the channel limit', () => {
    const have = new Pieces(10);
    for (const i of [0, 1, 2, 5, 7, 8]) have.add(i);
    expect(have.ranges()).toEqual([[0, 2], [5, 5], [7, 8]]);
    expect(Pieces.fromRanges(10, have.ranges())!.ranges()).toEqual(have.ranges());
    expect(Pieces.fromRanges(10, [[3, 12]])).toBeUndefined();
    const scattered = new Pieces(5000);
    for (let i = 0; i < 5000; i += 2) scattered.add(i);
    const parts = haveParts(ROOM, 'a'.repeat(64), scattered);
    expect(parts.length).toBe(3);
    expect(parts.every(p => JSON.stringify(p).length < 20_000)).toBe(true);
    const all = new Pieces(3); [0, 1, 2].forEach(i => all.add(i));
    expect(haveParts(ROOM, 'a'.repeat(64), all)).toEqual([{ kind: 'direct-have', roomId: ROOM, manifest: 'a'.repeat(64), all: true }]);
  });

  test('frames carry the manifest, piece and offset; data fits the connection limit', () => {
    const manifest = 'ab'.repeat(32);
    const frame = decodeFrame(encodeFrame(fromHex(manifest), 7, 16344, new Uint8Array([1, 2, 3])))!;
    expect(frame).toMatchObject({ manifest, piece: 7, offset: 16344 });
    expect([...frame.data]).toEqual([1, 2, 3]);
    expect(frameData(undefined)).toBe(16 * 1024 - 40);
    expect(frameData(262144)).toBe(65536 - 40);
    expect(frameData(1024)).toBe(16 * 1024 - 40);
  });
});

describe('transfers', () => {
  test('a file goes from the sharer to a receiver, verified piece by piece, and the receiver can share it on', async () => {
    const { engines, offers, authors, finished, persisted } = mesh(['alice', 'bob']);
    const original = bytesOf(9 * MiB + 123);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    const sink = new MemorySink(offer.size);
    engines.get('bob')!.download(offer, manifest, sink);
    await settle();
    expect(engines.get('bob')!.state(offer.manifest)?.state).toBe('done');
    expect(sink.closed).toBe(true);
    expect(Buffer.compare(Buffer.from(sink.data), Buffer.from(original))).toBe(0);
    expect(finished).toEqual(['bob']);
    expect(persisted.length).toBeGreaterThan(0);
  });

  test('no direct path: the sharer refuses and the receiver says so', async () => {
    const { engines, offers, authors } = mesh(['alice', 'bob'], { allowed: false });
    const original = bytesOf(5 * MiB);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    engines.get('bob')!.download(offer, manifest, new MemorySink(offer.size));
    await settle();
    expect(engines.get('bob')!.state(offer.manifest)?.state).toBe('no-direct');
  });

  test('a holder sending bad bytes is distrusted; the pieces come from another holder', async () => {
    const { engines, offers, authors } = mesh(['alice', 'carol', 'bob'], { corrupt: ['alice'] });
    const original = bytesOf(6 * MiB);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    engines.get('carol')!.share(offer, manifest, blob(original));
    const sink = new MemorySink(offer.size);
    engines.get('bob')!.download(offer, manifest, sink);
    await settle(400);
    expect(engines.get('bob')!.state(offer.manifest)?.state).toBe('done');
    expect(Buffer.compare(Buffer.from(sink.data), Buffer.from(original))).toBe(0);
  });

  test('pause stops asking; resume picks up from the pieces already held', async () => {
    const { engines, offers, authors } = mesh(['alice', 'bob']);
    const original = bytesOf(13 * MiB);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    const sink = new MemorySink(offer.size);
    const held = new Pieces(offer.pieces); held.add(0); held.add(1);
    sink.data.set(original.subarray(0, 2 * PIECE_SIZE));
    const bob = engines.get('bob')!;
    bob.download(offer, manifest, sink, held);
    bob.pause(offer.manifest, true);
    await settle();
    expect(bob.state(offer.manifest)?.state).toBe('paused');
    bob.pause(offer.manifest, false);
    await settle();
    expect(bob.state(offer.manifest)?.state).toBe('done');
    expect(Buffer.compare(Buffer.from(sink.data), Buffer.from(original))).toBe(0);
  });

  test('a piece being checked, written or committed is never asked for again', async () => {
    const { engines, offers, authors, wanted } = mesh(['alice', 'bob']);
    const original = bytesOf(21 * MiB + 5);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    const sink = new HeldSink(offer.size), bob = engines.get('bob')!;
    bob.download(offer, manifest, sink);
    await settle(400);
    // Every piece arrived and is written; the commit that would make them held hasn't finished.
    expect(sink.commits).toBe(0);
    expect([...sink.writes].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5].map(i => i * PIECE_SIZE));
    expect([...wanted.get('bob')!].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(bob.state(offer.manifest)).toMatchObject({ state: 'fetching', received: offer.size });
    bob.tick();
    await settle();
    expect(wanted.get('bob')!.length).toBe(6);
    sink.release();
    await settle();
    expect(bob.state(offer.manifest)?.state).toBe('done');
    expect(sink.writes.length).toBe(6);
    expect(Buffer.compare(Buffer.from(sink.data), Buffer.from(original))).toBe(0);
    // A frame that arrives late, after the file is finished, changes nothing.
    bob.frame('alice', encodeFrame(fromHex(offer.manifest), 0, 0, original.subarray(0, 1024)));
    await settle(20);
    expect(bob.state(offer.manifest)?.state).toBe('done');
    expect(sink.writes.length).toBe(6);
  });

  test('a path that stops being direct mid-transfer ends the upload with not-direct', async () => {
    // Direct when the upload starts, and never again: the path moved to TURN while the first piece was sent.
    let checks = 0;
    const { engines, offers, authors, refusals } = mesh(['alice', 'bob'], { allowed: me => me !== 'alice' || ++checks <= 1 });
    const original = bytesOf(40 * MiB);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    const sink = new MemorySink(offer.size), bob = engines.get('bob')!;
    bob.download(offer, manifest, sink);
    await settle(600);
    expect(checks).toBeGreaterThan(1);
    expect(refusals.get('alice')).toContain('not-direct');
    expect(bob.state(offer.manifest)?.state).toBe('no-direct');
    // The four pieces first asked for were queued together; only the one sent while the path was direct arrived.
    expect(sink.writes).toEqual([0]);
    expect(engines.get('alice')!.sharing(offer.manifest)).toEqual({ uploads: 0 });
  });

  test('cancel lets go of the file being written, and nothing is written or finished after', async () => {
    const { engines, offers, authors, finished, persisted } = mesh(['alice', 'bob']);
    const original = bytesOf(21 * MiB);
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    const sink = new HeldSink(offer.size), bob = engines.get('bob')!;
    bob.download(offer, manifest, sink);
    await settle(400);
    expect(sink.writes.length).toBe(6);
    const cancelled = bob.cancel(offer.manifest);
    expect(bob.downloading(offer.manifest)).toBe(false);
    await cancelled;
    expect(sink.aborted).toBe(true);
    // The commit that was under way ends after the cancel: its pieces are not saved as held, and nothing is shared on.
    sink.release();
    await settle();
    expect(sink.closed).toBe(false);
    expect(persisted).toEqual([]);
    expect(finished).toEqual([]);
    expect(bob.busy()).toBe(false);
  });

  test('stopping the engine commits the pieces already written and closes the file', async () => {
    const { engines, offers, authors, persisted, finished, wanted } = mesh(['alice', 'bob']);
    // More than fits in flight at once, so the stop always lands mid-transfer.
    const original = new Uint8Array(120 * MiB);
    for (let at = 0; at < original.length; at += 65536) crypto.getRandomValues(original.subarray(at, at + 65536));
    const { offer, manifest } = await prepareOffer(blob(original), 'cut.mov');
    offers.set(offer.manifest, offer); authors.set(offer.manifest, 'alice');
    engines.get('alice')!.share(offer, manifest, blob(original));
    const sink = new SlowSink(offer.size), bob = engines.get('bob')!;
    bob.download(offer, manifest, sink);
    for (let i = 0; i < 2000 && sink.writes.length < 2; i++) await tick();
    expect(sink.writes.length).toBeGreaterThanOrEqual(2);
    expect(sink.commits).toBe(0);
    await bob.stop();
    const written = sink.writes.length, asked = wanted.get('bob')!.length;
    expect(written).toBeLessThan(offer.pieces);
    expect(sink.commits).toBe(1);
    expect(sink.closed).toBe(true);
    expect(persisted).toEqual(['bob']);
    for (const offset of sink.writes) expect(Buffer.compare(Buffer.from(sink.data.subarray(offset, offset + PIECE_SIZE)), Buffer.from(original.subarray(offset, offset + PIECE_SIZE)))).toBe(0);
    // Nothing is asked for, written or shared after the stop.
    await settle();
    bob.tick();
    await settle();
    expect(sink.writes.length).toBe(written);
    expect(wanted.get('bob')!.length).toBe(asked);
    expect(finished).toEqual([]);
  });
});
