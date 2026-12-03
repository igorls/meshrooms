import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers, PENDING_REACTION_TTL_MS, RELAY_RESEND_BACKOFF_MS, WEBRTC_OFFER_BACKOFF_MS } from './peers';
import { MAX_STORED_MESSAGES } from './history';
import {
  canonicalJson, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  encryptRelayEnvelope,
} from './relay-crypto';
import {
  CONNECT_TIMEOUT_MS, FILE_CHANNEL_LABEL, IncomingGate, MAX_PENDING_INCOMING, PACE_HIGH_WATER, PRIMARY_CHANNEL_LABEL, Resync, SYNC_REQUEST, UNHEALTHY_GRACE_MS,
} from './pacer';
import { MAX_LIVE_TASKS_PER_MEMBER, syncChunks, taskBody } from './board';
import { FenceError, claimFence, identity } from './storage';
import { QUOTA_BURST, QuotaDrops } from './quota';
import { MAX_PENDING_PER_MEMBER, MAX_REACTION_KEYS_PER_MEMBER, REACTION_EMOJI, reactionSyncChunks, type ReactionPacket } from './reactions';
import { PIECE_SIZE, prepareOffer } from './direct';

/**
 * BrowserPeers over an in-memory IndexedDB and fake data channels, so the receive paths (window, receipts, quotas,
 * resync) run as in a browser. Packets are signed with real P-256 keys and verified as usual.
 */
installFakeIndexedDB();
const records = fakeStorage.records;
const keyPair = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
    new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  return { id, publicKey, sign };
};
const local = await identity(), remote = await keyPair();

const roomId = crypto.randomUUID(), me = crypto.randomUUID(), them = crypto.randomUUID();
const status = {
  roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
  members: [{ id: me, name: 'Me' }, { id: them, name: 'Them' }],
  devices: [{ id: local.id, publicKey: local.publicKey, label: 'b', memberId: me, admittedAt: 1 }, { id: remote.id, publicKey: remote.publicKey, label: 'b', memberId: them, admittedAt: 1 }],
};

type Fake = { readyState: string; bufferedAmount: number; sent: string[]; send(text: string): void; onmessage?: (event: { data: string }) => void;
  onopen?: () => void; onclose?: () => void; bufferedAmountLowThreshold: number; addEventListener(type: string, fn: () => void): void };
function fakeChannel(): Fake {
  return { readyState: 'open', bufferedAmount: 0, sent: [], send(text) { this.sent.push(text); }, bufferedAmountLowThreshold: 0, addEventListener() {} };
}
/** An engine that has claimed the room, as the app's engines do before writing; a later room() takes it over. */
async function room() {
  const errors: string[] = [];
  const engine = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, message => errors.push(message)) as any;
  engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
  await engine.load();
  engine.status = status;
  const channel = fakeChannel(), peer = { pc: { close() {} }, session: 's', started: Date.now(), sent: new Map(), resync: new Resync() };
  engine.peers.set(remote.id, peer); engine.connectChannel(peer, remote.id, channel);
  const settle = async () => { while (engine.incoming.size) await Bun.sleep(1); await engine.serial; };
  const deliver = (packet: unknown) => channel.onmessage!({ data: JSON.stringify(packet) });
  return { engine, channel, settle, deliver, errors };
}
const messageFrom = async (text: string, at = Date.now()) => {
  const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text, at };
  return { body, signature: await remote.sign(body) };
};
const receipts = (channel: Fake) => channel.sent.map(t => JSON.parse(t)).filter(p => p.body?.kind === 'receipt').map(p => p.body.id);

beforeEach(() => { records.clear(); fakeStorage.writes = 0; fakeStorage.failWith = undefined; });

describe('browser history window', () => {
  test('a full history evicts its oldest message, stores the new one and always confirms it', async () => {
    const stored = Array.from({ length: MAX_STORED_MESSAGES }, (_, i) => ({
      packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: `old ${i}`, at: i + 1 }, signature: 'x' }, targets: [], receipts: [] }));
    records.set(`messages:${local.id}:${roomId}`, stored);
    const { engine, channel, settle, deliver } = await room();
    const packet = await messageFrom('new');
    deliver(packet); await settle();
    const kept = records.get(`messages:${local.id}:${roomId}`) as typeof stored;
    expect(kept).toHaveLength(MAX_STORED_MESSAGES);
    expect(kept[0].packet.body.text).toBe('old 1');
    expect(kept.at(-1)!.packet.body.id).toBe(packet.body.id);
    expect(receipts(channel)).toEqual([packet.body.id]);
    // The same message again (its sender missed the receipt) is confirmed again without storing a copy.
    deliver(packet); await settle();
    expect(receipts(channel)).toEqual([packet.body.id, packet.body.id]);
    expect(engine.messages).toHaveLength(MAX_STORED_MESSAGES);
  });

  test('a message that could not be saved is not confirmed, and the failure is left to the storage banner', async () => {
    const { channel, settle, deliver, errors } = await room();
    fakeStorage.failWith = 'QuotaExceededError';
    deliver(await messageFrom('lost for now')); await settle();
    expect(receipts(channel)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a device that stays in the room but never returns cannot block sending or pin the history', async () => {
    // The remote device is listed in the room but never confirms anything.
    const { engine } = await room();
    for (let i = 0; i < 1001; i++) await engine.send(`mine ${i}`);
    expect(engine.messages).toHaveLength(1001);
    // A history full of such messages still makes room: the oldest unconfirmed lose protection first.
    const own = (i: number) => ({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: local.id, memberId: me, text: `old ${i}`, at: i + 1 }, signature: 'x' },
      targets: [remote.id], receipts: [] as string[] });
    records.set(`messages:${local.id}:${roomId}`, Array.from({ length: MAX_STORED_MESSAGES }, (_, i) => own(i)));
    const full = await room();
    await full.engine.send('still works');
    expect(full.engine.messages).toHaveLength(MAX_STORED_MESSAGES);
    expect(full.engine.messages[0].packet.body.text).toBe('old 1');
    expect(full.engine.messages.at(-1).packet.body.text).toBe('still works');
    const incoming = await messageFrom('and receives');
    full.deliver(incoming); await full.settle();
    expect(receipts(full.channel)).toEqual([incoming.body.id]);
    // 1,001 signed sends plus a full history window: about 4 s on a desktop, past the default 5 s on a busy CI runner.
  }, 20_000);

  test('receipts are written together rather than rewriting the history for each one', async () => {
    const { engine, deliver, settle } = await room();
    for (let i = 0; i < 3; i++) await engine.send(`hello ${i}`);
    const before = fakeStorage.writes;
    for (const m of engine.messages) {
      const body = { kind: 'receipt', roomId, id: m.packet.body.id, deviceId: remote.id };
      deliver({ body, signature: await remote.sign(body) });
    }
    await settle();
    expect(engine.messages.every((m: any) => m.receipts.includes(remote.id))).toBe(true);
    expect(fakeStorage.writes).toBe(before);
    await Bun.sleep(1100); await engine.serial;
    expect(fakeStorage.writes).toBe(before + 1);
    expect((records.get(`messages:${local.id}:${roomId}`) as any[]).every(m => m.receipts.includes(remote.id))).toBe(true);
  });
});

const taskFrom = async (title: string, revision?: number) => {
  const body = { ...taskBody({ roomId, deviceId: remote.id, memberId: them, change: { title } }), ...(revision ? { revision } : {}) };
  return { body, signature: await remote.sign(body) };
};

describe('browser receive quotas', () => {
  test('a member’s live messages past the burst are dropped without a receipt, and accepted again as the quota refills', async () => {
    const { engine, channel, settle, deliver } = await room();
    const debug = console.debug; const lines: string[] = []; console.debug = (line: string) => { lines.push(line); };
    try {
      const packets = await Promise.all(Array.from({ length: 25 }, (_, i) => messageFrom(`flood ${i}`)));
      for (const packet of packets) deliver(packet);
      await settle();
      expect(engine.messages).toHaveLength(20);
      expect(receipts(channel)).toEqual(packets.slice(0, 20).map(p => p.body.id));
      expect(lines).toHaveLength(1); // One debug line, not one per packet.
      // Its other kinds have their own allowance.
      deliver(await taskFrom('Still fine')); await settle();
      expect(engine.ops).toHaveLength(1);
      // A dropped message sent again once the quota refills is stored and confirmed.
      await Bun.sleep(1100);
      deliver(packets[20]); await settle();
      expect(receipts(channel).at(-1)).toBe(packets[20].body.id);
    } finally { console.debug = debug; }
  });

  test('a burst of task updates over the quota converges without a reconnect: the receiver asks for the board again', async () => {
    const { engine, channel, settle, deliver } = await room();
    const created = await taskFrom('Agent task');
    const ops = [created];
    for (let revision = 2; revision <= 30; revision++) {
      const body = { ...created.body, id: crypto.randomUUID(), revision, notes: `step ${revision}`, status: revision === 30 ? 'done' as const : 'doing' as const };
      ops.push({ body, signature: await remote.sign(body) });
    }
    for (const op of ops) deliver(op);
    await settle();
    expect(engine.ops).toHaveLength(QUOTA_BURST); // The rest went over the quota, final state included.
    const requests = () => channel.sent.map(t => JSON.parse(t)).filter(p => p.kind === SYNC_REQUEST);
    expect(requests()).toHaveLength(0); // Not while the burst may still be going on.
    engine.quotaDrops = Object.assign(new QuotaDrops(() => Date.now(), 0), { dropped: engine.quotaDrops.dropped });
    engine.tick();
    expect(requests()).toEqual([{ kind: SYNC_REQUEST, roomId }]);
    engine.tick();
    expect(requests()).toHaveLength(1); // Asked once per burst.
    // The peer answers with its board in sync envelopes, which the quota does not charge.
    for (const chunk of syncChunks(roomId, ops)) deliver(chunk);
    await settle();
    expect(engine.ops).toHaveLength(30);
    expect(engine.ops.map((op: any) => op.body.revision).sort((a: number, b: number) => a - b).at(-1)).toBe(30);
  });

  test('a live task operation far past the held revision is refused, so a task cannot be frozen', async () => {
    const { engine, settle, deliver } = await room();
    const created = await taskFrom('Fix header');
    deliver(created); await settle();
    const frozen = { ...created.body, id: crypto.randomUUID(), revision: 1_000_000 };
    deliver({ body: frozen, signature: await remote.sign(frozen) }); await settle();
    expect(engine.ops.map((op: any) => op.body.revision)).toEqual([1]);
    const next = { ...created.body, id: crypto.randomUUID(), revision: 2, title: 'Fix the header' };
    deliver({ body: next, signature: await remote.sign(next) }); await settle();
    expect(engine.ops.map((op: any) => op.body.revision)).toEqual([1, 2]);
  });
});

describe('browser sync pacing', () => {
  test('packets dropped under load make the receiver ask the peer for its state again', async () => {
    const { engine, channel, settle, deliver } = await room();
    const ops = await Promise.all(Array.from({ length: MAX_PENDING_INCOMING + 6 }, (_, i) => taskFrom(`Task ${i}`)));
    // One burst, as a channel delivers it: the first 64 wait for the handler, the rest are dropped.
    for (const op of ops) deliver({ kind: 'board', roomId, ops: [op] });
    await settle();
    expect(engine.ops).toHaveLength(MAX_PENDING_INCOMING);
    expect(channel.sent.map(t => JSON.parse(t)).filter(p => p.kind === SYNC_REQUEST)).toEqual([{ kind: SYNC_REQUEST, roomId }]);
    // The peer answers with its whole board; held operations are skipped, the missing ones stored.
    for (const chunk of syncChunks(roomId, ops)) deliver(chunk);
    await settle();
    expect(engine.ops).toHaveLength(ops.length);
  });

  test('a sync request is answered with this device’s state, paced by the send buffer, at most once per interval', async () => {
    const { engine, channel, settle, deliver } = await room();
    await engine.changeTask({ title: 'Ship the beta' });
    channel.sent.length = 0; channel.bufferedAmount = PACE_HIGH_WATER;
    deliver({ kind: SYNC_REQUEST, roomId }); await settle();
    expect(channel.sent).toHaveLength(0); // Queued behind a full send buffer.
    channel.bufferedAmount = 0; engine.peers.get(remote.id).queue.pump();
    expect(channel.sent.map(t => JSON.parse(t).kind)).toEqual(['board']);
    deliver({ kind: SYNC_REQUEST, roomId }); await settle();
    expect(channel.sent).toHaveLength(1); // Answered again only after the interval.
    // A request naming another room is ignored.
    deliver({ kind: SYNC_REQUEST, roomId: crypto.randomUUID() }); await settle();
    expect(channel.sent).toHaveLength(1);
  });
});

describe('a stale owner after a takeover (fencing)', () => {
  const ownerKey = `owner:${local.id}:${roomId}`;
  const storedTexts = () => (records.get(`messages:${local.id}:${roomId}`) as { packet: { body: { text: string } } }[]).map(m => m.packet.body.text);
  /** The room held by one owner, then claimed by a second (a tab taking it over) while the first is frozen, not stopped. */
  async function takeover() {
    const stale = await room();
    const fresh = await room();
    return { stale, fresh };
  }

  test('a stale owner waking up writes nothing, loses nothing and confirms nothing', async () => {
    const stale = await room();
    const first = await messageFrom('before the takeover');
    stale.deliver(first); await stale.settle();
    expect(storedTexts()).toEqual(['before the takeover']);
    // The new owner claims the room and loads what the old one had written.
    const fresh = await room();
    const second = await messageFrom('stored by the new owner');
    fresh.deliver(second); await fresh.settle();
    expect(storedTexts()).toEqual(['before the takeover', 'stored by the new owner']);
    // The frozen owner wakes with its older copy and receives a message: its write of [first, third] must not land.
    const writes = fakeStorage.writes;
    const third = await messageFrom('sent while the old owner was frozen');
    stale.deliver(third); await stale.settle();
    expect(fakeStorage.writes).toBe(writes);
    expect(storedTexts()).toEqual(['before the takeover', 'stored by the new owner']);
    // No receipt, so the sender keeps it for the new owner; no banner; the stale engine stops.
    expect(receipts(stale.channel)).toEqual([first.body.id]);
    expect(stale.errors).toEqual([]);
    expect(stale.engine.isStopped()).toBe(true);
    // Its pending receipt writes and board changes are fenced too.
    await stale.engine.close();
    expect(storedTexts()).toEqual(['before the takeover', 'stored by the new owner']);
    // The new owner goes on as before, and gets the message when the sender retries.
    fresh.deliver(third); await fresh.settle();
    expect(storedTexts()).toEqual(['before the takeover', 'stored by the new owner', 'sent while the old owner was frozen']);
  });

  test('a message the new owner evicted is not brought back by the stale owner', async () => {
    const stored = Array.from({ length: MAX_STORED_MESSAGES }, (_, i) => ({
      packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: `old ${i}`, at: i + 1 }, signature: 'x' }, targets: [], receipts: [] }));
    records.set(`messages:${local.id}:${roomId}`, stored);
    const { stale, fresh } = await takeover();
    fresh.deliver(await messageFrom('newer')); await fresh.settle();
    fresh.deliver(await messageFrom('newest')); await fresh.settle();
    expect(storedTexts()[0]).toBe('old 2'); // 'old 0' and 'old 1' made room.
    // The stale owner still holds 'old 1'; its window with one more message would write it back.
    stale.deliver(await messageFrom('late')); await stale.settle();
    const after = storedTexts();
    expect(after).toHaveLength(MAX_STORED_MESSAGES);
    expect(after[0]).toBe('old 2');
    expect(after).not.toContain('old 1');
    expect(after.slice(-2)).toEqual(['newer', 'newest']);
    expect(after).not.toContain('late');
  });

  test('every kind of write by a stale owner is fenced, and the first one stops it', async () => {
    const own = { packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: 'held', at: 1 }, signature: 'x' }, targets: [], receipts: [] };
    const attempts: [string, (engine: any) => Promise<unknown>, string[]][] = [
      ['send', engine => engine.send('a draft that must come back'), [`messages:${local.id}:${roomId}`]],
      ['board', engine => engine.changeTask({ title: 'A task' }), [`board:${local.id}:${roomId}`]],
      ['decision', engine => engine.openDecision({ question: 'Which one?', options: ['A', 'B'] }), [`decisions:${local.id}:${roomId}`]],
      ['reaction', engine => engine.react(own.packet.body.id, '👍'), [`reactions:${local.id}:${roomId}`]],
      ['file', engine => engine.storeFile('a'.repeat(64), new Uint8Array([1, 2, 3]), 'image/png'), [`files:${local.id}:${roomId}`, `file:${local.id}:${roomId}:${'a'.repeat(64)}`]],
    ];
    for (const [kind, attempt, keys] of attempts) {
      records.clear();
      records.set(`messages:${local.id}:${roomId}`, [own]);
      const { stale } = await takeover();
      const before = keys.map(key => records.get(key));
      await expect(attempt(stale.engine), kind).rejects.toBeInstanceOf(FenceError);
      expect(keys.map(key => records.get(key)), kind).toEqual(before);
      expect(stale.engine.isStopped(), kind).toBe(true);
      expect(stale.engine.lostRoom(), kind).toBe(true);
      expect(stale.errors, kind).toEqual([]);
    }
  });

  test('a browser that refuses Blobs in IndexedDB keeps the file as bytes, and reads it back', async () => {
    // WebKit in an ephemeral session (Safari Private Browsing) aborts a write that holds a Blob.
    const sha = 'c'.repeat(64), fileKey = `file:${local.id}:${roomId}:${sha}`;
    fakeStorage.refuseBlobs = true;
    try {
      const { engine } = await room();
      await engine.storeFile(sha, new Uint8Array([1, 2, 3]), 'text/plain');
      expect(records.get(fileKey)).toBeInstanceOf(ArrayBuffer);
      expect(records.get(`files:${local.id}:${roomId}`)).toEqual({ [sha]: { size: 3, type: 'text/plain' } });
      expect([...(await engine.readFile(sha))]).toEqual([1, 2, 3]);
      // Later files skip the Blob that would be refused.
      const writes = fakeStorage.writes;
      await engine.storeFile('d'.repeat(64), new Uint8Array([4]), 'text/plain');
      expect(fakeStorage.writes).toBe(writes + 1);
    } finally {
      fakeStorage.refuseBlobs = false;
    }
  });

  test('a stale owner evicting files deletes nothing', async () => {
    const sha = 'b'.repeat(64), fileKey = `file:${local.id}:${roomId}:${sha}`, indexKey = `files:${local.id}:${roomId}`;
    const { stale } = await takeover();
    // The new owner holds a file that the stale owner, going by its older history, would evict.
    records.set(indexKey, { [sha]: { size: 3, type: 'image/png' } });
    records.set(fileKey, new Blob([new Uint8Array([1, 2, 3])]));
    stale.engine.index = { [sha]: { size: 3, type: 'image/png' } };
    stale.engine.syncFiles(); await stale.engine.fileSerial;
    expect(records.has(fileKey)).toBe(true);
    expect(records.get(indexKey)).toEqual({ [sha]: { size: 3, type: 'image/png' } });
    expect(stale.engine.isStopped()).toBe(true);
  });

  test('each claim moves the epoch on, even when two are made at once', async () => {
    const one = await claimFence(ownerKey), two = await claimFence(ownerKey);
    expect(two.epoch).toBe(one.epoch + 1);
    // Concurrent claims each read and write the epoch in one transaction: neither can take the other's number.
    const [three, four] = await Promise.all([claimFence(ownerKey), claimFence(ownerKey)]);
    expect([three.epoch, four.epoch]).toEqual([two.epoch + 1, two.epoch + 2]);
  });

  test('an engine without a claim writes nothing', async () => {
    const engine = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    await engine.load();
    engine.status = status;
    await expect(engine.send('never stored')).rejects.toThrow('Claim the room');
    expect(records.has(`messages:${local.id}:${roomId}`)).toBe(false);
  });
});

describe('message retractions (HIST-3)', () => {
  const retraction = async (target: string, signer = remote, memberId = them) => {
    const body = { kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: signer.id, memberId, at: Date.now(), target };
    return { body, signature: await signer.sign(body) };
  };
  const stored = () => JSON.stringify([...records.values()]);
  const held = (engine: any, id: string) => engine.messages.find((m: any) => m.packet.body.id === id);

  test('deleting your own message leaves a stub, stores no text and tells connected peers', async () => {
    const { engine, channel } = await room();
    await engine.send('take this back');
    const id = engine.messages[0].packet.body.id;
    await engine.retract(id);
    expect(held(engine, id)).toMatchObject({ retracted: true, targets: [], packet: { signature: '', body: { id, text: '' } } });
    expect(stored()).not.toContain('take this back');
    const sent = channel.sent.map(t => JSON.parse(t)).find(p => p.body?.kind === 'retract');
    expect(sent.body.target).toBe(id);
    await engine.retract(id);
    expect(channel.sent.map(t => JSON.parse(t)).filter(p => p.body?.kind === 'retract').length).toBe(1);
  });
  test('someone else’s message cannot be deleted from this browser', async () => {
    const { engine, deliver, settle } = await room();
    const message = await messageFrom('theirs');
    deliver(message); await settle();
    await expect(engine.retract(message.body.id)).rejects.toThrow('You can only delete your own messages.');
    expect(held(engine, message.body.id).packet.body.text).toBe('theirs');
  });
  test('the author’s retraction removes the message here, and survives a reload', async () => {
    const { engine, deliver, settle } = await room();
    const message = await messageFrom('gone soon');
    deliver(message); await settle();
    deliver(await retraction(message.body.id)); await settle();
    expect(held(engine, message.body.id).retracted).toBe(true);
    expect(stored()).not.toContain('gone soon');
    const again = await room();
    expect(held(again.engine, message.body.id).retracted).toBe(true);
    again.deliver(message); await again.settle();
    expect(held(again.engine, message.body.id).packet.body.text).toBe('');
  });
  test('another member cannot retract a message, even with a valid signature of their own', async () => {
    const { engine, deliver, settle } = await room();
    await engine.send('mine stays');
    const id = engine.messages[0].packet.body.id;
    deliver(await retraction(id)); await settle();
    expect(held(engine, id).packet.body.text).toBe('mine stays');
    expect(engine.retractOps).toEqual([]);
  });
  test('a retraction with a bad signature or a false member is refused', async () => {
    const { engine, deliver, settle } = await room();
    const message = await messageFrom('still here');
    deliver(message); await settle();
    const forged = await retraction(message.body.id);
    deliver({ ...forged, signature: (await retraction(message.body.id)).signature }); await settle();
    deliver({ kind: 'retractions', roomId, ops: [{ ...forged, signature: 'AAAA' }] }); await settle();
    deliver(await retraction(message.body.id, remote, me)); await settle();
    expect(held(engine, message.body.id).packet.body.text).toBe('still here');
  });
  test('a retraction that arrives first means the message is never stored, and is still confirmed', async () => {
    const { engine, channel, deliver, settle } = await room();
    const message = await messageFrom('never kept');
    deliver(await retraction(message.body.id)); await settle();
    deliver(message); await settle();
    expect(held(engine, message.body.id).retracted).toBe(true);
    expect(stored()).not.toContain('never kept');
    expect(receipts(channel)).toContain(message.body.id);
  });
  test('a sender still retrying the original gets a receipt, so it stops', async () => {
    const { channel, deliver, settle } = await room();
    const message = await messageFrom('retrying');
    deliver(message); await settle();
    deliver(await retraction(message.body.id)); await settle();
    channel.sent.length = 0;
    deliver(message); await settle();
    expect(receipts(channel)).toEqual([message.body.id]);
    expect(stored()).not.toContain('retrying');
  });
  test('a retraction exchanged on connect verifies against a former device of the author', async () => {
    const { engine, deliver, settle } = await room();
    const message = await messageFrom('from the old laptop');
    deliver(message); await settle();
    const former = await keyPair();
    engine.status = { ...status, formerDevices: [{ id: former.id, publicKey: former.publicKey, label: 'old', memberId: them, admittedAt: 1 }] };
    deliver({ kind: 'retractions', roomId, ops: [await retraction(message.body.id, former)] }); await settle();
    expect(held(engine, message.body.id).retracted).toBe(true);
    engine.status = status;
  });
  test('a retraction relayed for a device someone else removed is refused, whatever time it claims', async () => {
    const { engine, deliver, settle } = await room();
    const message = await messageFrom('kept after the laptop was lost');
    deliver(message); await settle();
    const lost = await keyPair();
    engine.status = { ...status, formerDevices: [{ id: lost.id, publicKey: lost.publicKey, memberId: them, retiredAt: Date.now() + 60_000, revoked: true }] };
    deliver({ kind: 'retractions', roomId, ops: [await retraction(message.body.id, lost)] }); await settle();
    expect(held(engine, message.body.id).retracted).toBeFalsy();
    engine.status = status;
  });
  test('the log is sent to peers with the rest of the state, and a stub never is', async () => {
    const { engine, channel } = await room();
    await engine.send('old news');
    const id = engine.messages[0].packet.body.id;
    await engine.retract(id);
    channel.sent.length = 0;
    engine.flush(); engine.sendState(engine.peers.get(remote.id));
    engine.peers.get(remote.id).queue.pump();
    const sent = channel.sent.map(t => JSON.parse(t));
    expect(sent.find(p => p.kind === 'retractions').ops[0].body.target).toBe(id);
    expect(sent.some(p => p.body?.kind === 'message')).toBe(false);
  });
  test('a deleted message takes no new reactions', async () => {
    const { engine } = await room();
    await engine.send('quiet');
    const id = engine.messages[0].packet.body.id;
    await engine.retract(id);
    await expect(engine.react(id, '👍')).rejects.toThrow('That message is not in this browser.');
  });
  test('a member past the reaction cap keeps their newest, and a deleted message takes its reactions with it', async () => {
    const { engine } = await room();
    const ids: string[] = [];
    for (let i = 0; i < MAX_REACTION_KEYS_PER_MEMBER / REACTION_EMOJI.length; i++) {
      await engine.send(`message ${i}`);
      const id = engine.messages.at(-1).packet.body.id; ids.push(id);
      for (const emoji of REACTION_EMOJI) await engine.react(id, emoji);
    }
    await engine.send('still here');
    const kept = engine.messages.at(-1).packet.body.id;
    // One more never fails: the member's oldest reaction lets go.
    await engine.react(kept, '👍');
    const shown = () => engine.chips().map((chip: { messageId: string; emoji: string }) => `${chip.messageId} ${chip.emoji}`);
    expect(shown()).toContain(`${kept} 👍`);
    expect(shown()).not.toContain(`${ids[0]} ${REACTION_EMOJI[0]}`);
    expect(shown()).toHaveLength(MAX_REACTION_KEYS_PER_MEMBER);
    await engine.retract(ids[1]);
    expect(engine.reactionOps.some((op: ReactionPacket) => op.body.messageId === ids[1])).toBe(false);
  });
  test('a file write under way when its message is deleted is removed behind it', async () => {
    const { engine } = await room();
    const sha = 'a'.repeat(64);
    const writing = engine.storeFile(sha, new Uint8Array([1, 2, 3]), 'application/octet-stream');
    engine.syncFiles();
    await writing; await engine.fileSerial;
    expect(engine.index[sha]).toBeUndefined();
    expect(records.has(`file:${local.id}:${roomId}:${sha}`)).toBe(false);
  });
  test('a stale owner cannot write a retraction', async () => {
    const stale = await room();
    await stale.engine.send('held');
    const id = stale.engine.messages[0].packet.body.id;
    await room();
    await expect(stale.engine.retract(id)).rejects.toThrow(FenceError);
  });

  test('incoming reactions targeting a retracted stub are ignored and never parked pending', async () => {
    const { engine, deliver, settle } = await room();
    const message = await messageFrom('will be retracted');
    deliver(message); await settle();
    deliver(await retraction(message.body.id)); await settle();
    const reactionForStub = async (emoji: (typeof REACTION_EMOJI)[number]) => {
      const body = { kind: 'reaction' as const, roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, messageId: message.body.id, emoji, revision: 1, at: Date.now() };
      return { body, signature: await remote.sign(body) };
    };
    deliver(await reactionForStub('👍'));
    deliver({ kind: 'reactions', roomId, ops: [await reactionForStub('❤️')] });
    await settle();
    expect(engine.reactionOps).toHaveLength(0);
    expect(engine.pendingReactions).toHaveLength(0);
  });

  test('messages leaving the history window change no reaction, so devices agree whatever they still hold', async () => {
    const { engine } = await room();
    await engine.send('old');
    const old = engine.messages.at(-1).packet.body.id;
    await engine.react(old, '👍');
    await engine.send('new');
    const latest = engine.messages.at(-1).packet.body.id;
    engine.messages = engine.messages.filter((m: any) => m.packet.body.id !== old);
    await engine.react(latest, '👍');
    expect(engine.reactionOps.map((op: ReactionPacket) => op.body.messageId)).toEqual([old, latest]);
  });
});

describe('P0-2 board sync limits & P0-7 already-open channel', () => {
  test('a single member cannot fill the board via board sync envelopes or bypass MAX_REVISION_JUMP in one batch', async () => {
    const { engine, deliver, settle } = await room();
    const flood = await Promise.all(Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER + 40 }, (_, i) => taskFrom(`Flood ${i}`)));
    for (const chunk of syncChunks(roomId, flood)) deliver(chunk);
    await settle();
    expect(engine.ops).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER);
    // Another member (local) can still create tasks cleanly.
    await engine.changeTask({ title: 'Mine still fits' });
    expect(engine.ops).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER + 1);
    // Stepping +1000 repeatedly in one board sync envelope cannot advance past MAX_REVISION_JUMP.
    const target = flood[0].body;
    const step1000 = { ...target, id: crypto.randomUUID(), revision: 1000 };
    const step2000 = { ...target, id: crypto.randomUUID(), revision: 2000 };
    deliver({
      kind: 'board',
      roomId,
      ops: [
        { body: step1000, signature: await remote.sign(step1000) },
        { body: step2000, signature: await remote.sign(step2000) },
      ],
    });
    await settle();
    const revs = engine.ops.filter((op: any) => op.body.taskId === target.taskId).map((op: any) => op.body.revision);
    expect(revs).toContain(1000);
    expect(revs).not.toContain(2000);
  });

  test('an already-open channel triggers sendState once and a replaced peer’s late onopen is a no-op', async () => {
    const engine = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    engine.status = status;
    await engine.changeTask({ title: 'Existing task' });

    const openChannel = fakeChannel();
    const peerA = { pc: { close() {} }, session: 's1', started: Date.now(), sent: new Map(), resync: new Resync() };
    engine.peers.set(remote.id, peerA);
    engine.connectChannel(peerA, remote.id, openChannel);
    const boardsAfterConnect = () => openChannel.sent.map(t => JSON.parse(t)).filter(p => p.kind === 'board');
    expect(boardsAfterConnect()).toHaveLength(1);
    // A subsequent onopen firing on the same channel must be idempotent.
    openChannel.onopen?.();
    expect(boardsAfterConnect()).toHaveLength(1);

    // A channel connected in 'connecting' state whose peer gets replaced before onopen fires does nothing.
    const staleChannel = { ...fakeChannel(), readyState: 'connecting' };
    const peerStale = { pc: { close() {} }, session: 's2', started: Date.now(), sent: new Map(), resync: new Resync() };
    engine.peers.set(remote.id, peerStale);
    engine.connectChannel(peerStale, remote.id, staleChannel);
    expect(staleChannel.sent).toHaveLength(0);
    const peerReplacement = { pc: { close() {} }, session: 's3', started: Date.now(), sent: new Map(), resync: new Resync() };
    engine.peers.set(remote.id, peerReplacement);
    staleChannel.readyState = 'open';
    staleChannel.onopen?.();
    expect(staleChannel.sent).toHaveLength(0);
  });
});

describe('WebRTC WAN stability and dedicated file channel (OPS-9, SYNC-5, OPS-11, SEC-11)', () => {
  const OriginalPC = globalThis.RTCPeerConnection;
  let ufragSeq = 0;
  let createdPcs: FakePC[] = [];
  let failSetConfig = false;
  let omitSetConfig = false;

  type MockChannel = Fake & { label: string; removeEventListener(type: string, fn: () => void): void };
  function mockChannel(label: string, initialState = 'connecting'): MockChannel {
    return {
      label,
      readyState: initialState,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      sent: [],
      send(text: string) { this.sent.push(text); },
      addEventListener() {},
      removeEventListener() {},
    };
  }

  class FakePC {
    iceServers: RTCIceServer[];
    connectionState: RTCPeerConnectionState = 'new';
    iceConnectionState: RTCIceConnectionState = 'new';
    signalingState: RTCSignalingState = 'stable';
    iceGatheringState: RTCIceGatheringState = 'complete';
    localDescription: { type: RTCSdpType; sdp: string; toJSON(): { type: RTCSdpType; sdp: string } } | null = null;
    remoteDescription: { type: RTCSdpType; sdp: string } | null = null;
    remoteDescriptions: RTCSessionDescriptionInit[] = [];
    channels: MockChannel[] = [];
    closed = false;
    configUpdates: RTCIceServer[][] = [];
    ondatachannel?: (ev: { channel: MockChannel }) => void;
    onconnectionstatechange?: () => void;
    oniceconnectionstatechange?: () => void;
    setConfiguration?: (config: RTCConfiguration) => void;
    constructor(config: RTCConfiguration = {}) {
      this.iceServers = config.iceServers ? [...config.iceServers] : [];
      if (!omitSetConfig) {
        this.setConfiguration = (next: RTCConfiguration) => {
          if (failSetConfig) throw new Error('setConfiguration unsupported');
          this.iceServers = next.iceServers ? [...next.iceServers] : [];
          this.configUpdates.push(this.iceServers);
        };
      }
      createdPcs.push(this);
    }
    createDataChannel(label: string) {
      const ch = mockChannel(label, 'connecting');
      this.channels.push(ch);
      return ch;
    }
    async createOffer() {
      const ufrag = `off${++ufragSeq}`;
      return { type: 'offer' as const, sdp: `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:${ufrag}\r\na=mid:0\r\n` };
    }
    async createAnswer() {
      const ufrag = `ans${++ufragSeq}`;
      return { type: 'answer' as const, sdp: `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:${ufrag}\r\na=mid:0\r\n` };
    }
    async setLocalDescription(desc: { type: RTCSdpType; sdp: string }) {
      if (this.closed) throw new Error('closed');
      this.localDescription = { ...desc, toJSON: () => ({ type: desc.type, sdp: desc.sdp }) };
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    }
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      if (this.closed) throw new Error('closed');
      this.remoteDescriptions.push(desc);
      this.remoteDescription = { type: desc.type, sdp: desc.sdp ?? '' };
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
    addEventListener() {}
    removeEventListener() {}
    close() {
      this.closed = true;
      this.connectionState = 'closed';
      this.iceConnectionState = 'closed';
      this.signalingState = 'closed';
    }
  }

  const peerLow = '0'.repeat(64); // sorts < local.id (remote offers, we answer)
  const peerHigh = 'f'.repeat(64); // sorts > local.id (we offer, remote answers)

  beforeEach(() => {
    createdPcs = [];
    failSetConfig = false;
    omitSetConfig = false;
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePC;
  });
  afterEach(() => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = OriginalPC;
  });

  async function wanRoom(options: { onSignal?: (payload: Record<string, unknown>) => Promise<void> | void; now?: () => number } = {}) {
    const signalsSent: Record<string, unknown>[] = [];
    const errors: string[] = [];
    const api = {
      command: async (action: string, _roomId: string, payload: Record<string, unknown>) => {
        if (action === 'signal') {
          await options.onSignal?.(payload);
          signalsSent.push(payload);
        }
        return {};
      },
    };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, msg => errors.push(msg),
      () => {}, () => {}, () => {}, () => {}, () => {}, options.now ?? (() => Date.now())) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    return { engine, signalsSent, errors };
  }

  const makeStatus = (overrides: Record<string, unknown> = {}) => ({
    roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
    members: [{ id: me, name: 'Me' }, { id: them, name: 'Them' }],
    devices: [
      { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
      { id: peerHigh, publicKey: remote.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high' },
    ],
    signals: [],
    iceServers: [{ urls: 'turn:turn.example:3478', username: '1000:room', credential: 'cred-1' }],
    ...overrides,
  });

  test('OPS-9: coordinator epoch change keeps open healthy peers alive while tearing down connecting peers', async () => {
    let clock = 1_000_000;
    const { engine } = await wanRoom({ now: () => clock });
    const devA = { id: peerHigh, publicKey: remote.publicKey, label: 'open', memberId: them, admittedAt: 1, session: 's-open' };
    const devB = { id: `${'f'.repeat(63)}e`, publicKey: remote.publicKey, label: 'connecting', memberId: them, admittedAt: 1, session: 's-conn' };
    await engine.update(makeStatus({ devices: [
      { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
      devA, devB,
    ] }));
    expect(createdPcs).toHaveLength(2);
    const peerOpen = engine.peers.get(devA.id);
    const peerConn = engine.peers.get(devB.id);
    const pcOpen = peerOpen.pc as FakePC;
    const pcConn = peerConn.pc as FakePC;
    // Mark devA healthy & open, leave devB half-open ('connecting').
    pcOpen.connectionState = 'connected';
    pcOpen.iceConnectionState = 'connected';
    peerOpen.channel.readyState = 'open';
    peerOpen.channel.onopen?.();
    pcConn.connectionState = 'connecting';

    // Coordinator restarts -> new epoch, and devA hasn't polled the new coordinator yet (session temporarily undefined!).
    clock += 2_000;
    await engine.update(makeStatus({
      epoch: 'e2',
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { ...devA, session: undefined },
        devB,
      ],
    }));
    // Open peer survives untouched! Half-open connecting peer was torn down and immediately renegotiated.
    expect(pcOpen.closed).toBe(false);
    expect(engine.peers.get(devA.id)).toBe(peerOpen);
    expect(pcConn.closed).toBe(true);
    expect(engine.peers.get(devB.id)).not.toBe(peerConn);
    expect(engine.peers.get(devB.id)).toBeDefined();

    // Actually removing devA from the room still disconnects it immediately.
    await engine.update(makeStatus({
      epoch: 'e2',
      devices: [{ id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' }, devB],
    }));
    expect(pcOpen.closed).toBe(true);
    expect(engine.peers.has(devA.id)).toBe(false);
  });

  test('SYNC-5: long-lived peer gets unhealthySince grace on disconnected, zombie connected+closed channel drops immediately', async () => {
    let clock = 1_000_000;
    const { engine } = await wanRoom({ now: () => clock });
    await engine.update(makeStatus());
    const peer = engine.peers.get(peerHigh);
    const pc = peer.pc as FakePC;
    pc.connectionState = 'connected';
    pc.iceConnectionState = 'connected';
    peer.channel.readyState = 'open';
    peer.channel.onopen?.();
    await engine.update(makeStatus());

    // Advance clock > 1 hour (long-lived healthy session), then briefly drop to 'disconnected'.
    clock += 2 * 3_600_000;
    pc.connectionState = 'disconnected';
    pc.iceConnectionState = 'disconnected';
    await engine.update(makeStatus());
    expect(pc.closed).toBe(false);
    expect(engine.peers.get(peerHigh)).toBe(peer);
    expect(peer.unhealthySince).toBe(clock);

    // Recovers within grace period: unhealthySince clears and PC stays alive!
    clock += 5_000;
    pc.connectionState = 'connected';
    pc.iceConnectionState = 'connected';
    await engine.update(makeStatus());
    expect(pc.closed).toBe(false);
    expect(peer.unhealthySince).toBeUndefined();

    // Drops again and stays disconnected past UNHEALTHY_GRACE_MS -> torn down and recreated!
    clock += 10_000;
    pc.connectionState = 'disconnected';
    pc.iceConnectionState = 'disconnected';
    await engine.update(makeStatus());
    expect(pc.closed).toBe(false);
    clock += UNHEALTHY_GRACE_MS + 1;
    await engine.update(makeStatus());
    expect(pc.closed).toBe(true);
    const peer2 = engine.peers.get(peerHigh);
    expect(peer2).not.toBe(peer);

    // Zombie PC: connectionState === 'connected' while DataChannel is 'closed' -> dropped immediately!
    const pc2 = peer2.pc as FakePC;
    pc2.connectionState = 'connected';
    pc2.iceConnectionState = 'connected';
    peer2.channel.readyState = 'closed';
    await engine.update(makeStatus());
    expect(pc2.closed).toBe(true);
    expect(engine.peers.get(peerHigh)).not.toBe(peer2);

    // Zombie PC #2: connectionState === 'connected' while DataChannel never opens ('connecting') -> dropped after grace!
    const peer3 = engine.peers.get(peerHigh);
    const pc3 = peer3.pc as FakePC;
    pc3.connectionState = 'connected';
    pc3.iceConnectionState = 'connected';
    peer3.channel.readyState = 'connecting';
    await engine.update(makeStatus());
    expect(pc3.closed).toBe(false);
    clock += UNHEALTHY_GRACE_MS + 1;
    await engine.update(makeStatus());
    expect(pc3.closed).toBe(true);
    expect(engine.peers.get(peerHigh)).not.toBe(peer3);
  });

  test('SYNC-5: failed signal cleans up half-open peer immediately; duplicate offers and stale answers are rejected', async () => {
    let clock = 1_000_000;
    let shouldFailSignal = true;
    const { engine, signalsSent } = await wanRoom({
      now: () => clock,
      onSignal: () => { if (shouldFailSignal) throw new Error('signal 409'); },
    });

    // 1. Failed signal cleans up peer immediately (doesn't stall 20 s).
    await engine.update(makeStatus());
    expect(engine.peers.has(peerHigh)).toBe(false);
    expect(createdPcs[0].closed).toBe(true);

    // Next poll retries immediately (only +1 s later).
    clock += 1_000;
    shouldFailSignal = false;
    await engine.update(makeStatus());
    expect(engine.peers.has(peerHigh)).toBe(true);
    expect(signalsSent).toHaveLength(1);
    const pc1 = engine.peers.get(peerHigh).pc as FakePC;

    // 2. Valid answer with ufrag 'ans-valid-1' is accepted; mismatched mid or missing ufrag is rejected.
    await engine.update(makeStatus({
      signals: [{ seq: 1, from: peerHigh, session: 'sess-high', targetSession: 'local-session',
        description: { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:badmid\r\na=mid:99\r\n' } }],
    }));
    expect(pc1.remoteDescriptions).toHaveLength(0);

    await engine.update(makeStatus({
      signals: [{ seq: 2, from: peerHigh, session: 'sess-high', targetSession: 'local-session',
        description: { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:ans-valid-1\r\na=mid:0\r\n' } }],
    }));
    expect(pc1.remoteDescriptions).toHaveLength(1);

    // Force pc1 to fail -> recreates pc2, and retires 'ans-valid-1'. A stale replayed answer carrying 'ans-valid-1' is ignored!
    pc1.connectionState = 'failed';
    await engine.update(makeStatus());
    const pc2 = engine.peers.get(peerHigh).pc as FakePC;
    expect(pc2).not.toBe(pc1);
    await engine.update(makeStatus({
      signals: [{ seq: 3, from: peerHigh, session: 'sess-high', targetSession: 'local-session',
        description: { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:ans-valid-1\r\na=mid:0\r\n' } }],
    }));
    expect(pc2.remoteDescriptions).toHaveLength(0);

    // 3. Multiple offers from peerLow in one poll batch deduplicate to the newest seq (only 1 PC created, 1 answer sent).
    const beforePcs = createdPcs.length, beforeSignals = signalsSent.length;
    await engine.update(makeStatus({
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerLow, publicKey: remote.publicKey, label: 'low', memberId: them, admittedAt: 1, session: 'sess-low' },
      ],
      signals: [
        { seq: 10, from: peerLow, session: 'sess-low', targetSession: 'local-session', description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:old-off\r\na=mid:0\r\n' } },
        { seq: 11, from: peerLow, session: 'sess-low', targetSession: 'local-session', description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:new-off\r\na=mid:0\r\n' } },
      ],
    }));
    expect(createdPcs.length - beforePcs).toBe(1);
    expect(signalsSent.length - beforeSignals).toBe(1);
    expect(createdPcs.at(-1)!.remoteDescription?.sdp).toContain('a=ice-ufrag:new-off');
  });

  test('OPS-11: refreshed TURN iceServers update existing PCs via setConfiguration and recreate disconnected PCs when unavailable', async () => {
    let clock = 1_000_000;
    const { engine } = await wanRoom({ now: () => clock });
    const ice1 = [{ urls: 'turn:turn.example:3478', username: '1000:room', credential: 'cred-1' }];
    const ice2 = [{ urls: 'turn:turn.example:3478', username: '4600:room', credential: 'cred-2' }];
    await engine.update(makeStatus({ iceServers: ice1 }));
    const peer = engine.peers.get(peerHigh);
    const pc = peer.pc as FakePC;
    pc.connectionState = 'connected';
    pc.iceConnectionState = 'connected';
    peer.channel.readyState = 'open';
    peer.channel.onopen?.();
    expect(pc.iceServers).toEqual(ice1);

    // Refreshed TURN credentials arrive -> pushed via setConfiguration immediately!
    await engine.update(makeStatus({ iceServers: ice2 }));
    expect(pc.configUpdates).toEqual([ice2]);
    expect(pc.iceServers).toEqual(ice2);

    // When setConfiguration throws/is absent and a peer is disconnected, it recreates cleanly with the fresh credentials.
    const ice3 = [{ urls: 'turn:turn.example:3478', username: '8200:room', credential: 'cred-3' }];
    failSetConfig = true;
    pc.connectionState = 'disconnected';
    pc.iceConnectionState = 'disconnected';
    await engine.update(makeStatus({ iceServers: ice3 }));
    expect(pc.closed).toBe(true);
    const replacement = engine.peers.get(peerHigh).pc as FakePC;
    expect(replacement).not.toBe(pc);
    expect(replacement.iceServers).toEqual(ice3);
  });

  test('SEC-11: dedicated files data channel isolates bulk transfers and falls back to primary channel for older peers', async () => {
    const { engine } = await wanRoom();
    await engine.update(makeStatus());
    const peer = engine.peers.get(peerHigh);
    const pc = peer.pc as FakePC;
    // Offerer creates both primary and dedicated 'files' channels, after the pre-negotiated direct-files channel every peer makes.
    expect(pc.channels.map(c => c.label)).toEqual(['meshrooms-direct-v1', PRIMARY_CHANNEL_LABEL, FILE_CHANNEL_LABEL]);
    const [, primary, filesCh] = pc.channels;
    pc.connectionState = 'connected';
    pc.iceConnectionState = 'connected';
    primary.readyState = 'open';
    primary.onopen?.();
    filesCh.readyState = 'open';
    filesCh.onopen?.();
    // File capability announcement went out on 'files', and subsequent file-want goes over 'files' (not primary).
    expect(filesCh.sent.map(s => JSON.parse(s).kind)).toContain('files');
    primary.sent.length = 0;
    filesCh.sent.length = 0;
    filesCh.onmessage?.({ data: JSON.stringify({ kind: 'files', roomId, version: 1 }) });
    const imgRef = { id: crypto.randomUUID(), name: 'pic.png', type: 'image/png', size: 128, sha256: 'a'.repeat(64) };
    const pdfRef = { id: crypto.randomUUID(), name: 'doc.pdf', type: 'application/pdf', size: 512, sha256: 'b'.repeat(64) };
    // Deliver a message with one image and one PDF: only the image is auto-fetched!
    const msgBody = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: peerHigh, memberId: them, text: 'attachments', at: Date.now(), attachments: [imgRef, pdfRef] };
    primary.onmessage?.({ data: JSON.stringify({ body: msgBody, signature: await remote.sign(msgBody) }) });
    while (engine.incoming.size) await Bun.sleep(1);
    await engine.serial;
    // Image file-want went over the dedicated 'files' channel, NOT primary, and PDF was NOT auto-fetched!
    const wantedShas = () => filesCh.sent.map(s => JSON.parse(s)).filter(p => p.kind === 'file-want').map(p => p.sha256);
    expect(wantedShas()).toEqual([imgRef.sha256]);
    expect(primary.sent.map(s => JSON.parse(s)).some(p => p.kind === 'file-want')).toBe(false);
    // Explicit on-demand requestFile() fetches the PDF over the dedicated 'files' channel.
    engine.requestFile(pdfRef.sha256);
    expect(wantedShas()).toEqual([imgRef.sha256, pdfRef.sha256]);

    // Older single-channel peer (answerer receiving only primary channel): files seamlessly fall back to primary channel!
    await engine.update(makeStatus({
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerLow, publicKey: remote.publicKey, label: 'low', memberId: them, admittedAt: 1, session: 'sess-low' },
      ],
      signals: [{ seq: 20, from: peerLow, session: 'sess-low', targetSession: 'local-session',
        description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:legacy1\r\na=mid:0\r\n' } }],
    }));
    const legacyPeer = engine.peers.get(peerLow);
    const legacyPc = legacyPeer.pc as FakePC;
    const legacyChan = mockChannel(PRIMARY_CHANNEL_LABEL, 'open');
    legacyPc.ondatachannel?.({ channel: legacyChan });
    expect(legacyPeer.fileChannel).toBeUndefined();
    expect(legacyChan.sent.map(s => JSON.parse(s).kind)).toContain('files');
  });

  test('unanswered WebRTC offers back off exponentially (30 s -> 2 min -> 5 min -> 10 min) and reset on session/epoch change', async () => {
    let clock = 1_000_000;
    const { engine, signalsSent } = await wanRoom({ now: () => clock });

    // Initial offer goes out immediately.
    await engine.update(makeStatus());
    expect(signalsSent).toHaveLength(1);
    expect(engine.peers.has(peerHigh)).toBe(true);

    // Peer never answers: verify full backoff ladder without repeating offers every poll.
    for (const delay of WEBRTC_OFFER_BACKOFF_MS) {
      clock += CONNECT_TIMEOUT_MS + 1;
      const before = signalsSent.length;
      await engine.update(makeStatus());
      expect(engine.peers.has(peerHigh)).toBe(false);
      expect(signalsSent).toHaveLength(before);

      clock += delay - 1;
      await engine.update(makeStatus());
      expect(engine.peers.has(peerHigh)).toBe(false);
      expect(signalsSent).toHaveLength(before);

      clock += 1;
      await engine.update(makeStatus());
      expect(engine.peers.has(peerHigh)).toBe(true);
      expect(signalsSent).toHaveLength(before + 1);
    }

    // Put back into 10-minute backoff, then verify remote session change clears backoff immediately.
    clock += CONNECT_TIMEOUT_MS + 1;
    await engine.update(makeStatus());
    const afterTimeout = signalsSent.length;
    expect(engine.peers.has(peerHigh)).toBe(false);
    clock += 1_000;
    await engine.update(makeStatus({
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerHigh, publicKey: remote.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high-2' },
      ],
    }));
    expect(engine.peers.has(peerHigh)).toBe(true);
    expect(signalsSent).toHaveLength(afterTimeout + 1);

    // Put back into backoff on sess-high-2, then verify coordinator epoch change clears backoff immediately.
    clock += CONNECT_TIMEOUT_MS + 1;
    await engine.update(makeStatus({
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerHigh, publicKey: remote.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high-2' },
      ],
    }));
    expect(engine.peers.has(peerHigh)).toBe(false);
    clock += 1_000;
    await engine.update(makeStatus({
      epoch: 'e2',
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerHigh, publicKey: remote.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high-2' },
      ],
    }));
    expect(engine.peers.has(peerHigh)).toBe(true);
    expect(signalsSent).toHaveLength(afterTimeout + 2);
  });

  test('lite background room sends 0 WebRTC offers while waiting for initial WSS status-watch push', async () => {
    let clock = 1_000_000;
    const signalsSent: Record<string, unknown>[] = [];
    const api = {
      command: async (action: string, _roomId: string, payload: Record<string, unknown>) => {
        if (action === 'signal') signalsSent.push(payload);
        return {};
      },
    };
    let fakeRelayState: 'connecting' | 'wss' | 'https' = 'connecting';
    let triggerStateChange: ((state: 'connecting' | 'wss' | 'https') => void) | undefined;
    const fakeRelay: any = {
      get transportState() { return fakeRelayState; },
      get statusLive() { return false; },
      get statusLiveRemainingMs() { return 0; },
      isConnected: () => fakeRelayState !== 'connecting',
      pendingPrimaryCount: 0,
      currentFileInFlightBytes: 0,
      start() {},
      stop() {},
      watchStatus() {},
      ackStatus() {},
    };
    const engine = new BrowserPeers(
      api as never, roomId, local.id, 'local-session', () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => clock,
      {
        lite: true,
        createRelayClient: (opts: any) => {
          triggerStateChange = opts.onStateChange;
          return fakeRelay;
        },
      },
    ) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();

    // Status arrives with relayUrl while relay is still connecting -> 0 offers.
    const statusWithRelay = makeStatus({ relayUrl: 'wss://relay.example/api/relay/v1' });
    await engine.update(statusWithRelay);
    expect(signalsSent).toHaveLength(0);
    expect(createdPcs).toHaveLength(0);

    // Relay transitions to 'wss' (arming 500 ms liteWssProbeTimer before first status push): still 0 offers!
    fakeRelayState = 'wss';
    triggerStateChange?.('wss');
    await engine.update(statusWithRelay);
    expect(signalsSent).toHaveLength(0);
    expect(createdPcs).toHaveLength(0);

    engine.stop();
  });
});

describe('client sync polish (receipt TOCTOU and pendingReactions stale eviction)', () => {
  test('a channel closing mid-receipt sign or throwing on send does not raise a peer error banner', async () => {
    const { engine, channel, settle, deliver, errors } = await room();
    // Simulate a channel whose send() throws InvalidStateError after readyState was checked open before signing.
    channel.send = () => { throw new DOMException('RTCDataChannel is not open', 'InvalidStateError'); };
    const packet = await messageFrom('arrived right before disconnect');
    deliver(packet);
    await settle();
    expect(engine.messages.some((m: any) => m.packet.body.id === packet.body.id)).toBe(true);
    expect(errors).toEqual([]);
  });

  test('stale pendingReactions expire past TTL and evict oldest entries when member pending cap is reached', async () => {
    let clock = 1_000_000;
    const engine = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => clock) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    engine.status = status;
    const channel = fakeChannel(), peer = { pc: { close() {} }, session: 's', started: clock, sent: new Map(), resync: new Resync() };
    engine.peers.set(remote.id, peer); engine.connectChannel(peer, remote.id, channel);
    const settle = async () => { while (engine.incoming.size) await Bun.sleep(1); await engine.serial; };
    const deliver = (packet: unknown) => channel.onmessage!({ data: JSON.stringify(packet) });
    const makeReaction = async (messageId: string, i: number) => {
      const body = { kind: 'reaction' as const, roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, messageId, emoji: '👍' as const, revision: 1, at: clock + i };
      return { body, signature: await remote.sign(body) };
    };

    // Park MAX_PENDING_PER_MEMBER + 5 reactions for never-arriving (evicted) messages: oldest 5 evict FIFO so newest stay!
    const ops = await Promise.all(Array.from({ length: MAX_PENDING_PER_MEMBER + 5 }, (_, i) => makeReaction(crypto.randomUUID(), i)));
    for (const chunk of reactionSyncChunks(roomId, ops)) deliver(chunk);
    await settle();
    expect(engine.pendingReactions).toHaveLength(MAX_PENDING_PER_MEMBER);
    expect(engine.pendingReactions[0].body.id).toBe(ops[5].body.id);
    expect(engine.pendingReactions.at(-1).body.id).toBe(ops.at(-1)!.body.id);

    // Advance past PENDING_REACTION_TTL_MS: tick() evicts all stale pending reactions cleanly.
    clock += PENDING_REACTION_TTL_MS + 1;
    engine.tick();
    expect(engine.pendingReactions).toHaveLength(0);
    expect(engine.pendingReactionAt.size).toBe(0);
  });
});

describe('Canvas M0a wire seams (explicit channel routing and early unknown-kind drop)', () => {
  test('routes only primary and files data channels and closes unknown in-band channel labels', async () => {
    const api = { command: async () => ({}) };
    let pcRef: any;
    const OriginalPC = (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    class RoutingPC {
      connectionState = 'connected';
      iceConnectionState = 'connected';
      signalingState = 'stable';
      iceGatheringState = 'complete';
      localDescription = { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:a1\r\na=mid:0\r\n', toJSON() { return { type: this.type, sdp: this.sdp }; } };
      ondatachannel?: (ev: { channel: any }) => void;
      onconnectionstatechange?: () => void;
      oniceconnectionstatechange?: () => void;
      constructor() { pcRef = this; }
      createDataChannel() { return fakeChannel(); }
      async createAnswer() { return this.localDescription; }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = RoutingPC;
    try {
      const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, () => {}) as any;
      engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
      await engine.load();
      const peerLow = '0'.repeat(64);
      await engine.update({
        roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
        members: [{ id: me, name: 'Me' }, { id: them, name: 'Them' }],
        devices: [
          { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
          { id: peerLow, publicKey: remote.publicKey, label: 'low', memberId: them, admittedAt: 1, session: 'sess-low' },
        ],
        signals: [{ seq: 1, from: peerLow, session: 'sess-low', targetSession: 'local-session', description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:o1\r\na=mid:0\r\n' } }],
        iceServers: [],
      });
      const peer = engine.peers.get(peerLow);
      expect(pcRef).toBeDefined();

      const mk = (label: string) => ({
        label, readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [] as string[], closed: false,
        send(text: string) { this.sent.push(text); },
        close() { this.closed = true; this.readyState = 'closed'; },
        addEventListener() {},
      });

      const primary = mk(PRIMARY_CHANNEL_LABEL);
      pcRef.ondatachannel({ channel: primary });
      expect(peer.channel).toBe(primary);
      expect(primary.closed).toBe(false);

      const filesCh = mk(FILE_CHANNEL_LABEL);
      pcRef.ondatachannel({ channel: filesCh });
      expect(peer.fileChannel).toBe(filesCh);
      expect(filesCh.closed).toBe(false);

      // An unknown in-band channel label MUST be closed and MUST NOT replace peer.channel or peer.fileChannel.
      const unknownCh = mk('meshrooms-canvas-live-v1');
      pcRef.ondatachannel({ channel: unknownCh });
      expect(unknownCh.closed).toBe(true);
      expect(unknownCh.sent).toEqual([]);
      expect(peer.channel).toBe(primary);
      expect(peer.fileChannel).toBe(filesCh);
    } finally {
      (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection = OriginalPC;
    }
  });

  test('drops 500 unknown outer packet kinds before IncomingGate with no sync-request and no chat drop', async () => {
    const { engine, channel, settle, deliver } = await room();
    // Deliver 500 unknown-kind packets mixed with a real signed chat message.
    for (let i = 0; i < 500; i++) {
      deliver({ kind: 'canvas-live', roomId, seq: i });
    }
    expect(engine.incoming.size).toBe(0);
    const chat = await messageFrom('chat survives unknown burst');
    deliver(chat);
    await settle();

    expect(channel.sent.map(t => JSON.parse(t)).filter(p => p.kind === SYNC_REQUEST)).toEqual([]);
    expect(engine.messages.some((m: any) => m.packet.body.id === chat.body.id)).toBe(true);
    expect(receipts(channel)).toEqual([chat.body.id]);
  });

  test('unknown outer packet kinds over E2E relay are volatile, ack their cursor, and skip IncomingGate while signed packets deliver', async () => {
    const { engine, settle } = await room();
    const senderEnc = await generateEncKeyPair(true);
    const senderEncPub = await exportRawPublicKey(senderEnc.publicKey);
    const senderEncSig = await signEncBinding(remote.sign, { room: roomId, deviceId: remote.id, enc: senderEncPub, encVersion: 1 });
    const rosterBody = {
      v: 1 as const,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: local.id,
      devices: [
        { id: local.id, memberId: me, role: 'human' as const, sign: local.publicKey, enc: local.encPublicKey, encVersion: 1, encSig: await signEncBinding(async v => { const { sign } = await import('./storage'); return sign(v); }, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 }) },
        { id: remote.id, memberId: them, role: 'human' as const, sign: remote.publicKey, enc: senderEncPub, encVersion: 1, encSig: senderEncSig },
      ],
      removed: [],
    };
    const { sign } = await import('./storage');
    engine.verifiedRoster = await signRoster(rosterBody, sign);
    const acked: number[] = [];
    engine.relayClient = { isConnected: () => false, ackCursor: (c: number) => acked.push(c) };

    const unknownEnv = await encryptRelayEnvelope({ kind: 'future-canvas-frame', x: 10 }, {
      room: roomId,
      from: remote.id,
      id: 'env-unknown-1',
      seq: 1,
      rosterVersion: 1,
      lane: 'primary',
      recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: '' }],
      sign: remote.sign,
    });
    const gateAdmit = IncomingGate.prototype.admit;
    let admitted = 0;
    engine.incoming = Object.assign(new IncomingGate(), {
      admit(from: string) { admitted++; return gateAdmit.call(this, from); },
    });

    await engine.handleRelayEnvelope(unknownEnv, 41);
    expect(admitted).toBe(0);
    expect(acked).toEqual([41]);
    expect(engine.relaySeenVolatile.seen(remote.id, 'env-unknown-1')).toBe(true);
    expect(engine.relaySeen.seen(remote.id, 'env-unknown-1')).toBe(false);

    // Signed-body message packet (no outer `kind`) still passes through IncomingGate and persists normally.
    const msg = await messageFrom('relay chat intact');
    const chatEnv = await encryptRelayEnvelope(msg, {
      room: roomId,
      from: remote.id,
      id: 'env-chat-1',
      seq: 2,
      rosterVersion: 1,
      lane: 'primary',
      recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: '' }],
      sign: remote.sign,
    });
    await engine.handleRelayEnvelope(chatEnv, 42);
    await settle();
    expect(admitted).toBe(1);
    expect(acked).toEqual([41, 42]);
    expect(engine.messages.some((m: any) => m.packet.body.id === msg.body.id)).toBe(true);
  });
});

describe('M4 Lite Background Rooms & Idle Adapts (C17, C18)', () => {
  const OriginalPC = globalThis.RTCPeerConnection;

  class LiteFakePC {
    connectionState: RTCPeerConnectionState = 'new';
    iceConnectionState: RTCIceConnectionState = 'new';
    signalingState: RTCSignalingState = 'stable';
    iceGatheringState: RTCIceGatheringState = 'complete';
    localDescription = { type: 'offer' as const, sdp: 'v=0\r\na=ice-ufrag:lite1\r\na=mid:0\r\n', toJSON() { return { type: this.type, sdp: this.sdp }; } };
    remoteDescription: RTCSessionDescriptionInit | null = null;
    closed = false;
    channels: any[] = [];
    ondatachannel?: (ev: { channel: any }) => void;
    onconnectionstatechange?: () => void;
    oniceconnectionstatechange?: () => void;
    createDataChannel(label: string) {
      const ch = {
        label, readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [] as string[],
        send(t: string) { this.sent.push(t); }, close() { this.readyState = 'closed'; }, addEventListener() {}, removeEventListener() {},
      };
      this.channels.push(ch);
      return ch;
    }
    async createOffer() { return this.localDescription; }
    async createAnswer() { return { type: 'answer' as const, sdp: 'v=0\r\na=ice-ufrag:ans1\r\na=mid:0\r\n' }; }
    async setLocalDescription(d: any) { this.localDescription = { ...d, toJSON: () => ({ type: d.type, sdp: d.sdp }) }; this.signalingState = 'have-local-offer'; }
    async setRemoteDescription(d: any) { this.remoteDescription = d; }
    addEventListener() {}
    removeEventListener() {}
    close() { this.closed = true; this.connectionState = 'closed'; }
  }

  afterEach(() => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = OriginalPC;
  });

  test('lite mode drops full history, object URLs, and history-have probes, buffers writes + cursor acks, and drops WebRTC only when relay status:true is live', async () => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = LiteFakePC;
    let clock = Date.now();
    let peerKp = await keyPair();
    while (peerKp.id <= local.id) peerKp = await keyPair();
    const peerHigh = peerKp.id;
    const sha = 'c'.repeat(64);
    const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const olderBody = {
      kind: 'message', roomId, id: crypto.randomUUID(), deviceId: peerHigh, memberId: them, text: 'older read', at: 100,
      attachments: [{ id: crypto.randomUUID(), name: 'pic.png', type: 'image/png', size: imgBytes.length, sha256: sha }],
    };
    const olderMsg = { body: olderBody, signature: await peerKp.sign(olderBody) };
    const unreadMsg = await messageFrom('already unread', 200);
    records.set(`messages:${local.id}:${roomId}`, [
      { packet: olderMsg, targets: [], receipts: [] },
      { packet: unreadMsg, targets: [], receipts: [] },
    ]);
    records.set(`read:${local.id}:${roomId}`, { id: olderMsg.body.id, at: 150 });
    records.set(`files:${local.id}:${roomId}`, { [sha]: { size: imgBytes.length, type: 'image/png' } });
    records.set(`file:${local.id}:${roomId}:${sha}`, new Blob([imgBytes], { type: 'image/png' }));

    const senderEnc = await generateEncKeyPair(true);
    const senderEncPub = await exportRawPublicKey(senderEnc.publicKey);
    const senderEncSig = await signEncBinding(peerKp.sign, { room: roomId, deviceId: peerHigh, enc: senderEncPub, encVersion: 1 });
    const { sign } = await import('./storage');
    const localEncSig = await signEncBinding(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 });
    const roster = await signRoster({
      v: 1, room: roomId, version: 1, prev: '', at: clock, host: local.id,
      devices: [
        { id: local.id, memberId: me, role: 'human', sign: local.publicKey, enc: local.encPublicKey, encVersion: 1, encSig: localEncSig },
        { id: peerHigh, memberId: them, role: 'human', sign: peerKp.publicKey, enc: senderEncPub, encVersion: 1, encSig: senderEncSig },
      ],
      removed: [],
    }, sign);

    const ackedCursors: number[] = [];
    const relaySentPackets: any[] = [];
    let statusLiveFlag = true;
    const fakeRelay: any = {
      transportState: 'wss',
      get statusLive() { return statusLiveFlag; },
      get statusLiveRemainingMs() { return statusLiveFlag ? 10_000 : 0; },
      currentFileInFlightBytes: 0,
      pendingPrimaryCount: 0,
      isConnected: () => true,
      watchStatus() {},
      ackStatus() {},
      start() {},
      stop() {},
      ackCursor(c: number) { ackedCursors.push(c); },
      enqueuePacket(pkt: any) { relaySentPackets.push(pkt); return crypto.randomUUID(); },
    };

    let hideListeners: Array<() => void> = [];
    const engine = new BrowserPeers(
      { command: async () => ({}) } as never,
      roomId, local.id, 'lite-sess',
      () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {},
      () => clock,
      {
        lite: true,
        bufferFlushMs: 80,
        createRelayClient: () => fakeRelay,
        onPageHide: fn => { hideListeners.push(fn); return () => { hideListeners = hideListeners.filter(f => f !== fn); }; },
      },
    ) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();

    // Does NOT hold full history in memory and creates ZERO object URLs.
    expect(engine.messages).toEqual([]);
    expect(engine.urls.size).toBe(0);

    const baseStatus = {
      roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      relayUrl: 'wss://relay.example/api/relay/v1',
      members: [{ id: me, name: 'Alex' }, { id: them, name: 'Sam' }],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'lite-sess', enc: local.encPublicKey, encVersion: 1, encSig: localEncSig },
        { id: peerHigh, publicKey: peerKp.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'peer-sess', enc: senderEncPub, encVersion: 1, encSig: senderEncSig },
      ],
      roster,
    };
    await engine.update(baseStatus);
    expect(engine.liteUnread()).toEqual({ unread: 1, mentions: 0 });
    // Relay with statusLive=true -> NO WebRTC connections created!
    expect(engine.peers.size).toBe(0);

    // Incoming message over relay is buffered in memory, increments unread + mention, and does NOT write or ack cursor yet!
    const writesBefore = fakeStorage.writes;
    const mentionBody = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: peerHigh, memberId: them, text: 'hey @Alex check this', at: clock };
    const mentionEnv = await encryptRelayEnvelope(
      { body: mentionBody, signature: await peerKp.sign(mentionBody) },
      {
        room: roomId, from: peerHigh, id: 'env-lite-1', seq: 1, rosterVersion: 1, lane: 'primary',
        recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: localEncSig }],
        sign: peerKp.sign,
      },
    );
    await engine.handleRelayEnvelope(mentionEnv, 77);
    while (engine.incoming.size) await Bun.sleep(1);
    await engine.serial;
    expect(engine.liteUnread()).toEqual({ unread: 2, mentions: 1 });
    expect(fakeStorage.writes).toBe(writesBefore);
    expect(ackedCursors).toEqual([]);
    expect(relaySentPackets.some(p => p.body?.kind === 'receipt')).toBe(false);

    // Flushing via pagehide lands the IDB write, advances relay cursor, and sends the receipt!
    hideListeners.forEach(fn => fn());
    await engine.serial;
    expect(fakeStorage.writes).toBe(writesBefore + 1);
    expect(ackedCursors).toEqual([77]);
    expect(relaySentPackets.some(p => p.body?.kind === 'receipt' && p.body?.id === mentionBody.id)).toBe(true);
    const storedAfter = records.get(`messages:${local.id}:${roomId}`) as any[];
    expect(storedAfter.some(m => m.packet.body.id === mentionBody.id)).toBe(true);

    // Opening an outbox message temporarily opens WebRTC even when statusLive=true; receiving its receipt drops WebRTC again!
    await engine.send('hello outbox');
    await Bun.sleep(10);
    expect(engine.peers.size).toBe(1);
    const outboxId = engine.outbox[0].packet.body.id;
    const recBody = { kind: 'receipt', roomId, id: outboxId, deviceId: peerHigh };
    const recEnv = await encryptRelayEnvelope(
      { body: recBody, signature: await peerKp.sign(recBody) },
      {
        room: roomId, from: peerHigh, id: 'env-lite-rec', seq: 2, rosterVersion: 1, lane: 'primary',
        recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: localEncSig }],
        sign: peerKp.sign,
      },
    );
    await engine.handleRelayEnvelope(recEnv, 78);
    while (engine.incoming.size) await Bun.sleep(1);
    await engine.serial;
    await Bun.sleep(80);
    expect(engine.peers.size).toBe(0);

    // Peer pulling files over relay temporarily opens WebRTC while serving, then drops WebRTC once file-done sends.
    const wantEnv = await encryptRelayEnvelope(
      { kind: 'file-want', roomId, sha256: sha, offset: 0 },
      {
        room: roomId, from: peerHigh, id: 'env-lite-want', seq: 3, rosterVersion: 1, lane: 'file',
        recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: localEncSig }],
        sign: peerKp.sign,
      },
    );
    await engine.handleRelayEnvelope(wantEnv, 79);
    expect(engine.peers.size).toBe(1);
    await Bun.sleep(90);
    expect(relaySentPackets.some(p => p.kind === 'file-done' && p.sha256 === sha)).toBe(true);
    expect(engine.peers.size).toBe(0);

    // When statusLive becomes false (service without status:true), WebRTC stays open without sending history-have probes or object URLs.
    statusLiveFlag = false;
    await engine.update(baseStatus);
    expect(engine.peers.size).toBe(1);
    const peer = engine.peers.get(peerHigh);
    peer.channel.readyState = 'open';
    peer.channel.onopen?.();
    expect(peer.channel.sent.map((t: string) => JSON.parse(t)).some((p: any) => p.kind === 'history-have')).toBe(false);
    expect(engine.urls.size).toBe(0);
    expect(relaySentPackets.some(p => p.kind === 'history-have')).toBe(false);

    await engine.close();
  });

  test('C17: relay resends back off per message & target (5s -> 30s -> 5min) and computeRelayMeta caches wake metadata per message & recipient set', async () => {
    let clock = Date.now();
    const targetA = 'a'.repeat(64);
    const targetB = 'b'.repeat(64);
    const botMember = crypto.randomUUID();
    const { sign } = await import('./storage');
    const encA = await generateEncKeyPair(true);
    const encB = await generateEncKeyPair(true);
    const pubA = await exportRawPublicKey(encA.publicKey);
    const pubB = await exportRawPublicKey(encB.publicKey);
    const kpA = await keyPair();
    const kpB = await keyPair();
    const roster = await signRoster({
      v: 1, room: roomId, version: 1, prev: '', at: clock, host: local.id,
      devices: [
        { id: local.id, memberId: me, role: 'human', sign: local.publicKey, enc: local.encPublicKey, encVersion: 1, encSig: await signEncBinding(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 }) },
        { id: targetA, memberId: them, role: 'human', sign: kpA.publicKey, enc: pubA, encVersion: 1, encSig: await signEncBinding(kpA.sign, { room: roomId, deviceId: targetA, enc: pubA, encVersion: 1 }) },
        { id: targetB, memberId: botMember, role: 'agent', wakeable: true, sign: kpB.publicKey, enc: pubB, encVersion: 1, encSig: await signEncBinding(kpB.sign, { room: roomId, deviceId: targetB, enc: pubB, encVersion: 1 }) },
      ],
      removed: [],
    }, sign);

    const enqueued: Array<{ packet: any; recipients: string[]; wake?: string[] }> = [];
    const fakeRelay: any = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      currentFileInFlightBytes: 0,
      start() {},
      stop() {},
      enqueuePacket(packet: any, opts: any) {
        enqueued.push({ packet, recipients: opts.recipients.map((r: any) => r.id), wake: opts.wake });
        return crypto.randomUUID();
      },
    };
    const engine = new BrowserPeers(
      {} as never, roomId, local.id, 's1',
      () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {},
      () => clock,
      { createRelayClient: () => fakeRelay },
    ) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    engine.verifiedRoster = roster;
    engine.relayClient = fakeRelay;
    engine.status = {
      roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      members: [{ id: me, name: 'Alex' }, { id: them, name: 'Sam' }, { id: botMember, name: 'Bot', role: 'agent', operatorId: me }],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1 },
        { id: targetA, publicKey: kpA.publicKey, label: 'a', memberId: them, admittedAt: 1 },
        { id: targetB, publicKey: kpB.publicKey, label: 'b', memberId: botMember, admittedAt: 1, wakeable: true },
      ],
    };

    let metaCalls = 0;
    const origGetView = engine.getCachedRoomView.bind(engine);
    engine.getCachedRoomView = () => { metaCalls++; return origGetView(); };

    await engine.send('@Bot please check');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].recipients).toEqual([targetA, targetB]);
    expect(enqueued[0].wake).toEqual([targetB]);
    expect(metaCalls).toBe(1);

    // Before 5 s: nothing resent.
    clock += RELAY_RESEND_BACKOFF_MS[0] - 1;
    engine.flush();
    expect(enqueued).toHaveLength(1);

    // At 5 s: 1st resend fires; wake metadata is served from cache (metaCalls stays 1!).
    clock += 1;
    engine.flush();
    expect(enqueued).toHaveLength(2);
    expect(metaCalls).toBe(1);

    // Before +30 s: nothing resent.
    clock += RELAY_RESEND_BACKOFF_MS[1] - 1;
    engine.flush();
    expect(enqueued).toHaveLength(2);

    // At +30 s: 2nd resend fires; metaCalls STILL 1!
    clock += 1;
    engine.flush();
    expect(enqueued).toHaveLength(3);
    expect(metaCalls).toBe(1);

    // Before +5 min: nothing resent.
    clock += RELAY_RESEND_BACKOFF_MS[2] - 1;
    engine.flush();
    expect(enqueued).toHaveLength(3);

    // At +5 min: 3rd resend fires.
    clock += 1;
    engine.flush();
    expect(enqueued).toHaveLength(4);
    expect(metaCalls).toBe(1);
  });

  test('C18: maybePublishRoster caches verifyEncBinding and skips canonicalJson when devices and removed signatures are unchanged', async () => {
    let clock = Date.now();
    let published = 0;
    const api = { command: async (action: string) => { if (action === 'roster-publish') published++; return {}; } };
    const { sign } = await import('./storage');
    const localEncSig = await signEncBinding(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 });
    const remoteEnc = await generateEncKeyPair(true);
    const remoteEncPub = await exportRawPublicKey(remoteEnc.publicKey);
    const remoteEncSig = await signEncBinding(remote.sign, { room: roomId, deviceId: remote.id, enc: remoteEncPub, encVersion: 1 });

    const engine = new BrowserPeers(api as never, roomId, local.id, 's1', () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => clock) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();

    const makeHostStatus = () => ({
      roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      members: [{ id: me, name: 'Me' }, { id: them, name: 'Them' }],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, enc: local.encPublicKey, encVersion: 1, encSig: localEncSig },
        { id: remote.id, publicKey: remote.publicKey, label: 'them', memberId: them, admittedAt: 1, enc: remoteEncPub, encVersion: 1, encSig: remoteEncSig },
      ],
    });

    await engine.maybePublishRoster(makeHostStatus());
    expect(published).toBe(1);

    // Run once more with the verified roster in place to populate lastRosterCheck.
    clock += 3_000;
    await engine.maybePublishRoster(makeHostStatus());
    expect(published).toBe(1);

    const encBefore = engine.rosterCheckStats.encVerify;
    const canonicalBefore = engine.rosterCheckStats.canonicalCompare;
    clock += 3_000;
    await engine.maybePublishRoster(makeHostStatus());
    clock += 3_000;
    await engine.maybePublishRoster(makeHostStatus());
    expect(engine.rosterCheckStats.encVerify).toBe(encBefore);
    expect(engine.rosterCheckStats.canonicalCompare).toBe(canonicalBefore);
    expect(published).toBe(1);
  });
});

describe('BrowserPeers VFS Round-2 sync hardening (R2-B1, R2-B4, R2-M3, R2-M4)', () => {
  test('R2-B1 + R2-B4: unsolicited vfs-ops uses catchUpMode: false, solicited uses true, and rejected records never mark synced', async () => {
    let clock = 500_000;
    const acceptCalls: Array<{ catchUpMode?: boolean; records: number }> = [];
    let rejectNext = false;
    const stubVfs = {
      getFrontierHash: async () => 'a'.repeat(64),
      buildHave: async () => ({
        kind: 'vfs-have' as const,
        v: 1 as const,
        roomId,
        deviceId: local.id,
        frontierHash: 'a'.repeat(64),
        latestEpoch: 1,
        heads: {},
      }),
      handleHave: async () => ({ keyPackets: [], opsPages: [], scannedRecords: 640 }),
      acceptOps: async (pkt: { records: unknown[] }, _lookup: unknown, opts?: { catchUpMode?: boolean }) => {
        acceptCalls.push({ catchUpMode: opts?.catchUpMode, records: pkt.records.length });
        return {
          applied: 0,
          duplicates: 0,
          buffered: 0,
          rejected: rejectNext ? [{ cid: 'b'.repeat(64), code: 'VFS_NOT_FOUND', message: 'missing create' }] : [],
        };
      },
    };

    const peers = new BrowserPeers(
      {} as never, roomId, local.id, 'session', () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => clock,
      { vfs: stubVfs as any },
    ) as any;
    peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await peers.load();
    peers.status = status;
    const channel = fakeChannel();
    const peer = {
      pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} },
      session: 's',
      started: clock,
      sent: new Map(),
      resync: new Resync(),
    };
    peers.peers.set(remote.id, peer);
    peers.connectChannel(peer, remote.id, channel);
    const settle = async () => { while (peers.incoming.size) await Bun.sleep(1); await peers.serial; };

    // 1. Unsolicited `vfs-ops` (no prior outbound `vfs-have`) MUST pass `catchUpMode: false` and NOT mark synced!
    const opsPkt = {
      kind: 'vfs-ops',
      v: 1,
      roomId,
      deviceId: remote.id,
      records: [],
      more: false,
    };
    channel.onmessage!({ data: JSON.stringify(opsPkt) });
    await settle();
    expect(acceptCalls).toEqual([{ catchUpMode: false, records: 0 }]);
    expect(peers.vfsSyncTracker.getPeerState(remote.id)?.syncedFrontierHash).toBeUndefined();

    // 2. Solicited `vfs-ops` with rejected records MUST pass `catchUpMode: true` and STILL NOT mark synced (R2-B4)!
    await peers.syncVfsNow(remote.id);
    rejectNext = true;
    channel.onmessage!({ data: JSON.stringify(opsPkt) });
    await settle();
    expect(acceptCalls.at(-1)).toEqual({ catchUpMode: true, records: 0 });
    expect(peers.vfsSyncTracker.getPeerState(remote.id)?.syncedFrontierHash).toBeUndefined();

    // 3. Clean solicited `vfs-ops` with 0 rejections DOES mark synced!
    await peers.syncVfsNow(remote.id);
    rejectNext = false;
    channel.onmessage!({ data: JSON.stringify(opsPkt) });
    await settle();
    expect(acceptCalls.at(-1)).toEqual({ catchUpMode: true, records: 0 });
    expect(peers.vfsSyncTracker.getPeerState(remote.id)?.syncedFrontierHash).toBe('a'.repeat(64));

    // 4. R2-M3: Empty `handleHave` reply that scanned 640 records charges 20 scan units on vfsServeLimiter!
    const havePkt = {
      kind: 'vfs-have',
      v: 1,
      roomId,
      deviceId: remote.id,
      frontierHash: 'c'.repeat(64),
      latestEpoch: 1,
      heads: {},
    };
    await peers.serveVfsHave(remote.id, havePkt, peer);
    await peers.serveVfsHave(remote.id, havePkt, peer);
    await peers.serveVfsHave(remote.id, havePkt, peer);
    // 3 * (1 admit + 20 scan units) = 63 > 48 burst -> next admit MUST be rate-limited!
    expect(peers.vfsServeLimiter.admit(remote.id, 1)).toBe(false);
    await peers.close();
  });

  test('R2-M4: vfsSignerLookup rejects forged formerDevices publicKey hash mismatch and defaults missing role to agent', async () => {
    const honestFormer = await keyPair();
    const attackerKey = await keyPair();
    const revokedTarget = await keyPair();

    const peers = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await peers.load();
    peers.verifiedRoster = {
      body: {
        v: 1,
        room: roomId,
        version: 2,
        prev: '',
        at: 1000,
        host: local.id,
        devices: [],
        removed: [{ id: revokedTarget.id, at: 1000, revoked: true }],
      },
      signature: 'x'.repeat(88),
    };
    peers.status = {
      ...status,
      members: [], // intentionally missing member roles to verify least-privilege default
      formerDevices: [
        // Authentic non-revoked former device with NO role field
        { id: honestFormer.id, publicKey: honestFormer.publicKey, memberId: crypto.randomUUID(), retiredAt: 500 },
        // Forged revoked former device: id is revokedTarget.id, but publicKey belongs to attackerKey!
        { id: revokedTarget.id, publicKey: attackerKey.publicKey, memberId: crypto.randomUUID(), retiredAt: 500, revoked: true },
      ],
    };

    const lookup = peers.vfsSignerLookup(true);

    // Authentic former device resolves, and missing role defaults to least-privilege `'agent'` (NEVER `'human'`)!
    const okSigner = await lookup(honestFormer.id);
    expect(okSigner).toBeDefined();
    expect(okSigner!.signPublicKey).toBe(honestFormer.publicKey);
    expect(okSigner!.role).toBe('agent');
    expect(okSigner!.revoked).toBe(false);

    // Forged revoked former device MUST NOT trust mismatched publicKey/memberId!
    const forgedSigner = await lookup(revokedTarget.id);
    expect(forgedSigner).toBeDefined();
    expect(forgedSigner!.revoked).toBe(true);
    expect(forgedSigner!.signPublicKey).toBe('');
    expect(forgedSigner!.memberId).toBe('');
    expect(forgedSigner!.role).toBe('agent');

    await peers.close();
  });
});

describe('work thread message validation (send, live accept, history sync, storage)', () => {
  test('send signs threadId and surface when valid, omits them when absent, and rejects invalid shapes', async () => {
    const { engine } = await room();
    const taskId = crypto.randomUUID();
    await engine.send('plain room message');
    expect('threadId' in engine.messages[0].packet.body).toBe(false);
    expect('surface' in engine.messages[0].packet.body).toBe(false);

    await engine.send('in thread', undefined, [], { threadId: `task:${taskId}` });
    expect(engine.messages[1].packet.body.threadId).toBe(`task:${taskId}`);
    expect('surface' in engine.messages[1].packet.body).toBe(false);

    await engine.send('needs human input', undefined, [], { threadId: `task:${taskId}`, surface: 'needs-human' });
    expect(engine.messages[2].packet.body.threadId).toBe(`task:${taskId}`);
    expect(engine.messages[2].packet.body.surface).toBe('needs-human');

    await expect(engine.send('orphan surface', undefined, [], { surface: 'needs-human' })).rejects.toThrow();
    await expect(engine.send('bad thread', undefined, [], { threadId: 'task:not-a-uuid' })).rejects.toThrow();
    await expect(engine.send('bad surface', undefined, [], { threadId: `task:${taskId}`, surface: 'BAD' })).rejects.toThrow();
  });

  test('live accept and history sync validate threadId, surface, and refuse self-threads', async () => {
    const { engine, channel, settle, deliver } = await room();
    const taskId = crypto.randomUUID();
    const okBody = {
      kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them,
      text: 'thread reply', at: Date.now(), threadId: `task:${taskId}`, surface: 'outcome',
    };
    deliver({ body: okBody, signature: await remote.sign(okBody) });
    await settle();
    expect(engine.messages).toHaveLength(1);
    expect(engine.messages[0].packet.body.threadId).toBe(`task:${taskId}`);
    expect(engine.messages[0].packet.body.surface).toBe('outcome');
    expect(receipts(channel)).toEqual([okBody.id]);

    const selfId = crypto.randomUUID();
    const invalidBodies = [
      // surface without threadId
      { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: 'bad 1', at: Date.now(), surface: 'needs-human' },
      // self-thread message:<ownId>
      { kind: 'message', roomId, id: selfId, deviceId: remote.id, memberId: them, text: 'bad 2', at: Date.now(), threadId: `message:${selfId}` },
      // malformed known kind
      { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: 'bad 3', at: Date.now(), threadId: 'task:bad' },
      // invalid surface
      { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: 'bad 4', at: Date.now(), threadId: `task:${taskId}`, surface: 'UPPER' },
    ];
    for (const bad of invalidBodies) {
      deliver({ body: bad, signature: await remote.sign(bad) });
    }
    await settle();
    expect(engine.messages).toHaveLength(1);

    // Same invalid packets via history sync are dropped, valid unknown kind passes
    const unknownOkBody = {
      kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them,
      text: 'future anchor', at: Date.now() + 10, threadId: 'file:doc-42',
    };
    const entries = await Promise.all([...invalidBodies, unknownOkBody].map(async body => ({ body, signature: await remote.sign(body) })));
    deliver({ kind: 'history', roomId, entries, more: false });
    await settle();
    expect(engine.messages).toHaveLength(2);
    expect(engine.messages[1].packet.body.threadId).toBe('file:doc-42');
  });
});

describe('direct files in the room engine (docs/flows/direct-files.md)', () => {
  const sinkOf = () => {
    const sink = { writes: 0, commits: 0, closed: false, aborted: false,
      async write() { sink.writes++; }, async commit() { sink.commits++; }, async close() { sink.closed = true; }, async abort() { sink.aborted = true; },
      async file() { return new Blob([]); } };
    return sink;
  };
  const offered = async (size = 1000) => {
    const source = new Blob([crypto.getRandomValues(new Uint8Array(1000)), new Uint8Array(size - 1000)]);
    return { ...await prepareOffer(source, 'footage.bin'), source };
  };
  const offerFrom = async (offer: unknown) => {
    const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text: 'Offered footage.bin', at: Date.now(), offers: [offer] };
    return { body, signature: await remote.sign(body) };
  };

  test('deleting the message that offers a file stops sharing it', async () => {
    const { engine } = await room();
    const { offer, manifest, source } = await offered();
    await engine.send('', undefined, [], undefined, [{ offer, manifest, source }]);
    const id = engine.messages.find((m: any) => m.packet.body.offers)!.packet.body.id;
    expect(engine.directBusy()).toBe(true);
    expect(engine.directState(offer.manifest).sharing).toEqual({ uploads: 0 });
    await engine.retract(id);
    expect(engine.directState(offer.manifest).sharing).toBeUndefined();
    expect(engine.directBusy()).toBe(false);
  });

  test('a download is cancelled and forgotten when its message is deleted', async () => {
    const { engine, deliver, settle } = await room();
    const { offer, manifest } = await offered();
    const message = await offerFrom(offer);
    deliver(message); await settle();
    engine.manifests.set(offer.manifest, manifest);
    const sink = sinkOf();
    engine.directDownload(offer, sink, { kind: 'private', name: `${offer.manifest}.part` });
    expect(engine.directBusy()).toBe(true);
    expect(engine.directState(offer.manifest).download).toBeDefined();
    const body = { kind: 'retract', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, at: Date.now(), target: message.body.id };
    deliver({ body, signature: await remote.sign(body) }); await settle();
    await Bun.sleep(5);
    expect(engine.messages.find((m: any) => m.packet.body.id === message.body.id).retracted).toBe(true);
    expect(engine.directState(offer.manifest).download).toBeUndefined();
    expect(engine.directBusy()).toBe(false);
    expect(sink.aborted).toBe(true);
    expect(engine.directPlaces.has(offer.manifest)).toBe(false);
  });

  test('closing the room commits the pieces written, and the next visit resumes from them', async () => {
    const { engine } = await room();
    const { offer, manifest } = await offered(3 * PIECE_SIZE);
    engine.manifests.set(offer.manifest, manifest);
    const sink = sinkOf();
    engine.directDownload(offer, sink, { kind: 'private', name: `${offer.manifest}.part` });
    // One piece verified and written, not yet at a checkpoint.
    const download = engine.direct.downloads.get(offer.manifest);
    download.pending.push(1); download.pendingBytes = PIECE_SIZE;
    await engine.close();
    expect(sink.commits).toBe(1);
    expect(sink.closed).toBe(true);
    const next = await room();
    expect(next.engine.directState(offer.manifest).download).toMatchObject({ state: 'resumable', received: PIECE_SIZE });
    await next.engine.directCancel(offer.manifest);
  });

  test('after a reload a finished download is still saved from where it was written', async () => {
    const { engine } = await room();
    const { offer, source } = await offered();
    expect(engine.directFile(offer.manifest)).toBeUndefined();
    const place = { kind: 'picked', handle: { name: 'footage.bin', getFile: async () => source } };
    engine.directPlaces.set(offer.manifest, { offer, place, bits: new Uint8Array([1]) });
    expect(engine.directState(offer.manifest).download.state).toBe('done');
    expect(await engine.directFile(offer.manifest)).toBe(source);
    // A file that is gone or cut short is an error, never an empty save.
    place.handle.getFile = async () => new Blob([]);
    await expect(engine.directFile(offer.manifest)).rejects.toThrow('no longer in this browser');
    engine.directPlaces.delete(offer.manifest);
  });
});
