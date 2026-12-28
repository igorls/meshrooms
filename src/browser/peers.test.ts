import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import type { BrowserApi } from './client';
import { BrowserSource } from './source';
import { BrowserPeers, PENDING_REACTION_TTL_MS, RELAY_RESEND_BACKOFF_MS, ROSTER_REFRESH_MS, WEBRTC_OFFER_BACKOFF_MS } from './peers';
import { ROSTER_STALE_MS, ROSTER_UNPROVEN_CATCH_UP_MS } from './roster-trust';
import { MAX_STORED_MESSAGES } from './history';
import {
  canonicalize, canonicalJson, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  encryptRelayEnvelope, rosterHead, type DeviceCapability, type RosterEntry, type SignedRoster,
} from './relay-crypto';
import { nextMemberJoins } from './roster-stamp';
import { signDelegatedEntry, signDeviceCapability, verifyDelegatedRosterEntry } from './roster-crypto';
import {
  CONNECT_TIMEOUT_MS, FILE_CHANNEL_LABEL, IncomingGate, MAX_PENDING_INCOMING, PACE_HIGH_WATER, PRIMARY_CHANNEL_LABEL, Resync, SYNC_REQUEST, UNHEALTHY_GRACE_MS,
} from './pacer';
import { MAX_LIVE_TASKS_PER_MEMBER, syncChunks, taskBody } from './board';
import { FenceError, claimFence, identity, sign as localSign } from './storage';
import { QUOTA_BURST, QuotaDrops } from './quota';
import { MAX_PENDING_PER_MEMBER, MAX_REACTION_KEYS_PER_MEMBER, REACTION_EMOJI, reactionSyncChunks, type ReactionPacket } from './reactions';
import { PIECE_SIZE, prepareOffer } from './direct';
import { signPeerHello, verifyPeerHello } from './peer-hello';
import { joinProof, parseJoinKey } from './join-proof';
import { desktopSync, saveDesktopSync } from './desktop-join';
import { encodeSecret, newSecret } from './pairing';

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
/** A key pair whose device id passes `test` (ids are hashes, so this only draws until one does). */
const keyPairWhere = async (test: (k: { id: string }) => boolean) => { for (;;) { const k = await keyPair(); if (test(k)) return k; } };
// Device ids are their keys' hashes (a record whose id is not is dropped), so these keys are picked by where they sort.
const low = await keyPairWhere(k => k.id < local.id), high = await keyPairWhere(k => k.id > local.id);
const high2 = await keyPairWhere(k => k.id > local.id && k.id !== high.id);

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
  engine.peers.set(remote.id, peer); engine.channelVerified(peer, remote.id, channel);
  const settle = async () => { while (engine.incoming.size) await Bun.sleep(1); await engine.serial; };
  const deliver = (packet: unknown) => channel.onmessage!({ data: JSON.stringify(packet) });
  return { engine, channel, settle, deliver, errors };
}
const messageFrom = async (text: string, at = Date.now()) => {
  const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: remote.id, memberId: them, text, at };
  return { body, signature: await remote.sign(body) };
};
/**
 * Stands in for both devices' hellos checking out (peer-hello.ts), for tests about what a connection carries after
 * them; the hello itself is tested in 'peer hello on a new WebRTC connection' below and in peer-hello.test.ts.
 */
const helloVerified = (peer: any) => { peer.hello.close(); peer.bound = true; peer.bindFiles?.(); peer.bindPrimary?.(); };
/** Opens a fake connection's primary and files channels, then stands in for its hellos (see helloVerified). */
const openVerified = (peer: any) => {
  for (const ch of peer.pc.channels) if (ch.label !== 'meshrooms-direct-v1') ch.readyState = 'open';
  helloVerified(peer);
};
const receipts = (channel: Fake) => channel.sent.map(t => JSON.parse(t)).filter(p => p.body?.kind === 'receipt').map(p => p.body.id);

beforeEach(() => { records.clear(); fakeStorage.writes = 0; fakeStorage.failWith = undefined; fakeStorage.failReads.clear(); });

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
    engine.flush(); engine.sendState(remote.id, engine.peers.get(remote.id));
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
    expect(engine.chips().some((chip: { messageId: string }) => chip.messageId === ids[1])).toBe(false);
    expect(shown()).toHaveLength(MAX_REACTION_KEYS_PER_MEMBER - REACTION_EMOJI.length);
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

  test('incoming reactions targeting a retracted stub stay hidden on the timeline and are never parked pending', async () => {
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
    expect(engine.chips()).toHaveLength(0);
    expect(engine.reactionOps).toHaveLength(2);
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
    engine.channelVerified(peerA, remote.id, openChannel);
    const boardsAfterConnect = () => openChannel.sent.map(t => JSON.parse(t)).filter(p => p.kind === 'board');
    expect(boardsAfterConnect()).toHaveLength(1);
    // A subsequent onopen firing on the same channel must be idempotent.
    openChannel.onopen?.();
    expect(boardsAfterConnect()).toHaveLength(1);

    // A channel connected in 'connecting' state whose peer gets replaced before onopen fires does nothing.
    const staleChannel = { ...fakeChannel(), readyState: 'connecting' };
    const peerStale = { pc: { close() {} }, session: 's2', started: Date.now(), sent: new Map(), resync: new Resync() };
    engine.peers.set(remote.id, peerStale);
    engine.channelVerified(peerStale, remote.id, staleChannel);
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

  const peerLow = low.id; // sorts < local.id (remote offers, we answer)
  const peerHigh = high.id; // sorts > local.id (we offer, remote answers)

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
      { id: peerHigh, publicKey: high.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high' },
    ],
    signals: [],
    iceServers: [{ urls: 'turn:turn.example:3478', username: '1000:room', credential: 'cred-1' }],
    ...overrides,
  });

  test('OPS-9: coordinator epoch change keeps open healthy peers alive while tearing down connecting peers', async () => {
    let clock = 1_000_000;
    const { engine } = await wanRoom({ now: () => clock });
    const devA = { id: peerHigh, publicKey: high.publicKey, label: 'open', memberId: them, admittedAt: 1, session: 's-open' };
    const devB = { id: high2.id, publicKey: high2.publicKey, label: 'connecting', memberId: them, admittedAt: 1, session: 's-conn' };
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
    openVerified(peerOpen);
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
    openVerified(peer);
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
    openVerified(peer2);
    peer2.channel.readyState = 'closed';
    await engine.update(makeStatus());
    expect(pc2.closed).toBe(true);
    expect(engine.peers.get(peerHigh)).not.toBe(peer2);

    // Zombie PC #2: connectionState === 'connected' while DataChannel never opens (and so never binds) -> dropped after grace!
    const peer3 = engine.peers.get(peerHigh);
    const pc3 = peer3.pc as FakePC;
    pc3.connectionState = 'connected';
    pc3.iceConnectionState = 'connected';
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
        { id: peerLow, publicKey: low.publicKey, label: 'low', memberId: them, admittedAt: 1, session: 'sess-low' },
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
    openVerified(peer);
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
    // Nothing but the hello goes out until it checks out.
    expect(filesCh.sent).toEqual([]);
    helloVerified(peer);
    // File capability announcement went out on 'files', and subsequent file-want goes over 'files' (not primary).
    expect(filesCh.sent.map(s => JSON.parse(s).kind)).toContain('files');
    primary.sent.length = 0;
    filesCh.sent.length = 0;
    filesCh.onmessage?.({ data: JSON.stringify({ kind: 'files', roomId, version: 1 }) });
    const imgRef = { id: crypto.randomUUID(), name: 'pic.png', type: 'image/png', size: 128, sha256: 'a'.repeat(64) };
    const pdfRef = { id: crypto.randomUUID(), name: 'doc.pdf', type: 'application/pdf', size: 512, sha256: 'b'.repeat(64) };
    // Deliver a message with one image and one PDF: only the image is auto-fetched!
    const msgBody = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: peerHigh, memberId: them, text: 'attachments', at: Date.now(), attachments: [imgRef, pdfRef] };
    primary.onmessage?.({ data: JSON.stringify({ body: msgBody, signature: await high.sign(msgBody) }) });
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
        { id: peerLow, publicKey: low.publicKey, label: 'low', memberId: them, admittedAt: 1, session: 'sess-low' },
      ],
      signals: [{ seq: 20, from: peerLow, session: 'sess-low', targetSession: 'local-session',
        description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:legacy1\r\na=mid:0\r\n' } }],
    }));
    const legacyPeer = engine.peers.get(peerLow);
    const legacyPc = legacyPeer.pc as FakePC;
    const legacyChan = mockChannel(PRIMARY_CHANNEL_LABEL, 'open');
    legacyPc.ondatachannel?.({ channel: legacyChan });
    helloVerified(legacyPeer);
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
        { id: peerHigh, publicKey: high.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high-2' },
      ],
    }));
    expect(engine.peers.has(peerHigh)).toBe(true);
    expect(signalsSent).toHaveLength(afterTimeout + 1);

    // Put back into backoff on sess-high-2, then verify coordinator epoch change clears backoff immediately.
    clock += CONNECT_TIMEOUT_MS + 1;
    await engine.update(makeStatus({
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerHigh, publicKey: high.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high-2' },
      ],
    }));
    expect(engine.peers.has(peerHigh)).toBe(false);
    clock += 1_000;
    await engine.update(makeStatus({
      epoch: 'e2',
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
        { id: peerHigh, publicKey: high.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'sess-high-2' },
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
    engine.peers.set(remote.id, peer); engine.channelVerified(peer, remote.id, channel);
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
      const peerLow = low.id;
      await engine.update({
        roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
        members: [{ id: me, name: 'Me' }, { id: them, name: 'Them' }],
        devices: [
          { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'local-session' },
          { id: peerLow, publicKey: low.publicKey, label: 'low', memberId: them, admittedAt: 1, session: 'sess-low' },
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
      expect(primary.closed).toBe(false);

      const filesCh = mk(FILE_CHANNEL_LABEL);
      pcRef.ondatachannel({ channel: filesCh });
      expect(filesCh.closed).toBe(false);
      // Both become the peer's channels once the connection's hello checks out.
      expect(peer.channel).toBeUndefined();
      expect(peer.fileChannel).toBeUndefined();
      helloVerified(peer);
      expect(peer.channel).toBe(primary);
      expect(peer.fileChannel).toBe(filesCh);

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
    const senderCap = await signDeviceCapability(remote.sign, { room: roomId, deviceId: remote.id, enc: senderEncPub, encVersion: 1, at: 1 });
    const rosterBody = {
      v: 1 as const,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: local.id,
      devices: [
        { id: local.id, memberId: me, role: 'human' as const, sign: local.publicKey, enc: local.encPublicKey, encVersion: 1, encSig: await signEncBinding(async v => { const { sign } = await import('./storage'); return sign(v); }, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 }) },
        { id: remote.id, memberId: them, role: 'human' as const, sign: remote.publicKey, enc: senderEncPub, encVersion: 1, encSig: senderEncSig, cap: senderCap },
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
    const senderCap = await signDeviceCapability(peerKp.sign, { room: roomId, deviceId: peerHigh, enc: senderEncPub, encVersion: 1, at: 1 });
    const { sign } = await import('./storage');
    const localEncSig = await signEncBinding(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 });
    const localCap = await signDeviceCapability(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1, at: 1 });
    const roster = await signRoster({
      v: 1, room: roomId, version: 1, prev: '', at: clock, host: local.id,
      // Admission times, as this release's host gives them (roster-stamp.ts, stampAdmissions): nothing to republish.
      devices: [
        { id: local.id, memberId: me, role: 'human', sign: local.publicKey, enc: local.encPublicKey, encVersion: 1, encSig: localEncSig, cap: localCap, admittedAt: 1 },
        { id: peerHigh, memberId: them, role: 'human', sign: peerKp.publicKey, enc: senderEncPub, encVersion: 1, encSig: senderEncSig, cap: senderCap, admittedAt: 1 },
      ],
      removed: [],
      memberJoins: [{ id: me, at: 1 }, { id: them, at: 1 }].sort((x, y) => (x.id < y.id ? -1 : 1)),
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
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, session: 'lite-sess', enc: local.encPublicKey, encVersion: 1, encSig: localEncSig, cap: localCap },
        { id: peerHigh, publicKey: peerKp.publicKey, label: 'high', memberId: them, admittedAt: 1, session: 'peer-sess', enc: senderEncPub, encVersion: 1, encSig: senderEncSig, cap: senderCap },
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
        recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: localEncSig, cap: localCap }],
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
        recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: localEncSig, cap: localCap }],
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
        recipients: [{ id: local.id, enc: local.encPublicKey, encVersion: 1, memberId: me, role: 'human', sign: local.publicKey, encSig: localEncSig, cap: localCap }],
        sign: peerKp.sign,
      },
    );
    await engine.handleRelayEnvelope(wantEnv, 79);
    await Bun.sleep(10);
    expect(engine.peers.size).toBe(1);
    await Bun.sleep(90);
    expect(relaySentPackets.some(p => p.kind === 'file-done' && p.sha256 === sha)).toBe(true);
    expect(engine.peers.size).toBe(0);

    // When statusLive becomes false (service without status:true), WebRTC stays open without sending history-have probes or object URLs.
    statusLiveFlag = false;
    await engine.update(baseStatus);
    expect(engine.peers.size).toBe(1);
    const peer = engine.peers.get(peerHigh);
    openVerified(peer);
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
        { id: local.id, memberId: me, role: 'human', sign: local.publicKey, enc: local.encPublicKey, encVersion: 1, encSig: await signEncBinding(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 }), cap: await signDeviceCapability(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1, at: 1 }) },
        { id: targetA, memberId: them, role: 'human', sign: kpA.publicKey, enc: pubA, encVersion: 1, encSig: await signEncBinding(kpA.sign, { room: roomId, deviceId: targetA, enc: pubA, encVersion: 1 }), cap: await signDeviceCapability(kpA.sign, { room: roomId, deviceId: targetA, enc: pubA, encVersion: 1, at: 1 }) },
        { id: targetB, memberId: botMember, role: 'agent', wakeable: true, sign: kpB.publicKey, enc: pubB, encVersion: 1, encSig: await signEncBinding(kpB.sign, { room: roomId, deviceId: targetB, enc: pubB, encVersion: 1 }), cap: await signDeviceCapability(kpB.sign, { room: roomId, deviceId: targetB, enc: pubB, encVersion: 1, at: 1 }) },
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
    // Answers as the room service does: with the roster it took.
    const api = { command: async (action: string, _room: string, payload: any) => { if (action === 'roster-publish') { published++; return { roster: payload.roster }; } return {}; } };
    const { sign } = await import('./storage');
    const localEncSig = await signEncBinding(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 });
    const localCap = await signDeviceCapability(sign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1, at: 1 });
    const remoteEnc = await generateEncKeyPair(true);
    const remoteEncPub = await exportRawPublicKey(remoteEnc.publicKey);
    const remoteEncSig = await signEncBinding(remote.sign, { room: roomId, deviceId: remote.id, enc: remoteEncPub, encVersion: 1 });
    const remoteCap = await signDeviceCapability(remote.sign, { room: roomId, deviceId: remote.id, enc: remoteEncPub, encVersion: 1, at: 1 });

    const engine = new BrowserPeers(api as never, roomId, local.id, 's1', () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => clock) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    fakeStorage.records.set(`room-created:${local.id}:${roomId}`, Date.now());
    await engine.load();

    const makeHostStatus = () => ({
      roomId, title: 'Room', epoch: 'e1', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      members: [{ id: me, name: 'Me' }, { id: them, name: 'Them' }],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'me', memberId: me, admittedAt: 1, enc: local.encPublicKey, encVersion: 1, encSig: localEncSig, cap: localCap },
        { id: remote.id, publicKey: remote.publicKey, label: 'them', memberId: them, admittedAt: 1, enc: remoteEncPub, encVersion: 1, encSig: remoteEncSig, cap: remoteCap },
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
    // Both devices have the workspace (roster-workspace.ts), as a verified roster says in a real room.
    peers.hasWorkspace = () => true;
    peers.workspacePeer = () => true;
    const channel = fakeChannel();
    const peer = {
      pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} },
      session: 's',
      started: clock,
      sent: new Map(),
      resync: new Resync(),
    };
    peers.peers.set(remote.id, peer);
    peers.channelVerified(peer, remote.id, channel);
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
    const serviceOnly = await keyPair();
    // R6: a former device the roster does not name as removed signs nothing, whatever the service's list says.
    const unnamedFormer = await keyPair();

    const peers = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await peers.load();
    // A roster is adopted only through roster-check.ts, which the former-signer lookup comes from: load it as that does.
    await peers.rosterCheck();
    peers.verifiedRoster = {
      body: {
        v: 1,
        room: roomId,
        version: 2,
        prev: '',
        at: 1000,
        host: local.id,
        devices: [],
        removed: [{ id: honestFormer.id, at: 500, revoked: false }, { id: revokedTarget.id, at: 1000, revoked: true }].sort((a, b) => a.id.localeCompare(b.id)),
      },
      signature: 'x'.repeat(88),
    };
    peers.status = {
      ...status,
      members: [], // intentionally missing member roles to verify least-privilege default
      formerDevices: [
        // Authentic non-revoked former device with NO role field
        { id: honestFormer.id, publicKey: honestFormer.publicKey, memberId: crypto.randomUUID(), retiredAt: 500 },
        // A device only the service calls former: the roster does not record it as removed (B2).
        { id: serviceOnly.id, publicKey: serviceOnly.publicKey, memberId: crypto.randomUUID(), retiredAt: 500 },
        // Forged revoked former device: id is revokedTarget.id, but publicKey belongs to attackerKey!
        { id: revokedTarget.id, publicKey: attackerKey.publicKey, memberId: crypto.randomUUID(), retiredAt: 500, revoked: true },
        { id: unnamedFormer.id, publicKey: unnamedFormer.publicKey, memberId: crypto.randomUUID(), role: 'human', retiredAt: 500 },
      ],
    };

    const lookup = peers.vfsSignerLookup(true);

    // Authentic former device resolves, and missing role defaults to least-privilege `'agent'` (NEVER `'human'`)!
    const okSigner = await lookup(honestFormer.id);
    expect(okSigner).toBeDefined();
    expect(okSigner!.signPublicKey).toBe(honestFormer.publicKey);
    expect(okSigner!.role).toBe('agent');
    expect(okSigner!.revoked).toBe(false);
    expect(await lookup(unnamedFormer.id)).toBeUndefined();

    // Forged revoked former device MUST NOT trust mismatched publicKey/memberId!
    const forgedSigner = await lookup(revokedTarget.id);
    expect(forgedSigner).toBeDefined();
    expect(forgedSigner!.revoked).toBe(true);
    expect(forgedSigner!.signPublicKey).toBe('');
    expect(forgedSigner!.memberId).toBe('');
    expect(forgedSigner!.role).toBe('agent');

    // B2: a device only the service lists as former, with a key that matches its id, signs nothing.
    expect(await lookup(serviceOnly.id)).toBeUndefined();
    expect(peers.signerFor(serviceOnly.id, 400, true)).toBeUndefined();
    expect(peers.signerFor(serviceOnly.id, 400, false)).toBeUndefined();
    // The roster's removed device signs what it signed up to its removal, over either path, and nothing after.
    expect(peers.signerFor(honestFormer.id, 400, true)?.publicKey).toBe(honestFormer.publicKey);
    expect(peers.signerFor(honestFormer.id, 400, false)?.publicKey).toBe(honestFormer.publicKey);
    expect(peers.signerFor(honestFormer.id, 501, true)).toBeUndefined();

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

/**
 * A new WebRTC connection carries nothing but the two devices' hellos until both check out (peer-hello.ts). The far
 * device is played here with the real hello code and its real key; this engine runs as in a browser over a fake
 * RTCPeerConnection whose descriptions carry DTLS fingerprints.
 */
describe('peer hello on a new WebRTC connection', () => {
  const OriginalPC = globalThis.RTCPeerConnection;
  type Ch = Fake & { label: string; close(): void; removeEventListener(): void };
  const channel = (label: string): Ch => ({ ...fakeChannel(), label, readyState: 'connecting', close() { this.readyState = 'closed'; }, removeEventListener() {} });
  const fp = (byte: string) => Array.from({ length: 32 }, () => byte).join(':');
  const sdp = (ufrag: string, fingerprint: string) =>
    `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 ${fingerprint}\r\na=mid:0\r\n`;
  const theirSdp = sdp('theirs', fp('BB'));
  /** Each connection gets new ICE credentials; the certificate stays the same, as a stack that keeps one would. */
  class HelloPC {
    connectionState = 'new'; iceConnectionState = 'new'; signalingState = 'stable'; iceGatheringState = 'complete';
    localDescription: { type: string; sdp: string; toJSON(): unknown } | null = null;
    remoteDescription: { type: string; sdp: string } | null = null;
    channels: Ch[] = []; closed = false;
    ondatachannel?: (ev: { channel: Ch }) => void;
    static made: HelloPC[] = [];
    readonly own = sdp(`mine${HelloPC.made.length + 1}`, fp('AA'));
    constructor() { HelloPC.made.push(this); }
    createDataChannel(label: string) { const ch = channel(label); this.channels.push(ch); return ch; }
    async createOffer() { return { type: 'offer', sdp: this.own }; }
    async createAnswer() { return { type: 'answer', sdp: this.own }; }
    async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = { ...d, toJSON: () => ({ type: d.type, sdp: d.sdp }) }; this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable'; }
    async setRemoteDescription(d: { type: string; sdp: string }) { this.remoteDescription = d; this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable'; }
    addEventListener() {} removeEventListener() {}
    close() { this.closed = true; this.connectionState = 'closed'; }
  }
  beforeEach(() => { HelloPC.made = []; (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = HelloPC; });
  afterEach(() => { (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = OriginalPC; });
  const helloStatus = (signals: unknown[] = [], far = remote) => ({
    ...status, epoch: 'e1', signals,
    devices: [{ ...status.devices[0], session: 'local-session' }, { ...status.devices[1], id: far.id, publicKey: far.publicKey, session: 'remote-session' }],
  });

  /**
   * Connects this engine to `remote`, whichever of the two offers (the lower id does), and opens both channels. The
   * description it gets for the far device is `theirs` (as the room service passed it on); the far device's own view
   * of this engine's description is `seenByThem`.
   */
  async function connected(options: { theirs?: string; seenByThem?: string; timeoutMs?: number } = {}) {
    const errors: string[] = [];
    const api = { command: async () => ({}) };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, message => errors.push(message)) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    if (options.timeoutMs) engine.peerHelloTimeoutMs = options.timeoutMs;
    engine.status = helloStatus();
    await engine.changeTask({ title: 'Shared once bound' });
    const theirs = options.theirs ?? theirSdp;
    let primary: Ch, files: Ch;
    if (local.id < remote.id) {
      await engine.update(helloStatus());
      await engine.update(helloStatus([{ seq: 1, from: remote.id, session: 'remote-session', targetSession: 'local-session', description: { type: 'answer', sdp: theirs } }]));
      const pc = HelloPC.made.at(-1)!;
      [primary, files] = pc.channels.filter(c => c.label !== 'meshrooms-direct-v1') as [Ch, Ch];
    } else {
      await engine.update(helloStatus([{ seq: 1, from: remote.id, session: 'remote-session', targetSession: 'local-session', description: { type: 'offer', sdp: theirs } }]));
      const pc = HelloPC.made.at(-1)!;
      primary = channel(PRIMARY_CHANNEL_LABEL); files = channel(FILE_CHANNEL_LABEL);
      pc.ondatachannel!({ channel: primary }); pc.ondatachannel!({ channel: files });
    }
    const pc = HelloPC.made.at(-1)!, peer = engine.peers.get(remote.id);
    pc.connectionState = 'connected'; pc.iceConnectionState = 'connected';
    for (const ch of [primary, files]) { ch.readyState = 'open'; ch.onopen?.(); }
    // The far device's hello, as it would sign it over what it saw.
    const helloFrom = async (signer = remote.sign, seenByThem = options.seenByThem ?? pc.localDescription!.sdp) =>
      JSON.stringify(await signPeerHello({ room: roomId, self: remote.id, selfSession: 'remote-session', peer: local.id, peerSession: 'local-session',
        localSdp: theirSdp, remoteSdp: seenByThem }, signer));
    const sentKinds = (ch: Ch) => ch.sent.map(t => JSON.parse(t)).map(p => p.kind ?? p.body?.kind);
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); };
    return { engine, pc, peer, primary, files, errors, helloFrom, sentKinds, until };
  }

  test('a matching hello binds the connection: the state goes out only after both hellos checked out', async () => {
    const c = await connected();
    await c.until(() => c.primary.sent.length > 0);
    expect(c.sentKinds(c.primary)).toEqual(['peer-hello']);
    expect(c.sentKinds(c.files)).toEqual([]);
    // What this engine signed checks out from the far device's side.
    const ours = JSON.parse(c.primary.sent[0]!);
    expect(await verifyPeerHello(ours, { room: roomId, self: remote.id, selfSession: 'remote-session', peer: local.id, peerSession: 'local-session',
      localSdp: theirSdp, remoteSdp: c.pc.localDescription!.sdp }, local.publicKey)).toEqual({ ok: true, roster: { v: 0, h: '', s: '' } });
    expect(c.peer.channel).toBeUndefined();
    c.primary.onmessage!({ data: await c.helloFrom() });
    await c.until(() => c.primary.sent.length > 1);
    expect(c.sentKinds(c.primary)).toEqual(['peer-hello', 'peer-ready']);
    expect(c.peer.channel).toBeUndefined();
    c.primary.onmessage!({ data: JSON.stringify({ kind: 'peer-ready' }) });
    expect(c.peer.bound).toBe(true);
    expect(c.peer.channel).toBe(c.primary);
    expect(c.peer.fileChannel).toBe(c.files);
    expect(c.sentKinds(c.primary)).toContain('board');
    expect(c.sentKinds(c.files)).toContain('files');
    // Once bound, the channel carries signed messages as before.
    c.primary.onmessage!({ data: JSON.stringify(await messageFrom('after the hello')) });
    await c.until(() => c.engine.messages.some((m: any) => m.packet.body.text === 'after the hello'));
    expect(c.engine.messages.map((m: any) => m.packet.body.text)).toContain('after the hello');
    expect(c.errors).toEqual([]);
  });

  test('a fingerprint swapped on either side drops the connection; nothing but the hello goes out and nothing that came in is processed', async () => {
    for (const side of ['ours', 'theirs'] as const) {
      // 'theirs': the description this engine got names another certificate. 'ours': the far device got a swapped one of ours.
      const c = await connected(side === 'theirs' ? { theirs: sdp('theirs', fp('EE')) } : { seenByThem: sdp('mine1', fp('EE')) });
      await c.until(() => c.primary.sent.length > 0);
      // Packets that come in ahead of the hello's outcome: one on the files channel, waiting for the hello.
      c.files.onmessage!({ data: JSON.stringify(await messageFrom(`early on files (${side})`)) });
      c.primary.onmessage!({ data: await c.helloFrom() });
      await c.until(() => c.pc.closed);
      expect(c.pc.closed).toBe(true);
      expect(c.engine.peers.has(remote.id)).toBe(false);
      expect(c.sentKinds(c.primary)).toEqual(['peer-hello']);
      expect(c.sentKinds(c.files)).toEqual([]);
      c.primary.onmessage!({ data: JSON.stringify(await messageFrom(`late on primary (${side})`)) });
      await Bun.sleep(20);
      expect(c.engine.messages).toHaveLength(0);
      expect(c.errors).toHaveLength(1);
      expect(c.errors[0]).toContain('fingerprint-mismatch');
      expect(c.errors[0]).toContain(remote.id.slice(0, 8));
    }
  });

  test('a hello signed by a key other than the device\'s drops the connection', async () => {
    const mallory = await keyPair();
    const c = await connected();
    await c.until(() => c.primary.sent.length > 0);
    c.primary.onmessage!({ data: await c.helloFrom(mallory.sign) });
    await c.until(() => c.pc.closed);
    expect(c.pc.closed).toBe(true);
    expect(c.sentKinds(c.primary)).toEqual(['peer-hello']);
    expect(c.errors[0]).toContain('bad-signature');
  });

  test('a hello replayed from an earlier connection drops the new one', async () => {
    const first = await connected();
    await first.until(() => first.primary.sent.length > 0);
    const replay = await first.helloFrom();
    await first.engine.close();
    HelloPC.made = [first.pc];
    // The next connection has new ICE credentials, even where the certificate stays the same.
    const next = await connected();
    await next.until(() => next.primary.sent.length > 0);
    next.primary.onmessage!({ data: replay });
    await next.until(() => next.pc.closed);
    expect(next.pc.closed).toBe(true);
    expect(next.errors[0]).toContain('ufrag-mismatch');
  });

  test('no hello within the timeout drops the connection', async () => {
    const c = await connected({ timeoutMs: 40 });
    await c.until(() => c.pc.closed);
    expect(c.pc.closed).toBe(true);
    expect(c.sentKinds(c.primary)).toEqual(['peer-hello']);
    expect(c.errors[0]).toContain('timeout');
  });

  test('packets ahead of the hello are not processed: on the primary channel they drop the connection; on the files channel they wait for it', async () => {
    const c = await connected();
    await c.until(() => c.primary.sent.length > 0);
    c.files.onmessage!({ data: JSON.stringify(await messageFrom('held on files')) });
    await Bun.sleep(20);
    expect(c.engine.messages).toHaveLength(0);
    c.primary.onmessage!({ data: await c.helloFrom() });
    c.primary.onmessage!({ data: JSON.stringify({ kind: 'peer-ready' }) });
    await c.until(() => c.engine.messages.length > 0);
    expect(c.engine.messages.map((m: any) => m.packet.body.text)).toEqual(['held on files']);

    const d = await connected();
    await d.until(() => d.primary.sent.length > 0);
    d.primary.onmessage!({ data: JSON.stringify(await messageFrom('before any hello')) });
    expect(d.pc.closed).toBe(true);
    await Bun.sleep(20);
    expect(d.engine.messages.map((m: any) => m.packet.body.text)).not.toContain('before any hello');
    expect(d.sentKinds(d.primary)).toEqual(['peer-hello']);
    expect(d.errors[0]).toContain('out-of-order');
  });

  /**
   * This engine made the offer, and its stack has the answer but does not show it yet: `setRemoteDescription` has not
   * settled, `remoteDescription` is unset and the signaling state is still `have-local-offer`, while the connection is
   * up and both channels open (a browser under load does this). `show` lets `setRemoteDescription` settle. The far
   * device's id sorts after this engine's, so that this engine is the one that offers.
   */
  async function openedBeforeTheAnswerShows(options: { timeoutMs?: number } = {}) {
    let far = await keyPair();
    while (far.id < local.id) far = await keyPair();
    const errors: string[] = [];
    const engine = new BrowserPeers({ command: async () => ({}) } as never, roomId, local.id, 'local-session', () => {}, message => errors.push(message)) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    if (options.timeoutMs) engine.peerHelloTimeoutMs = options.timeoutMs;
    engine.status = helloStatus([], far);
    await engine.update(helloStatus([], far));
    const pc = HelloPC.made.at(-1)!;
    let show!: () => void, asked = false;
    const shown = new Promise<void>(resolve => { show = resolve; });
    const apply = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = async d => { asked = true; await shown; await apply(d); };
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); };
    const answered = engine.update(helloStatus([{ seq: 1, from: far.id, session: 'remote-session', targetSession: 'local-session', description: { type: 'answer', sdp: theirSdp } }], far));
    await until(() => asked);
    const [primary, files] = pc.channels.filter(c => c.label !== 'meshrooms-direct-v1') as [Ch, Ch];
    pc.connectionState = 'connected'; pc.iceConnectionState = 'connected';
    for (const ch of [primary, files]) { ch.readyState = 'open'; ch.onopen?.(); }
    const helloFrom = async (signer = far.sign) =>
      JSON.stringify(await signPeerHello({ room: roomId, self: far.id, selfSession: 'remote-session', peer: local.id, peerSession: 'local-session',
        localSdp: theirSdp, remoteSdp: pc.localDescription!.sdp }, signer));
    const sentKinds = (ch: Ch) => ch.sent.map(t => JSON.parse(t)).map(p => p.kind ?? p.body?.kind);
    return { engine, pc, far, primary, files, errors, show, answered, helloFrom, sentKinds, until };
  }

  test('the offerer\'s channel opens before the answer shows on its connection: the hello waits for it, then binds', async () => {
    const c = await openedBeforeTheAnswerShows();
    expect(c.pc.remoteDescription).toBeNull();
    expect(c.pc.signalingState).toBe('have-local-offer');
    // The far device's hello is already in, and a packet on the files channel behind it.
    c.primary.onmessage!({ data: await c.helloFrom() });
    await Bun.sleep(60);
    // Nothing is signed or checked against half a connection, and the connection is kept.
    expect(c.primary.sent).toEqual([]);
    expect(c.files.sent).toEqual([]);
    expect(c.pc.closed).toBe(false);
    expect(c.engine.peers.has(c.far.id)).toBe(true);
    expect(c.errors).toEqual([]);
    c.show();
    await c.answered;
    await c.until(() => c.primary.sent.length > 1);
    expect(c.sentKinds(c.primary)).toEqual(['peer-hello', 'peer-ready']);
    // What this engine signed covers both descriptions, and checks out from the far device's side.
    expect((await verifyPeerHello(JSON.parse(c.primary.sent[0]!), { room: roomId, self: c.far.id, selfSession: 'remote-session', peer: local.id, peerSession: 'local-session',
      localSdp: theirSdp, remoteSdp: c.pc.localDescription!.sdp }, local.publicKey)).ok).toBe(true);
    const peer = c.engine.peers.get(c.far.id);
    expect(peer.bound).toBeFalsy();
    c.primary.onmessage!({ data: JSON.stringify({ kind: 'peer-ready' }) });
    expect(peer.bound).toBe(true);
    expect(peer.channel).toBe(c.primary);
    expect(c.pc.closed).toBe(false);
    expect(c.errors).toEqual([]);
    expect(c.engine.offerBackoff?.size ?? 0).toBe(0);
  });

  test('the answer shows late and the far device\'s hello is under another key, or never comes: the connection is still dropped', async () => {
    const mallory = await keyPair();
    const forged = await openedBeforeTheAnswerShows();
    forged.primary.onmessage!({ data: await forged.helloFrom(mallory.sign) });
    await Bun.sleep(30);
    expect(forged.pc.closed).toBe(false);
    forged.show();
    await forged.until(() => forged.pc.closed);
    expect(forged.pc.closed).toBe(true);
    expect(forged.engine.peers.has(forged.far.id)).toBe(false);
    expect(forged.sentKinds(forged.primary)).toEqual(['peer-hello']);
    expect(forged.sentKinds(forged.files)).toEqual([]);
    expect(forged.errors[0]).toContain('bad-signature');

    const silent = await openedBeforeTheAnswerShows({ timeoutMs: 150 });
    await Bun.sleep(40);
    silent.show();
    await silent.until(() => silent.pc.closed);
    expect(silent.pc.closed).toBe(true);
    expect(silent.sentKinds(silent.primary)).toEqual(['peer-hello']);
    expect(silent.errors[0]).toContain('timeout');
  });

  test('an answer that never shows drops the connection at the hello\'s deadline, with nothing sent', async () => {
    const c = await openedBeforeTheAnswerShows({ timeoutMs: 80 });
    c.primary.onmessage!({ data: await c.helloFrom() });
    c.files.onmessage!({ data: JSON.stringify(await messageFrom('held on files, never run')) });
    await c.until(() => c.pc.closed);
    expect(c.pc.closed).toBe(true);
    expect(c.engine.peers.has(c.far.id)).toBe(false);
    expect(c.primary.sent).toEqual([]);
    expect(c.files.sent).toEqual([]);
    expect(c.errors[0]).toContain('no-fingerprint');
    c.show();
    await c.answered;
    await Bun.sleep(30);
    expect(c.primary.sent).toEqual([]);
    expect(c.engine.messages).toHaveLength(0);
  });
});

describe('roster trust: once a roster is verified, the room service adds no device (roster-trust.ts)', () => {
  const OriginalPC = globalThis.RTCPeerConnection;
  /** Enough of a connection for this engine to offer one: what matters here is to whom it offers. */
  class StubPC {
    connectionState = 'new'; iceConnectionState = 'new'; signalingState = 'stable'; iceGatheringState = 'complete';
    localDescription: { type: string; sdp: string; toJSON(): unknown } | null = null; remoteDescription: unknown = null;
    createDataChannel(label: string) { return { ...fakeChannel(), label, readyState: 'connecting', close() {}, removeEventListener() {} }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:stub\r\na=fingerprint:sha-256 AA\r\n' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:stub\r\na=fingerprint:sha-256 AA\r\n' }; }
    async setLocalDescription(d: { type: string; sdp: string }) { this.localDescription = { ...d, toJSON: () => ({ ...d }) }; }
    async setRemoteDescription(d: unknown) { this.remoteDescription = d; }
    addEventListener() {} removeEventListener() {}
    close() { this.connectionState = 'closed'; }
  }
  beforeEach(() => { (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = StubPC; });
  afterEach(() => { (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = OriginalPC; });

  type Dev = { id: string; publicKey: string; sign: (v: unknown) => Promise<string>; enc: string; encVersion: number; encSig: string; cap: DeviceCapability };
  const withEnc = async (k: { id: string; publicKey: string; sign: (v: unknown) => Promise<string> }): Promise<Dev> => {
    const enc = await exportRawPublicKey((await generateEncKeyPair(true)).publicKey);
    return { ...k, enc, encVersion: 1, encSig: await signEncBinding(k.sign, { room: roomId, deviceId: k.id, enc, encVersion: 1 }),
      cap: await signDeviceCapability(k.sign, { room: roomId, deviceId: k.id, enc, encVersion: 1, at: 1 }) };
  };
  const self = async (): Promise<Dev> => ({ id: local.id, publicKey: local.publicKey, sign: localSign, enc: local.encPublicKey, encVersion: local.encVersion,
    encSig: await signEncBinding(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: local.encVersion }),
    cap: await signDeviceCapability(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: local.encVersion, at: 1 }) });
  const entryOf = (d: Dev, memberId: string): RosterEntry => ({ id: d.id, sign: d.publicKey, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap, memberId, role: 'human' });
  const admitted = (e: RosterEntry, at = 1): RosterEntry => ({ ...e, admittedAt: at });
  const recordOf = (d: Dev, memberId: string, session?: string) =>
    ({ id: d.id, publicKey: d.publicKey, label: 'd', memberId, admittedAt: 1, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap, ...(session ? { session } : {}) });
  const rosterBy = async (host: Dev, version: number, devices: RosterEntry[], options: { prev?: SignedRoster; removed?: { id: string; at: number; revoked: boolean }[]; at?: number } = {}) =>
    signRoster({ v: 1, room: roomId, version, prev: options.prev ? await hashRosterBody(options.prev.body) : '', at: options.at ?? Date.now(), host: host.id,
      devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed: options.removed ?? [],
      // The member record a host carries with admission times (roster-stamp.ts, nextMemberJoins).
      ...(devices.length && devices.every(d => d.admittedAt !== undefined) ? { memberJoins: nextMemberJoins(options.prev, devices).memberJoins } : {}) }, host.sign);
  const certify = async (by: Dev, subject: RosterEntry, roster: SignedRoster) =>
    ({ ...subject, cert: await signDelegatedEntry(by.sign, roomId, subject, by.id, { version: roster.body.version, hash: await hashRosterBody(roster.body) }) });
  /** A status where `them` owns the room (so this engine never publishes a roster itself) unless `ownerId` says otherwise. */
  const statusWith = (fields: Record<string, unknown>) => ({
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: them,
    members: [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }], ...fields,
  });
  async function engineWith(options: { hostPin?: string; chain?: (since: number) => unknown; delegate?: (payload: any) => unknown } = {}) {
    const errors: string[] = [];
    const calls: { action: string; payload: any }[] = [];
    const api = { command: async (action: string, _room: string, payload: any) => {
      calls.push({ action, payload });
      if (action === 'roster-chain') {
        if (!options.chain) throw Object.assign(new Error('Not found'), { status: 404 });
        return options.chain(payload.since);
      }
      // As the room service answers a roster it took.
      if (action === 'roster-publish') return { roster: payload.roster };
      if (action === 'roster-delegate' && options.delegate) return options.delegate(payload);
      return {};
    } };
    const codes: string[] = [];
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, (m: string, code?: string) => { errors.push(m); if (code) codes.push(code); },
      undefined, undefined, undefined, undefined, undefined, undefined, options.hostPin ? { hostPin: options.hostPin } : undefined) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); };
    return { engine, errors, codes, calls, until };
  }

  test('the desktop app this browser paired with, removed by another device: once the roster says so here, its pin goes and the next Add pairs anew', async () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } };
    const g = globalThis as { localStorage?: unknown };
    const had = 'localStorage' in g, real = g.localStorage;
    g.localStorage = storage;
    try {
      // This browser (me1) paired the desktop app (app), both this person's; the host's device (hostDev) signs the roster.
      const me1 = await self(), hostDev = await withEnc(high), app = await withEnc(high2), other = await withEnc(await keyPair());
      saveDesktopSync({ device: me1.id, key: encodeSecret(newSecret()), app: app.publicKey }, storage);
      const v1 = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, them), entryOf(app, me), entryOf(other, them)]);
      const { engine } = await engineWith();
      await engine.update(statusWith({ roster: v1, devices: [recordOf(me1, me), recordOf(hostDev, them, 's-host'), recordOf(app, me, 's-app'), recordOf(other, them, 's-other')] }));
      expect(desktopSync(storage)?.app).toBe(app.publicKey);
      // Another device removed: the pin stays.
      const v2 = await rosterBy(hostDev, 2, [entryOf(me1, me), entryOf(hostDev, them), entryOf(app, me)], { prev: v1, removed: [{ id: other.id, at: Date.now(), revoked: true }] });
      await engine.update(statusWith({ roster: v2, devices: [recordOf(me1, me), recordOf(hostDev, them, 's-host'), recordOf(app, me, 's-app')] }));
      expect(desktopSync(storage)?.app).toBe(app.publicKey);
      // The app removed on the host's device: once this device takes that roster, the sync key and the pin are gone, so
      // Add to desktop app finds no pairing and starts a new one (desktop-room-add.ts: needs-key, the pair-again dialog).
      const v3 = await rosterBy(hostDev, 3, [entryOf(me1, me), entryOf(hostDev, them)], { prev: v2, removed: [{ id: other.id, at: Date.now(), revoked: true }, { id: app.id, at: Date.now(), revoked: true }] });
      await engine.update(statusWith({ roster: v3, devices: [recordOf(me1, me), recordOf(hostDev, them, 's-host')] }));
      expect(engine.verifiedRoster?.body.version).toBe(3);
      expect(desktopSync(storage)).toBeUndefined();
      expect(kept.size).toBe(0);
      await engine.close();
    } finally {
      if (had) g.localStorage = real; else delete g.localStorage;
    }
  });

  test('a status prepared after the engine stopped carries none of the trust the service put in it', async () => {
    const me1 = await self(), host = await withEnc(high);
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const { engine } = await engineWith();
    engine.stop();
    const planted = { unconfirmed: ['x'], attestedRequests: ['r-1'], ownDevices: [host.id], relink: true, host: host.id };
    const prepared = await engine.prepareStatus(statusWith({ roster, devices: [recordOf(me1, me), recordOf(host, them, 's-host')], trust: planted }));
    expect(prepared.trust).toBeUndefined();
    expect(prepared.devices.map((d: { id: string }) => d.id).sort()).toEqual([me1.id, host.id].sort());
    await engine.close();
  });

  test('a ghost the service lists beside the roster gets no connection, no relay copy and no document traffic', async () => {
    const me1 = await self(), host = await withEnc(high), ghost = await withEnc(high2);
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const { engine, errors } = await engineWith();
    await engine.update(statusWith({ roster, devices: [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(ghost, them, 's-ghost')] }));
    expect(engine.verifiedRoster).toEqual(roster);
    expect(engine.peers.has(host.id)).toBe(true);
    expect(engine.peers.has(ghost.id)).toBe(false);
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id)).toEqual([host.id]);
    expect(engine.isVfsPeerAuthorized(ghost.id, true)).toBe(false);
    expect(engine.isVfsPeerAuthorized(ghost.id, false)).toBe(false);
    expect(engine.status.trust).toMatchObject({ unconfirmed: [ghost.id] });
    expect(engine.status.trust.waiting).toBeUndefined();
    // Nothing it signs is taken: no signer for it.
    expect(engine.signerFor(ghost.id, Date.now(), false)).toBeUndefined();
    expect(engine.signerFor(ghost.id, Date.now(), true)).toBeUndefined();
    expect(engine.signerFor(host.id, Date.now(), false)).toMatchObject({ publicKey: host.publicKey, memberId: them });
    expect(errors).toEqual([]);
    await engine.close();
  });

  test('vote attribution: a decision or vote counts for the member the verified roster binds its signing device to; one claiming another member is refused, never re-attributed, whatever the room service lists', async () => {
    const { castVote, foldDecisions, openDecision } = await import('./decisions');
    const me1 = await self(), alex = await withEnc(high), ghost = crypto.randomUUID();
    const roster = await rosterBy(alex, 1, [entryOf(me1, me), entryOf(alex, them)]);
    const { engine } = await engineWith();
    // The room service lists Alex's device under another member: that is never whom its votes count for.
    await engine.update(statusWith({ roster, devices: [recordOf(me1, me), recordOf(alex, ghost, 's-alex')],
      members: [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: ghost, name: 'Ghost', role: 'human' }] }));
    expect(engine.verifiedRoster).toEqual(roster);
    const signed = async (body: object) => ({ body, signature: await alex.sign(body) });
    const room = { ownerId: them, members: [{ id: me }, { id: them }, { id: ghost }] };
    const genuine = openDecision({ roomId, deviceId: alex.id, memberId: them, question: 'Ship it?', options: ['Yes', 'No'] });
    const asGhost = openDecision({ roomId, deviceId: alex.id, memberId: ghost, question: 'Ghost’s?', options: ['Yes', 'No'] });
    const open = foldDecisions([genuine], room)[0]!;
    const vote = castVote({ roomId, deviceId: alex.id, memberId: them }, open, 'o1');
    const asMe = castVote({ roomId, deviceId: alex.id, memberId: me }, open, 'o2'), asGhostVote = castVote({ roomId, deviceId: alex.id, memberId: ghost }, open, 'o2');
    const ops = [await signed(genuine), await signed(asGhost), await signed(asMe), await signed(asGhostVote), await signed(vote)];
    // Over WebRTC as over the relay.
    await engine.acceptDecisions({ kind: 'decisions', roomId, ops }, false, alex.id);
    await engine.acceptDecisions({ kind: 'decisions', roomId, ops }, true, alex.id);
    expect(engine.decisionOps.map((p: { body: { kind: string; id: string; memberId: string } }) => [p.body.kind, p.body.id, p.body.memberId]))
      .toEqual([['decision', genuine.id, them], ['vote', vote.id, them]]);
    expect(foldDecisions(engine.decisionOps.map((p: { body: never }) => p.body), room).find(d => d.id === genuine.decisionId)?.votes.map(v => v.memberId)).toEqual([them]);
    await engine.close();
  });

  test('a roster its host has not renewed for a while holds the device: it signs nothing (a send is refused) until a newer roster verifies', async () => {
    const me1 = await self(), host = await withEnc(high);
    const old = Date.now() - ROSTER_STALE_MS - 60_000;
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)], { at: old });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const { engine, errors } = await engineWith();
    const enqueued: { packet: any; recipients: string[] }[] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(packet: any, opts: any) { enqueued.push({ packet, recipients: opts.recipients.map((r: RosterEntry) => r.id) }); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.verifiedRoster).toEqual(v1);
    // Stale: said once, marked in the status, and nothing goes over the relay.
    expect(engine.status.trust.stale).toBe(true);
    expect(errors.filter(e => e.includes('has not been renewed')).length).toBe(1);
    expect(engine.relayRecipients()).toEqual([]);
    // Held, it signs nothing: a message it signed now could follow a device list the host already replaced.
    await expect(engine.send('while the host is away')).rejects.toMatchObject({ code: 'room-held' });
    engine.flush();
    expect(enqueued.filter(e => e.packet?.body?.kind === 'message')).toEqual([]);
    expect(engine.messages.some((m: any) => m.packet.body.text === 'while the host is away')).toBe(false);
    // The host renews the roster: the device sends again.
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1 });
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.status.trust.stale).toBeUndefined();
    await engine.send('while the host is away');
    engine.flush();
    const sent = enqueued.filter(e => e.packet?.body?.kind === 'message' && e.packet.body.text === 'while the host is away');
    expect(sent.length).toBe(1);
    expect(sent[0]!.recipients).toEqual([host.id]);
    await engine.close();
  });

  test('needing a room link, or presented another host, this device records no admission and speaks for no member', async () => {
    const me1 = await self(), host = await withEnc(high), phone = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    for (const past of [{ rosterRelink: true }, { rosterHostChanged: { anchored: host.id, served: 'c'.repeat(64) } }]) {
      const { engine } = await engineWith();
      await engine.update(statusWith({ roster: v1, devices }));
      expect(engine.ownMember()).toBe(me);
      Object.assign(engine, past);
      expect(engine.rosterHeld()).toBe(true);
      // No member to sign a statement for a desktop app or a typed code as, and no vouch to certify from.
      expect(engine.ownMember()).toBeUndefined();
      await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, bound: true });
      expect(engine.vouches).toEqual([]);
      await engine.close();
    }
  });

  test('while its roster is held this device records no admission and speaks for no member; a renewed roster lifts that', async () => {
    const me1 = await self(), host = await withEnc(high), phone = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)], { at: Date.now() - ROSTER_STALE_MS - 60_000 });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const { engine } = await engineWith();
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.status.trust.stale).toBe(true);
    // A phone whose key this device checked: not vouched for, and no member to sign a statement as.
    expect(engine.ownMember()).toBeUndefined();
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, bound: true });
    expect(engine.vouches).toEqual([]);
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1 });
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.ownMember()).toBe(me);
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, bound: true });
    expect(engine.vouches.map((v: any) => v.device?.id)).toEqual([phone.id]);
    await engine.close();
  });

  test('N1: held while stale, no direct connection is offered, kept or answered, and nothing goes out on any transport', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    // v1 lists `gone`; the host's next roster removed it, and the room service withholds that one. v1 is past the window.
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)], { at: Date.now() - ROSTER_STALE_MS - 60_000 });
    const { engine } = await engineWith();
    const enqueued: unknown[] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(packet: unknown) { enqueued.push(packet); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;
    const devices = [recordOf(me1, me), recordOf(host, them), recordOf(gone, them, 's-gone')];
    const offer = { from: gone.id, session: 's-gone', description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:x\r\na=fingerprint:sha-256 BB\r\n' } };
    await engine.update(statusWith({ hostOnline: false, roster: v1, devices, signals: [offer] }));
    expect(engine.status.trust.stale).toBe(true);
    expect(engine.relayRecipients()).toEqual([]);
    // No connection to the removed device (offered by this device, or answered), nor to anyone.
    expect(engine.peers.size).toBe(0);
    await expect(engine.send('held')).rejects.toMatchObject({ code: 'room-held' });
    engine.flush();
    expect(enqueued).toEqual([]);
    await engine.close();
  });

  test('withheld removal: a device the roster lists claims a newer roster in its signed relay envelope; the room service supplies the chain, and the removal takes effect', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)]);
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    const { engine, calls, until } = await engineWith({ chain: since => ({ steps: since === 1 ? [{ roster: v2 }] : [], complete: true }) });
    const acked: number[] = [];
    engine.relayClient = { isConnected: () => false, ackCursor: (c: number) => acked.push(c), stop() {} };
    // The service keeps serving v1 and lists `gone` with a session.
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.peers.has(gone.id)).toBe(true);
    // The host's device (informed) sends anything over the relay: its envelope names v2 by version and hash.
    const envelope = await encryptRelayEnvelope({ kind: 'some-later-kind' }, {
      room: roomId, from: host.id, id: 'env-informed', seq: 1, rosterVersion: 2, rosterHash: await hashRosterBody(v2.body), rosterHead: v2.head,
      lane: 'primary', recipients: [entryOf(me1, me)], sign: host.sign,
    });
    await engine.handleRelayEnvelope(envelope, 7);
    // Held until the chain to v2 verifies: the envelope is not taken, nor acknowledged.
    expect(acked).toEqual([]);
    await until(() => engine.verifiedRoster?.body.version === 2);
    expect(engine.verifiedRoster.signature).toBe(v2.signature);
    expect(calls.filter(c => c.action === 'roster-chain').map(c => c.payload)).toEqual([{ since: 1 }]);
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id)).toEqual([host.id]);
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.peers.has(gone.id)).toBe(false);
    expect(engine.status.trust.behind).toBeUndefined();
    await engine.close();
  });

  test('withheld removal: a device the roster lists says so in its signed hello; the room service withholds the chain too, so this device stays behind and holds everything', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)]);
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    const { engine, errors, until } = await engineWith();
    const enqueued: unknown[] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(packet: unknown) { enqueued.push(packet); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.peers.has(host.id)).toBe(true);
    // The host's hello (peer-hello.ts) reports what it holds; a claim from a device the roster does not list counts for nothing.
    await engine.noteClaim(crypto.randomUUID().replace(/-/g, '').padEnd(64, '0'), { v: 2, h: await hashRosterBody(v2.body), s: v2.head });
    expect(engine.rosterBehind).toBeUndefined();
    await engine.noteClaim(host.id, { v: 2, h: await hashRosterBody(v2.body), s: v2.head });
    await until(() => !!engine.rosterBehind?.failed);
    // The service would not send the rosters in between: held on every transport, and the page is told.
    enqueued.length = 0;
    expect(engine.peers.size).toBe(0);
    expect(engine.relayRecipients()).toEqual([]);
    await expect(engine.send('while behind')).rejects.toMatchObject({ code: 'room-held' });
    engine.flush();
    expect(enqueued).toEqual([]);
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.peers.size).toBe(0);
    expect(engine.status.trust.behind).toBe(true);
    expect(errors.some(e => e.includes('holds room roster version 2, newer than'))).toBe(true);
    // The service serves v2 at last: caught up, the hold ends, and what it sends now goes out (to the host's device only).
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.verifiedRoster.signature).toBe(v2.signature);
    expect(engine.status.trust.behind).toBeUndefined();
    await engine.send('while behind');
    engine.flush();
    expect(enqueued.some((p: any) => p?.body?.text === 'while behind')).toBe(true);
    expect(engine.peers.has(gone.id)).toBe(false);
    await engine.close();
  });

  test('L1: held while the catch-up still runs (the soft hold), nothing leaves on any channel to any device, whatever sends it; once the chain verifies, the hold ends', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)]);
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    // The room service stalls `roster-chain` until released.
    let release: (answer: unknown) => void = () => {};
    const { engine, until } = await engineWith({ chain: () => new Promise(resolve => { release = resolve; }) });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
    await engine.update(statusWith({ roster: v1, devices }));
    // `gone` has an open, hello-verified channel (as before the removal), and the connection's other channels.
    const made = engine.peers.get(gone.id);
    engine.dropPeer(gone.id, made);
    const channel = fakeChannel(), direct = fakeChannel(), live = fakeChannel();
    const peer: any = { pc: { close() {} }, session: 's-gone', started: Date.now(), sent: new Map(), resync: new Resync(), bound: true };
    engine.peers.set(gone.id, peer);
    engine.channelVerified(peer, gone.id, channel);
    peer.directChannel = engine.gated(direct);
    peer.canvasLiveChannel = engine.gated(live);
    await engine.noteClaim(host.id, { v: 2, h: await hashRosterBody(v2.body), s: v2.head });
    await until(() => !!engine.rosterBehind?.running);
    expect(engine.rosterHeld()).toBe(true);
    expect(engine.rosterHeldHard()).toBe(false);
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.peers.has(gone.id)).toBe(true);
    channel.sent.length = 0;
    // A task (broadcastPacket), a message (flush), the room's other packets: none is signed, and none goes out on any channel.
    await expect(engine.changeTask({ title: 'Plan for after the removal' })).rejects.toMatchObject({ code: 'room-held' });
    await expect(engine.send('while behind')).rejects.toMatchObject({ code: 'room-held' });
    engine.flush();
    expect(() => peer.channel.send('{}')).toThrow();
    expect(() => direct.send('x')).toThrow();
    expect(() => live.send('x')).toThrow();
    expect(channel.sent).toEqual([]);
    expect(direct.sent).toEqual([]);
    expect(live.sent).toEqual([]);
    // The service sends the chain: caught up to v2, the hold ends, and the removed device gets nothing more.
    release({ steps: [{ roster: v2 }], complete: true });
    await until(() => engine.verifiedRoster?.body.version === 2);
    expect(engine.rosterHeld()).toBe(false);
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.peers.has(gone.id)).toBe(false);
    await engine.close();
  });

  test('a held author signs and sends nothing, messages and room state alike: stale, behind a proven claim, or with its rosters lost', async () => {
    const me1 = await self(), host = await withEnc(high);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1 });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const { engine, until } = await engineWith({ chain: () => new Promise(() => {}) });
    const enqueued: unknown[] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(packet: unknown) { enqueued.push(packet); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;
    await engine.update(statusWith({ roster: v1, devices }));
    await engine.send('before the hold');
    const target = engine.messages.at(-1).packet.body.id;
    const signed = () => [engine.messages.length, engine.ops.length, engine.decisionOps.length, engine.reactionOps.length, engine.retractOps.length, engine.curationOps.length];
    const refusesAll = async () => {
      const before = signed();
      enqueued.length = 0;
      for (const write of [
        () => engine.send('while held'),
        () => engine.changeTask({ title: 'while held' }),
        () => engine.openDecision({ question: 'While held?', options: ['A', 'B'] }),
        () => engine.react(target, '👍'),
        () => engine.retract(target),
        () => engine.assignTopic('message', target, 'team/held'),
      ]) await expect(write()).rejects.toMatchObject({ code: 'room-held' });
      engine.flush();
      expect(signed()).toEqual(before);
      expect(enqueued).toEqual([]);
    };
    // Stale: its host has not renewed the roster within the window.
    const realNow = engine.now;
    engine.now = () => Date.now() + ROSTER_STALE_MS + 60_000;
    expect(engine.rosterHeld()).toBe(true);
    await refusesAll();
    engine.now = realNow;
    // Behind: the host's device proves it holds a newer roster, which the service has not served yet.
    await engine.noteClaim(host.id, { v: 2, h: await hashRosterBody(v2.body), s: v2.head });
    await until(() => !!engine.rosterBehind);
    await refusesAll();
    // Lost: the rosters this device kept cannot be read, and it has verified none since.
    engine.rosterBehind = undefined;
    engine.verifiedRoster = undefined;
    engine.rosterLost = true;
    await refusesAll();
    await engine.close();
  });

  test('a device holding only an anchor (a roster from a host on an older release) has no boundary data: it serves no room state and signs for members only', async () => {
    const me1 = await self(), host = await withEnc(high), other = await withEnc(high2);
    // A second device of the other member has no capability statement: the roster anchors the chain and trusts nobody.
    const v1 = await rosterBy(host, 1, [admitted(entryOf(me1, me), 1000), admitted(entryOf(host, them), 500), admitted({ ...entryOf(other, them), cap: undefined }, 2000)]);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(other, them, 's-other')];
    const { engine } = await engineWith();
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.rosterAnchor).toEqual(v1);
    expect(engine.verifiedRoster).toBeUndefined();
    expect(engine.serveOptions().rosterRequired).toBe(true);
    await engine.changeTask({ title: 'on the anchor' });
    const signed = engine.ops.at(-1).body;
    expect(signed.visibility).toBe('members');
    expect(signed.audienceRoster).toBeUndefined();
    const { stateFor } = await import('./state-boundary');
    const held = { messages: [], tasks: engine.ops, decisions: [], reactions: [], retractions: [], curation: [] };
    for (const requester of [host.id, other.id]) {
      expect(stateFor(held, requester, engine.status, me, engine.verifiedRoster, engine.serveOptions()).tasks).toEqual([]);
    }
    await engine.close();
  });

  test('L3: a newer roster that verifies but is dated two days past this device\'s clock (set two days back) holds the device until a roster is accepted; one that does not verify holds nothing', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    const day = 86_400_000, clock = Date.now() - 2 * day;
    // The host's v1 from two days ago (by the host's clock), which this device still holds; its v2 removed `gone` today.
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)], { at: clock });
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    const { engine, errors } = await engineWith();
    const enqueued: any[] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(packet: unknown) { enqueued.push(packet); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
    // This device's clock reads two days back: v1 looks fresh to it.
    engine.now = () => clock + 60_000;
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.verifiedRoster).toEqual(v1);
    expect(engine.rosterHeld()).toBe(false);
    const judgedAt = Date.now;
    const atDeviceClock = async (roster: SignedRoster) => {
      Date.now = () => clock + 60_000;
      try { await engine.update(statusWith({ roster, devices })); } finally { Date.now = judgedAt; }
    };
    // A roster dated ahead that does not verify (signed by a device that is not the host) holds nothing.
    await atDeviceClock(await rosterBy(await withEnc(low), 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1 }));
    expect(engine.verifiedRoster).toEqual(v1);
    expect(engine.rosterHeld()).toBe(false);
    // The service serves v2, dated (by this device's clock) two days ahead. Before: refused, and v1 kept working.
    enqueued.length = 0;
    await atDeviceClock(v2);
    expect(engine.verifiedRoster).toEqual(v1);
    expect(errors.some(e => e.includes("ahead of this device's clock") && e.includes("Check this device's clock"))).toBe(true);
    // Held: nothing goes out, on any transport, and no connection is offered.
    expect(engine.rosterHeld()).toBe(true);
    expect(engine.relayRecipients()).toEqual([]);
    await expect(engine.send('while the clock is wrong')).rejects.toMatchObject({ code: 'room-held' });
    engine.flush();
    expect(enqueued).toEqual([]);
    await atDeviceClock(v2);
    expect(engine.rosterHeld()).toBe(true);
    // The clock is set right: v2 is accepted, and the hold ends.
    engine.now = () => Date.now();
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.verifiedRoster).toEqual(v2);
    expect(engine.rosterHeld()).toBe(false);
    await engine.send('while the clock is wrong');
    engine.flush();
    expect(enqueued.some(p => p?.body?.text === 'while the clock is wrong')).toBe(true);
    await engine.close();
  });

  describe('holds survive a reload and a tab taking the room over', () => {
    const holdKey = () => `roster-hold:${local.id}:${roomId}`;
    const room = async () => {
      const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
      const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)]);
      const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
      const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
      return { host, gone, v1, v2, devices, claim: { v: 2, h: await hashRosterBody(v2.body), s: v2.head } };
    };

    test('reload while behind: the proven claim, who made it and the failed catch-up come back before anything is sent; the chain served ends it for good', async () => {
      const { host, gone, v1, v2, devices, claim } = await room();
      const first = await engineWith();
      await first.engine.update(statusWith({ roster: v1, devices }));
      await first.engine.noteClaim(host.id, claim);
      await first.until(() => !!first.engine.rosterBehind?.failed);
      await first.engine.close();
      // Reloaded: held hard from the start, before any status, with no connection to anyone.
      const again = await engineWith();
      expect(again.engine.rosterBehind).toMatchObject({ claim, from: host.id });
      expect(typeof again.engine.rosterBehind.failed).toBe('string');
      expect(again.engine.rosterHeldHard()).toBe(true);
      expect(again.engine.relayRecipients()).toEqual([]);
      await again.engine.update(statusWith({ roster: v1, devices }));
      expect(again.engine.peers.size).toBe(0);
      expect(again.engine.status.trust.behind).toBe(true);
      await again.engine.close();
      // The service sends the chain: caught up, the hold ends, and a reload after starts unheld.
      const served = await engineWith({ chain: () => ({ steps: [{ roster: v2 }], complete: true }) });
      expect(served.engine.rosterHeld()).toBe(true);
      await served.engine.update(statusWith({ roster: v1, devices }));
      await served.until(() => served.engine.verifiedRoster?.body.version === 2);
      expect(served.engine.rosterBehind).toBeUndefined();
      await served.until(() => !records.has(holdKey()));
      await served.engine.close();
      const after = await engineWith();
      expect(after.engine.rosterHeld()).toBe(false);
      await after.engine.update(statusWith({ roster: v2, devices }));
      expect(after.engine.peers.has(gone.id)).toBe(false);
      await after.engine.close();
    });

    test('reload while lost by a fork: still lost until a newer roster from the host', async () => {
      const { host, v1, devices } = await room();
      const first = await engineWith();
      await first.engine.update(statusWith({ roster: v1, devices }));
      await first.engine.noteClaim(host.id, { v: 1, h: 'b'.repeat(64), s: await host.sign(rosterHead(roomId, 1, 'b'.repeat(64))) });
      expect(first.engine.rosterFork).toBeDefined();
      await first.engine.close();
      const again = await engineWith();
      expect(again.engine.rosterFork).toEqual({ version: 1, from: host.id });
      expect(again.engine.rosterHeldHard()).toBe(true);
      await again.engine.update(statusWith({ roster: v1, devices }));
      expect(again.engine.status.trust.lost).toBe(true);
      expect(again.engine.peers.size).toBe(0);
      const v2 = await rosterBy(host, 2, v1.body.devices, { prev: v1 });
      await again.engine.update(statusWith({ roster: v2, devices }));
      expect(again.engine.rosterFork).toBeUndefined();
      await again.until(() => !records.has(holdKey()));
      await again.engine.close();
      const after = await engineWith();
      expect(after.engine.rosterHeld()).toBe(false);
      await after.engine.close();
    });

    test('a tab that takes the room over while its leader was behind (the catch-up still running) starts held', async () => {
      const { host, v1, devices, claim } = await room();
      const leader = await engineWith({ chain: () => new Promise(() => {}) });
      await leader.engine.update(statusWith({ roster: v1, devices }));
      await leader.engine.noteClaim(host.id, claim);
      await leader.until(() => !!leader.engine.rosterBehind?.running);
      await leader.until(() => records.has(holdKey()));
      // The follower is promoted: a new engine on the same storage, taking the room's fence from the leader.
      const promoted = await engineWith({ chain: () => new Promise(() => {}) });
      expect(promoted.engine.rosterBehind).toMatchObject({ claim, from: host.id });
      expect(promoted.engine.rosterHeld()).toBe(true);
      expect(promoted.engine.relayRecipients()).toEqual([]);
      await promoted.engine.close();
      await leader.engine.close();
    });

    test('a newer roster dated ahead keeps holding after a reload, until a roster is accepted; a kept hold the resumed roster settled is dropped', async () => {
      const { v1, v2, devices } = await room();
      const first = await engineWith();
      await first.engine.update(statusWith({ roster: v1, devices }));
      const judgedAt = Date.now;
      Date.now = () => judgedAt() - 2 * 86_400_000;
      try { await first.engine.update(statusWith({ roster: v2, devices })); } finally { Date.now = judgedAt; }
      expect(first.engine.rosterAhead).toBe(2);
      await first.engine.close();
      const again = await engineWith();
      expect(again.engine.rosterAhead).toBe(2);
      expect(again.engine.rosterHeld()).toBe(true);
      await again.engine.update(statusWith({ roster: v2, devices }));
      expect(again.engine.verifiedRoster).toEqual(v2);
      expect(again.engine.rosterHeld()).toBe(false);
      await again.engine.close();
      // A hold kept for a version the roster resumed at has already reached, or from a device it no longer lists: none.
      records.set(holdKey(), { ahead: 2, fork: { version: 1, from: 'x' }, behind: { claim: { v: 2, h: 'a'.repeat(64), s: '' }, from: 'x' } });
      const stale = await engineWith();
      expect(stale.engine.rosterHeld()).toBe(false);
      await stale.engine.close();
    });
  });

  test('fork: a device the roster lists holds another roster under this device\'s version; held, and the page shows the room as lost', async () => {
    const me1 = await self(), host = await withEnc(high);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const { engine, errors } = await engineWith();
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.peers.has(host.id)).toBe(true);
    await engine.noteClaim(host.id, { v: 1, h: await hashRosterBody(v1.body), s: v1.head });
    expect(engine.rosterFork).toBeUndefined();
    // The host signed the head of another roster under version 1: proven, so held as lost.
    await engine.noteClaim(host.id, { v: 1, h: 'b'.repeat(64), s: await host.sign(rosterHead(roomId, 1, 'b'.repeat(64))) });
    expect(engine.peers.size).toBe(0);
    expect(engine.relayRecipients()).toEqual([]);
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.status.trust.lost).toBe(true);
    expect(engine.peers.size).toBe(0);
    await Bun.sleep(10);
    expect(errors.some(e => e.includes('another room roster under version 1'))).toBe(true);
    // A newer roster from the host ends it.
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1 });
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.status.trust.lost).toBeUndefined();
    expect(engine.peers.has(host.id)).toBe(true);
    await engine.close();
  });

  test('an insider\'s claim the host did not sign holds nothing: no head, a garbage head, or an older head relabelled; nor a fork without the host\'s head', async () => {
    const me1 = await self(), host = await withEnc(high), insider = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(insider, them)]);
    const { engine, errors, calls } = await engineWith({ chain: () => ({ steps: [], complete: true }) });
    const enqueued: any[] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(packet: unknown) { enqueued.push(packet); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay;
    engine.createRelayClient = () => fakeRelay;
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(insider, them, 's-insider')];
    await engine.update(statusWith({ roster: v1, devices }));
    const h1 = await hashRosterBody(v1.body);
    // A version that does not exist, claimed three ways by a device the roster lists.
    await engine.noteClaim(insider.id, { v: 9, h: 'a'.repeat(64), s: '' });
    await engine.noteClaim(insider.id, { v: 9, h: 'a'.repeat(64), s: 'A'.repeat(88) });
    await engine.noteClaim(insider.id, { v: 9, h: h1, s: v1.head });
    // The current version under another hash, without the host's head: not lost.
    await engine.noteClaim(insider.id, { v: 1, h: 'b'.repeat(64), s: v1.head });
    await engine.noteClaim(insider.id, { v: 1, h: 'b'.repeat(64), s: '' });
    // The same in a signed relay envelope: taken as an ordinary envelope.
    const forged = await encryptRelayEnvelope({ kind: 'some-later-kind' }, {
      room: roomId, from: insider.id, id: 'env-insider', seq: 1, rosterVersion: 9, rosterHash: 'a'.repeat(64), rosterHead: v1.head,
      lane: 'primary', recipients: [entryOf(me1, me)], sign: insider.sign,
    });
    await engine.handleRelayEnvelope(forged, 3);
    expect(engine.rosterBehind).toBeUndefined();
    expect(engine.rosterFork).toBeUndefined();
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.status.trust.behind).toBeUndefined();
    expect(engine.status.trust.lost).toBeUndefined();
    expect(errors.filter(e => e.includes('newer than') || e.includes('another room roster'))).toEqual([]);
    // The room keeps working: connections stay, and a message goes out.
    expect(engine.peers.has(host.id)).toBe(true);
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id).sort()).toEqual([host.id, insider.id].sort());
    await engine.send('still working');
    engine.flush();
    expect(enqueued.some(p => p?.body?.text === 'still working')).toBe(true);
    // An unproven newer claim earns one background look at the room service, and no more for ten minutes.
    expect(calls.filter(c => c.action === 'roster-chain').length).toBe(1);
    await engine.close();
  });

  test('an unproven claim after a host transfer this device missed: one catch-up from the room service adopts it, at most once per device per ten minutes', async () => {
    const me1 = await self(), host = await withEnc(high), next = await withEnc(high2);
    const nextMember = crypto.randomUUID();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)]);
    const v2 = await stepBy(host, next, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)], v1);
    const v3 = await stepBy(next, next, [entryOf(me1, me), entryOf(next, nextMember)], v2, [{ id: host.id, at: Date.now(), revoked: false }]);
    let kept = [v1];
    const { engine, calls, until } = await engineWith({ chain: since => chainOf(kept)(since) });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(next, nextMember, 's-next')];
    let clock = Date.now();
    engine.now = () => clock;
    await engine.update(statusWith({ roster: v1, devices }));
    // The new host (another member) claims v3 under its own head: this device knows only the old host, so the claim is unproven. No hold.
    const claim = { v: 3, h: await hashRosterBody(v3.body), s: v3.head };
    await engine.noteClaim(next.id, claim);
    expect(engine.rosterBehind).toBeUndefined();
    expect(engine.verifiedRoster).toEqual(v1);
    expect(calls.filter(c => c.action === 'roster-chain').length).toBe(1);
    // Within ten minutes, the same device's claim earns no second look.
    kept = [v1, v2, v3];
    clock += ROSTER_UNPROVEN_CATCH_UP_MS - 1_000;
    await engine.noteClaim(next.id, claim);
    expect(calls.filter(c => c.action === 'roster-chain').length).toBe(1);
    expect(engine.verifiedRoster).toEqual(v1);
    // Later, it does; the honest service supplies the chain, and the transfer is adopted.
    clock += 2_000;
    await engine.noteClaim(next.id, claim);
    await until(() => engine.verifiedRoster?.body.version === 3);
    expect(engine.verifiedRoster).toEqual(v3);
    expect(engine.pinnedHost).toBe(next.id);
    expect(calls.filter(c => c.action === 'roster-chain').length).toBe(2);
    await engine.close();
  });

  test('a claim from the new host heard before this device adopts the handoff holds it once it does, though the service withholds the roster after (r5 L3)', async () => {
    const me1 = await self(), host = await withEnc(high), next = await withEnc(high2);
    const nextMember = crypto.randomUUID();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)]);
    const v2 = await stepBy(host, next, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)], v1);
    const v3 = await stepBy(next, next, [entryOf(me1, me), entryOf(next, nextMember)], v2, [{ id: host.id, at: Date.now(), revoked: false }]);
    // The service serves the handoff and withholds v3, in its chain as in its status.
    const { engine } = await engineWith({ chain: chainOf([v1, v2]) });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(next, nextMember, 's-next')];
    await engine.update(statusWith({ roster: v1, devices }));
    const claim = { v: 3, h: await hashRosterBody(v3.body), s: v3.head };
    await engine.noteClaim(next.id, claim);
    expect(engine.rosterBehind).toBeUndefined();
    expect(engine.verifiedRoster).toEqual(v1);
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.verifiedRoster).toEqual(v2);
    // Judged again under the new host, the claim proves: held, and asking the service for v3.
    expect(engine.rosterBehind).toMatchObject({ claim, from: next.id });
    expect(engine.rosterHeld()).toBe(true);
    expect(engine.relayRecipients()).toEqual([]);
    expect([...engine.heardClaims.keys()].sort()).toEqual([next.id]);
    await engine.close();
  });

  test('a newer claim proven while an adoption re-proves the hold is kept, not cleared with the old one (r5 L2)', async () => {
    const me1 = await self(), host = await withEnc(high), next = await withEnc(high2);
    const nextMember = crypto.randomUUID();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)]);
    const v2 = await stepBy(host, next, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)], v1);
    const v3 = await stepBy(next, next, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)], v2);
    const v4 = await stepBy(next, next, [entryOf(me1, me), entryOf(host, them), entryOf(next, nextMember)], v3);
    const { engine } = await engineWith({ chain: () => new Promise(() => {}) });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(next, nextMember, 's-next')];
    await engine.update(statusWith({ roster: v1, devices }));
    // Held on the old host's claim to a v3 it signed past its own handoff: under the new host it no longer proves.
    const old = { v: 3, h: 'c'.repeat(64), s: await host.sign(rosterHead(roomId, 3, 'c'.repeat(64))) };
    engine.rosterBehind = { claim: old, from: host.id, at: 0 };
    // The new host's claim to v4, proven under it; its proof is cached, so it lands while the old one is being proved.
    const fresh = { v: 4, h: await hashRosterBody(v4.body), s: v4.head! };
    engine.rosterAnchor = v2;
    engine.verifiedRoster = v2;
    const { proveClaim } = await import('./roster-check');
    expect(await proveClaim(roomId, v2, fresh, engine.claimProofs)).toBe(true);
    await engine.rosterHashOf(v2);
    const { settleClaims } = await import('./roster-gossip');
    await Promise.all([settleClaims(engine, v2), engine.noteClaim(next.id, fresh)]);
    expect(engine.rosterBehind?.claim).toEqual(fresh);
    await engine.close();
  });

  test('a roster dated more than ten minutes ahead of this device\'s clock is refused, and said so', async () => {
    const me1 = await self(), host = await withEnc(high);
    const ahead = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)], { at: Date.now() + 11 * 60_000 });
    const { engine, errors } = await engineWith();
    await engine.update(statusWith({ roster: ahead, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
    expect(engine.verifiedRoster).toBeUndefined();
    expect(errors.some(e => e.includes('ahead of this device\'s clock'))).toBe(true);
    const near = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)], { at: Date.now() + 5 * 60_000 });
    await engine.update(statusWith({ roster: near, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
    expect(engine.verifiedRoster?.signature).toBe(near.signature);
    await engine.close();
  });

  test('the ahead check reads this device\'s own clock (the injected one): a newer roster dated more than ten minutes ahead holds the device, and is taken once the clock is within ten minutes', async () => {
    const me1 = await self(), host = await withEnc(high);
    let clock = Date.now();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)], { at: clock });
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, at: clock + 20 * 60_000 });
    const { engine } = await engineWith();
    engine.now = () => clock;
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    await engine.update(statusWith({ roster: v1, devices }));
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.verifiedRoster?.signature).toBe(v1.signature);
    expect(engine.rosterAhead).toBe(2);
    expect(engine.rosterHeld()).toBe(true);
    clock += 15 * 60_000;
    await engine.update(statusWith({ roster: v2, devices }));
    expect(engine.verifiedRoster?.signature).toBe(v2.signature);
    expect(engine.rosterHeld()).toBe(false);
    await engine.close();
  });

  test('tasks, reactions, retractions, and topic curation converge by lowest signed-body hash across live and sync delivery, and task keys scope by signer (#419)', async () => {
    const { foldBoard, taskBody, taskOpKey } = await import('./board');
    const { foldReactions } = await import('./reactions');
    const { isRetracted, opKey } = await import('./retractions');
    const { buildTopicAssignOp, curationRoomContextFrom, effectiveTopicTag, foldTopicCuration } = await import('./topic-curation');
    const { supersedes } = await import('./op-choice');
    const me1 = await self(), alex = await withEnc(high), robin = await withEnc(high2);
    const alex2 = await withEnc(await keyPairWhere(k => k.id !== high.id && k.id !== high2.id && k.id !== local.id));
    const robinMember = crypto.randomUUID();
    const roster = await rosterBy(alex, 1, [admitted(entryOf(me1, me), 1), admitted(entryOf(alex, them), 1), admitted(entryOf(alex2, them), 1), admitted(entryOf(robin, robinMember), 1)]);
    const members = [{ id: me, name: 'Me', role: 'human' as const }, { id: them, name: 'Alex', role: 'human' as const }, { id: robinMember, name: 'Robin', role: 'human' as const }];
    const devices = [recordOf(me1, me), recordOf(alex, them, 's-alex'), recordOf(alex2, them, 's-alex2'), recordOf(robin, robinMember, 's-robin')];

    const sharedTaskOpId = crypto.randomUUID();
    const alexTaskA = { ...taskBody({ roomId, deviceId: alex.id, memberId: them, change: { title: 'Alex Alpha', status: 'todo' } }), id: sharedTaskOpId, visibility: 'room' as const };
    const alexTaskB = { ...alexTaskA, title: 'Alex Beta', status: 'doing' as const };
    const robinTaskSameId = { ...taskBody({ roomId, deviceId: robin.id, memberId: robinMember, change: { title: 'Robin Task' } }), id: sharedTaskOpId, visibility: 'room' as const };
    const lowerTask = supersedes({ body: alexTaskA }, { body: alexTaskB }) ? alexTaskB : alexTaskA;

    const msgBody = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, text: 'hello room', at: Date.now(), visibility: 'room' as const, seq: 1 };
    const msgPacket = { body: msgBody, signature: await alex.sign(msgBody) };
    const msgToRetractBody = { ...msgBody, id: crypto.randomUUID(), text: 'retract me', seq: 2 };
    const msgToRetractPacket = { body: msgToRetractBody, signature: await alex.sign(msgToRetractBody) };

    const reactId = crypto.randomUUID();
    const reactA = { kind: 'reaction' as const, roomId, id: reactId, deviceId: alex.id, memberId: them, messageId: msgBody.id, emoji: '👍' as const, revision: 1, at: Date.now(), visibility: 'room' as const };
    const reactB = { ...reactA, emoji: '❤️' as const };
    const lowerReact = supersedes({ body: reactA }, { body: reactB }) ? reactB : reactA;

    const retractId = crypto.randomUUID(), decoyTarget = crypto.randomUUID();
    const retractReal = { kind: 'retract' as const, roomId, id: retractId, deviceId: alex.id, memberId: them, at: 1000, target: msgToRetractBody.id, visibility: 'room' as const };
    let retractDecoy = { ...retractReal, target: decoyTarget, at: 1001 };
    for (let t = 1001; !supersedes({ body: retractDecoy }, { body: retractReal }); t++) retractDecoy = { ...retractDecoy, at: t };

    const curId = crypto.randomUUID();
    const curA = { ...buildTopicAssignOp({ roomId, deviceId: alex.id, memberId: them, id: curId, targetKind: 'message', targetId: msgBody.id, topicTag: 'alpha', revision: 1, at: 2000 }), visibility: 'room' as const };
    const curB = { ...curA, topicTag: 'beta' };
    const lowerCur = supersedes({ body: curA }, { body: curB }) ? curB : curA;

    const signAlex = async <T extends object>(body: T) => ({ body, signature: await alex.sign(body) });
    const signRobin = async <T extends object>(body: T) => ({ body, signature: await robin.sign(body) });

    for (const live of [false, true]) {
      for (const forward of [true, false]) {
        records.clear();
        const { engine } = await engineWith();
        await engine.update(statusWith({ roster, members, devices }));
        await engine.handleIncomingPacket(alex.id, msgPacket, true);
        await engine.handleIncomingPacket(alex.id, msgToRetractPacket, true);

        const tasks = forward ? [alexTaskA, alexTaskB] : [alexTaskB, alexTaskA];
        const reacts = forward ? [reactA, reactB] : [reactB, reactA];
        const retracts = forward ? [retractDecoy, retractReal] : [retractReal, retractDecoy];
        const curations = forward ? [curA, curB] : [curB, curA];

        if (live) {
          await engine.handleIncomingPacket(robin.id, await signRobin(robinTaskSameId), true);
          for (const b of tasks) await engine.handleIncomingPacket(alex.id, await signAlex(b), true);
          for (const b of reacts) await engine.handleIncomingPacket(alex.id, await signAlex(b), true);
          for (const b of retracts) await engine.handleIncomingPacket(alex.id, await signAlex(b), true);
          for (const b of curations) await engine.handleIncomingPacket(alex.id, await signAlex(b), true);
        } else {
          await engine.acceptBoard({ kind: 'board', roomId, ops: [await signRobin(robinTaskSameId)] }, true, robin.id);
          for (const b of tasks) await engine.acceptBoard({ kind: 'board', roomId, ops: [await signAlex(b)] }, true, alex.id);
          for (const b of reacts) await engine.acceptReactions({ kind: 'reactions', roomId, ops: [await signAlex(b)] }, true);
          for (const b of retracts) await engine.acceptRetractions({ kind: 'retractions', roomId, ops: [await signAlex(b)] }, true);
          for (const b of curations) await engine.acceptCuration({ kind: 'topic-curation', roomId, ops: [await signAlex(b)] }, true, alex.id);
        }

        expect(engine.ops.filter((p: any) => taskOpKey(p.body) === taskOpKey(alexTaskA)).map((p: any) => p.body)).toEqual([lowerTask]);
        expect(foldBoard(engine.ops.map((p: any) => p.body)).map(t => t.title).sort()).toEqual([lowerTask.title, 'Robin Task'].sort());

        expect(engine.reactionOps.filter((p: any) => opKey(p.body) === opKey(reactA)).map((p: any) => p.body)).toEqual([lowerReact]);
        expect(foldReactions(engine.reactionOps.map((p: any) => p.body))).toEqual([{ messageId: msgBody.id, emoji: lowerReact.emoji, memberIds: [them] }]);

        expect(engine.retractOps.filter((p: any) => p.body.target === msgToRetractBody.id).map((p: any) => p.body)).toEqual([retractReal]);
        expect(isRetracted(engine.messages.find((m: any) => m.packet.body.id === msgToRetractBody.id))).toBe(true);

        const curState = foldTopicCuration(engine.curationPackets().map((p: any) => p.body), curationRoomContextFrom(roster, { members }));
        expect(effectiveTopicTag(curState, 'message', msgBody.id, undefined)).toBe(lowerCur.topicTag ?? undefined);
        expect(engine.curationPackets().map((p: any) => p.body)).toEqual([lowerCur]);

        await engine.close();
      }
    }

    // Persisted retractions + reload + new joiner sync (including separate device-qualified deletions under one member),
    // reactions whose winner targets a retracted message, and same-(deviceId, id) message body conflicts behind >128 newer matching entries (#419).
    records.clear();
    const { analyzeHistory, buildHistoryHave, stepBodyHashScan } = await import('./history-sync');
    const { engineStateChunks, selectHistoryEntries } = await import('./state-boundary');
    const signAlex2 = async <T extends object>(body: T) => ({ body, signature: await alex2.sign(body) });
    const m1 = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, text: 'first target', at: 200, visibility: 'room' as const, seq: 1 };
    const m2 = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, text: 'second target', at: 210, visibility: 'room' as const, seq: 2 };
    const mLive = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, text: 'stays live', at: 220, visibility: 'room' as const, seq: 3 };
    const dualSameMemberId = crypto.randomUUID();
    const mDual1 = { kind: 'message' as const, roomId, id: dualSameMemberId, deviceId: alex.id, memberId: them, text: 'alex phone copy', at: 225, visibility: 'room' as const, seq: 4 };
    const mDual2 = { kind: 'message' as const, roomId, id: dualSameMemberId, deviceId: alex2.id, memberId: them, text: 'alex laptop copy', at: 226, visibility: 'room' as const, seq: 1 };
    const conflictMsgId = crypto.randomUUID();
    const conflictBodyA = { kind: 'message' as const, roomId, id: conflictMsgId, deviceId: alex.id, memberId: them, text: 'promise A', at: 230, visibility: 'room' as const, seq: 5 };
    const conflictBodyB = { kind: 'message' as const, roomId, id: conflictMsgId, deviceId: alex.id, memberId: them, text: 'promise B', at: 231, visibility: 'room' as const, seq: 5 };
    const newerMatchingSigned = await Promise.all(Array.from({ length: 132 }, (_, i) =>
      signAlex({ kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, text: `matching-${i}`, at: 1_000 + i, visibility: 'room' as const, seq: 6 + i })));

    // 1. Retractions sharing one op id across m1 and m2, PLUS two device-qualified deletions on alex & alex2 for dualSameMemberId:
    //    Peer 1 applies del1 + delDual1, reloads from persisted stubs, then receives del2 + delDual2;
    //    a brand-new joiner syncing stateChunks from Peer 1 deletes ALL FOUR messages (both m1/m2 and both device copies of dualSameMemberId).
    const sharedDelId = crypto.randomUUID();
    const del1 = { kind: 'retract' as const, roomId, id: sharedDelId, deviceId: alex.id, memberId: them, at: 300, target: m1.id, visibility: 'room' as const };
    let del2 = { ...del1, target: m2.id, at: 301 };
    for (let t = 301; !supersedes({ body: del1 }, { body: del2 }); t++) del2 = { ...del1, target: m2.id, at: t };
    const delDual1 = { kind: 'retract' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, at: 310, target: dualSameMemberId, targetDeviceId: alex.id, seq: 4, visibility: 'room' as const };
    const delDual2 = { kind: 'retract' as const, roomId, id: crypto.randomUUID(), deviceId: alex2.id, memberId: them, at: 311, target: dualSameMemberId, targetDeviceId: alex2.id, seq: 1, visibility: 'room' as const };

    // 2. Reaction equivocation where higher-hash body targets mLive ('👍') and lower-hash body targets retracted m1 ('❤️'):
    //    chips() keeps it hidden on the timeline while stateChunks sync removes '👍' from a peer that saw the live reaction first.
    const eqReactId = crypto.randomUUID();
    const reactOnLive = { kind: 'reaction' as const, roomId, id: eqReactId, deviceId: alex.id, memberId: them, messageId: mLive.id, emoji: '👍' as const, revision: 1, at: 400, visibility: 'room' as const };
    let reactOnRetracted = { ...reactOnLive, messageId: m1.id, emoji: '❤️' as const, at: 401 };
    for (let t = 401; !supersedes({ body: reactOnLive }, { body: reactOnRetracted }); t++) {
      reactOnRetracted = { ...reactOnLive, messageId: m1.id, emoji: '❤️' as const, at: t };
    }

    const { engine: peer1 } = await engineWith();
    await peer1.update(statusWith({ roster, members, devices }));
    for (const mb of [m1, m2, mLive, mDual1, conflictBodyA]) await peer1.handleIncomingPacket(alex.id, await signAlex(mb), true);
    await peer1.handleIncomingPacket(alex2.id, await signAlex2(mDual2), true);
    for (const pkt of newerMatchingSigned) await peer1.handleIncomingPacket(alex.id, pkt, true);
    await peer1.handleIncomingPacket(alex.id, await signAlex(del1), true);
    await peer1.handleIncomingPacket(alex.id, await signAlex(delDual1), true);
    await peer1.handleIncomingPacket(alex.id, await signAlex(reactOnLive), true);
    expect(peer1.chips()).toEqual([{ messageId: mLive.id, emoji: '👍', memberIds: [them] }]);
    await peer1.close();

    // Reload Peer 1 from IndexedDB (m1 and mDual1 are now persisted stubs), then deliver del2, delDual2, and reactOnRetracted.
    const { engine: reloaded1 } = await engineWith();
    await reloaded1.update(statusWith({ roster, members, devices }));
    await reloaded1.handleIncomingPacket(alex.id, await signAlex(del2), true);
    await reloaded1.handleIncomingPacket(alex2.id, await signAlex2(delDual2), true);
    await reloaded1.handleIncomingPacket(alex.id, await signAlex(reactOnRetracted), true);
    expect(reloaded1.messages.filter((m: any) => [m1.id, m2.id, dualSameMemberId].includes(m.packet.body.id)).every((m: any) => isRetracted(m))).toBe(true);
    // Winning reaction on retracted m1 clears '👍' on mLive and stays hidden on the timeline!
    expect(reloaded1.chips()).toEqual([]);

    // Sync reloaded1's stateChunks + history with a separate storage map representing a newly joined Peer 2 that initially held reactOnLive & conflictBodyB behind 132 newer matching entries,
    // while Peer 1 ALSO holds 64 ordinary newer missing entries filling the entire first response (`more: true, nextCursor`) so `conflictBodyA` lands on Page 2.
    const peer1Chunks = engineStateChunks(reloaded1 as never, robin.id);
    const extraMissingSigned = await Promise.all(Array.from({ length: 64 }, (_, i) =>
      signAlex({ kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: them, text: `page1-missing-${i}`, at: 5_000 + i, visibility: 'room' as const, seq: 138 + i })));
    const peer1Messages = [
      ...reloaded1.messages,
      ...extraMissingSigned.map((packet, i) => ({ packet, targets: [] as string[], receipts: [] as string[], receivedAt: 50_000 + i })),
    ];
    await reloaded1.close();

    records.clear();
    const { engine: peer2 } = await engineWith();
    await peer2.update(statusWith({ roster, members, devices }));
    for (const mb of [m1, m2, mLive, mDual1, conflictBodyB]) await peer2.handleIncomingPacket(alex.id, await signAlex(mb), true);
    await peer2.handleIncomingPacket(alex2.id, await signAlex2(mDual2), true);
    for (const pkt of newerMatchingSigned) await peer2.handleIncomingPacket(alex.id, pkt, true);
    await peer2.handleIncomingPacket(alex.id, await signAlex(reactOnLive), true);
    expect(peer2.chips()).toEqual([{ messageId: mLive.id, emoji: '👍', memberIds: [them] }]);

    for (const chunk of peer1Chunks as any[]) {
      if (chunk.kind === 'retractions') await peer2.acceptRetractions(chunk, true);
      if (chunk.kind === 'reactions') await peer2.acceptReactions(chunk, true);
    }
    // Peer 2 now agrees with reloaded Peer 1 on ALL retracted messages (including both device copies under dualSameMemberId) and zero visible reaction chips.
    const dualCopiesOnPeer2 = peer2.messages.filter((m: any) => m.packet.body.id === dualSameMemberId);
    expect(dualCopiesOnPeer2).toHaveLength(2);
    expect(dualCopiesOnPeer2.every((m: any) => isRetracted(m))).toBe(true);
    expect(peer2.messages.filter((m: any) => m.packet.body.id === m1.id || m.packet.body.id === m2.id).every((m: any) => isRetracted(m))).toBe(true);
    expect(peer2.chips()).toEqual([]);
    await peer2.acceptReactions({ kind: 'reactions', roomId, ops: [await signAlex(reactOnLive)] }, true);
    expect(peer2.chips()).toEqual([]);

    // Live BrowserPeers sendHistoryHaveTo -> acceptHistory rotation discovers conflictBodyA vs conflictBodyB behind 132 (>128) newer matching messages, persists across reload, and settles in 2 rounds.
    const serveOpts = { selfDeviceId: local.id, rosterRule: (await import('./history-roster')).rosterServeRule };
    const sentHaves: any[] = [];
    peer2.sendHistoryPackets = (_targetId: string, packets: any[]) => {
      sentHaves.push(...packets);
      return true;
    };
    peer2.resetBodyHashScan(robin.id);
    expect(peer2.sendHistoryHaveTo(robin.id, undefined, undefined, false, 0)).toBe(true);
    while (sentHaves.length) {
      const have = sentHaves.shift();
      const page = selectHistoryEntries(peer1Messages, have, robin.id, statusWith({ roster, members, devices }) as never, me, undefined, roster, undefined, serveOpts);
      if (!page.entries.length) {
        if (have.cursor || have.moreHashes) await peer2.acceptHistory(robin.id, { kind: 'history', roomId, entries: [], done: true }, true);
      } else {
        await peer2.acceptHistory(robin.id, { kind: 'history', roomId, entries: page.entries, ...(page.more ? { more: true, nextCursor: page.nextCursor } : { done: true }) }, true);
      }
    }
    expect(analyzeHistory(peer2.messages).equivocatingDevices.has(alex.id)).toBe(true);
    expect(analyzeHistory(peer2.messages).equivocatingMessageIds.has(conflictMsgId)).toBe(true);
    await peer2.close();

    // Reload Peer 2 from IndexedDB and verify the conflict indicator survives reload and settles in history-have across every slice.
    const { engine: reloaded2 } = await engineWith();
    await reloaded2.update(statusWith({ roster, members, devices }));
    const keptConflict = reloaded2.messages.find((m: any) => m.packet.body.id === conflictMsgId);
    expect(keptConflict.packet.body.text).toBe('promise B');
    expect(keptConflict.conflict?.body.text).toBe('promise A');
    expect(analyzeHistory(reloaded2.messages).equivocatingDevices.has(alex.id)).toBe(true);
    for (const bodyHashOffset of [0, 128]) {
      const settledHave = buildHistoryHave(roomId, reloaded2.messages, { bodyHashOffset });
      expect(selectHistoryEntries(reloaded2.messages, settledHave, robin.id, statusWith({ roster, members, devices }) as never, me, undefined, roster, undefined, serveOpts).entries).toEqual([]);
    }
    await reloaded2.close();

    // Also cover a browser peer with <= 128 held entries (`moreHashes` absent on Page 1) receiving 64 ordinary missing entries on Page 1 and a differing body on Page 2.
    records.clear();
    const { engine: peer3 } = await engineWith();
    await peer3.update(statusWith({ roster, members, devices }));
    for (const mb of [m1, m2, mLive, mDual1, conflictBodyB]) await peer3.handleIncomingPacket(alex.id, await signAlex(mb), true);
    const peer3Haves: any[] = [];
    peer3.sendHistoryPackets = (_targetId: string, packets: any[]) => { peer3Haves.push(...packets); return true; };
    peer3.resetBodyHashScan(robin.id);
    expect(peer3.sendHistoryHaveTo(robin.id, undefined, undefined, false, 0)).toBe(true);
    expect(peer3Haves[0]?.moreHashes).toBeUndefined();
    let peer3Pages = 0;
    while (peer3Haves.length) {
      const have = peer3Haves.shift();
      const page = selectHistoryEntries(peer1Messages, have, robin.id, statusWith({ roster, members, devices }) as never, me, undefined, roster, undefined, serveOpts);
      peer3Pages++;
      if (page.entries.length) {
        await peer3.acceptHistory(robin.id, { kind: 'history', roomId, entries: page.entries, ...(page.more ? { more: true, nextCursor: page.nextCursor } : { done: true }) }, true);
      } else if (have.cursor || have.moreHashes) {
        await peer3.acceptHistory(robin.id, { kind: 'history', roomId, entries: [], done: true }, true);
      }
    }
    expect(peer3Pages).toBeGreaterThanOrEqual(2);
    expect(peer3.messages.find((m: any) => m.packet.body.id === conflictMsgId)?.conflict?.body.text).toBe('promise A');
    await peer3.close();
  });

  test('F7: the host\'s removal holds whatever the room service does: resolved from its own roster when asked, its next roster removes the member\'s devices and nobody else, and says the service still lists one', async () => {
    const me1 = await self(), phone = await withEnc(high), laptop = await withEnc(high2);
    const alex = await withEnc(await keyPairWhere(k => k.id !== high.id && k.id !== high2.id && k.id !== local.id)), alexMember = crypto.randomUUID();
    records.set(`room-created:${local.id}:${roomId}`, Date.now());
    const { engine, errors, calls, until } = await engineWith();
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: alexMember, name: 'Alex', role: 'human' }];
    const honest = [recordOf(me1, me), recordOf(phone, them, 's-phone'), recordOf(laptop, them, 's-laptop'), recordOf(alex, alexMember, 's-alex')];
    engine.lastRosterPublishAt = 0;
    await engine.update(statusWith({ ownerId: me, members, devices: honest }));
    await until(() => !!engine.verifiedRoster);
    expect(engine.verifiedRoster.body.devices.map((d: RosterEntry) => d.id)).toContain(local.id);
    // Admitted as before: the host vouches for each device, and its next roster lists them.
    for (const [d, memberId] of [[phone, them], [laptop, them], [alex, alexMember]] as const) {
      await engine.vouch({ device: { id: d.id, publicKey: d.publicKey }, decided: true, member: { role: 'human', memberId } });
    }
    engine.lastRosterPublishAt = 0;
    await engine.maybePublishRoster(engine.status);
    await until(() => [phone, laptop, alex].every(d => engine.verifiedRoster?.body.devices.some((e: RosterEntry) => e.id === d.id)));
    // The host asks to remove the member: resolved now, from the roster it signed, before the service answers.
    await engine.noteRemoval({ memberId: them });
    expect(engine.localRemovals.map((r: { id: string }) => r.id).sort()).toEqual([phone.id, laptop.id].sort());
    // A service that ignores `remove`: it keeps listing the phone, leaves the laptop out, and names Alex's honest device
    // as the removed member's.
    const lying = [recordOf(me1, me), recordOf(phone, them, 's-phone'), recordOf(alex, them, 's-alex')];
    engine.lastRosterPublishAt = 0;
    const before = engine.verifiedRoster.body.version;
    await engine.update(statusWith({ ownerId: me, members, devices: lying }));
    // Adopted when signed, then delivered.
    await until(() => engine.verifiedRoster.body.version > before && !engine.publishingRoster);
    const latest = engine.verifiedRoster;
    expect(latest.body.devices.map((d: RosterEntry) => d.id).sort()).toEqual([local.id, alex.id].sort());
    expect(latest.body.devices.find((d: RosterEntry) => d.id === alex.id)?.memberId).toBe(alexMember);
    expect([...latest.body.removed].sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)))
      // Each removal names the member the roster gave the device, signed with the roster.
      .toEqual([phone.id, laptop.id].sort().map(id => ({ id, at: expect.any(Number), revoked: true, cut: true, memberId: them, person: true })));
    expect(calls.filter(c => c.action === 'roster-publish').at(-1)!.payload.roster.signature).toBe(latest.signature);
    expect(errors.some(e => e.includes(`still lists device ${phone.id.slice(0, 8)}`))).toBe(true);
    // Kept across a reload.
    await engine.close();
    const again = await engineWith();
    expect(again.engine.localRemovals.map((r: { id: string }) => r.id).sort()).toEqual([phone.id, laptop.id].sort());
    await again.engine.close();
  });

  test('the trust view lists the devices the verified roster gives this person, whatever member the service reports for them', async () => {
    const me1 = await self(), host = await withEnc(high), mine = await withEnc(high2);
    const roster = await rosterBy(host, 1, [admitted(entryOf(me1, me), 10), admitted(entryOf(host, them), 11), admitted(entryOf(mine, me), 12)]);
    const { engine } = await engineWith();
    // The service reports this person's other device under the host's member, and the host's under this person's.
    await engine.update(statusWith({ roster, devices: [recordOf(me1, me), recordOf(host, me, 's-host'), recordOf(mine, them, 's-mine')] }));
    expect([...(engine.status.trust.ownDevices ?? [])].sort()).toEqual([me1.id, mine.id].sort());
    expect(engine.status.trust.deviceAdmissions).toEqual({ [me1.id]: 10, [host.id]: 11, [mine.id]: 12 });
    await engine.close();
  });

  test('the trust view exposes verified ownMember and host-signed agent deviceOperators, failing closed when unverified, delegated, removed, reassigned or stale (#407)', async () => {
    const me1 = await self(), host = await withEnc(high), myAgent = await withEnc(high2), theirAgent = await withEnc(low), certAgent = await withEnc(await keyPair());
    const agentEntry = (d: Dev, memberId: string, operatorId: string, at: number): RosterEntry =>
      admitted({ ...entryOf(d, memberId), role: 'agent', operatorId }, at);
    let clock = Date.now();
    const { engine } = await engineWith();
    engine.now = () => clock;

    // Without a verified roster, service claims and planted trust never yield verified operator trust.
    await engine.update(statusWith({
      members: [
        { id: me, name: 'Me', role: 'human' },
        { id: them, name: 'Them', role: 'human' },
        { id: 'agent-me', name: 'MyBot', role: 'agent', operatorId: me },
        { id: 'agent-them', name: 'TheirBot', role: 'agent', operatorId: me },
      ],
      devices: [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(myAgent, 'agent-me', 's-a1'), recordOf(theirAgent, 'agent-them', 's-a2')],
      trust: { unconfirmed: [], ownMember: me, deviceOperators: { [theirAgent.id]: { memberId: 'agent-them', operatorId: me } } },
    }));
    expect(engine.status.trust.ownMember).toBeUndefined();
    expect(engine.status.trust.deviceOperators).toBeUndefined();

    // Host-signed roster v1: only host-listed agents appear; service operator lies and delegated-only agents are excluded.
    const r1 = await rosterBy(host, 1, [
      admitted(entryOf(me1, me), 10),
      admitted(entryOf(host, them), 11),
      agentEntry(myAgent, 'agent-me', me, 12),
      agentEntry(theirAgent, 'agent-them', them, 13),
    ], { at: clock });
    const certEntry = await certify(me1, { ...entryOf(certAgent, 'agent-cert'), role: 'agent', operatorId: me }, r1);
    await engine.update(statusWith({
      roster: r1,
      rosterCerts: [certEntry],
      members: [
        { id: me, name: 'Me', role: 'human' },
        { id: them, name: 'Them', role: 'human' },
        { id: 'agent-me', name: 'MyBot', role: 'agent', operatorId: them },
        { id: 'agent-them', name: 'TheirBot', role: 'agent', operatorId: me },
        { id: 'agent-cert', name: 'CertBot', role: 'agent', operatorId: me },
      ],
      devices: [
        recordOf(me1, me),
        recordOf(host, them, 's-host'),
        recordOf(myAgent, 'agent-me', 's-a1'),
        recordOf(theirAgent, 'agent-them', 's-a2'),
        recordOf(certAgent, 'agent-cert', 's-a3'),
      ],
    }));
    expect(engine.status.trust.ownMember).toBe(me);
    expect(engine.status.trust.deviceOperators).toEqual({
      [myAgent.id]: { memberId: 'agent-me', operatorId: me },
      [theirAgent.id]: { memberId: 'agent-them', operatorId: them },
    });

    // Roster v2 removes myAgent: disappears from deviceOperators.
    const r2 = await rosterBy(host, 2, [
      admitted(entryOf(me1, me), 10),
      admitted(entryOf(host, them), 11),
      agentEntry(theirAgent, 'agent-them', them, 13),
    ], { prev: r1, removed: [{ id: myAgent.id, at: clock + 1, revoked: true }], at: clock + 2 });
    await engine.update(statusWith({ roster: r2, devices: [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(theirAgent, 'agent-them', 's-a2')] }));
    expect(engine.status.trust.deviceOperators).toEqual({
      [theirAgent.id]: { memberId: 'agent-them', operatorId: them },
    });

    // Roster v3 re-admits myAgent under another operator: reflects new operator (never stale reader binding).
    const r3 = await rosterBy(host, 3, [
      admitted(entryOf(me1, me), 10),
      admitted(entryOf(host, them), 11),
      agentEntry(theirAgent, 'agent-them', them, 13),
      agentEntry(myAgent, 'agent-reassigned', them, 20),
    ], { prev: r2, at: clock + 3 });
    await engine.update(statusWith({ roster: r3, devices: [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(theirAgent, 'agent-them', 's-a2'), recordOf(myAgent, 'agent-reassigned', 's-a4')] }));
    expect(engine.status.trust.deviceOperators).toEqual({
      [theirAgent.id]: { memberId: 'agent-them', operatorId: them },
      [myAgent.id]: { memberId: 'agent-reassigned', operatorId: them },
    });

    // Stale roster fails closed: ownMember is cleared and stale is flagged.
    clock += ROSTER_STALE_MS + 10_000;
    await engine.update(statusWith({ roster: r3, devices: [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(theirAgent, 'agent-them', 's-a2'), recordOf(myAgent, 'agent-reassigned', 's-a4')] }));
    expect(engine.status.trust.stale).toBe(true);
    expect(engine.status.trust.ownMember).toBeUndefined();
    await engine.close();
  });

  test.each(['normal', 'retry', 'newer removal'] as const)('a browser host retains the latest removal decision across reload (%s)', async mode => {
    const me1 = await self(), phone = await withEnc(high);
    records.set(`room-created:${local.id}:${roomId}`, Date.now());
    let clock = Date.now();
    const { engine, until } = await engineWith();
    engine.now = () => clock;
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    const devices = [recordOf(me1, me), recordOf(phone, them, 's-phone')];
    engine.lastRosterPublishAt = 0;
    await engine.update(statusWith({ ownerId: me, members, devices }));
    await until(() => !!engine.verifiedRoster);
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human', memberId: them } });
    engine.lastRosterPublishAt = 0;
    await engine.maybePublishRoster(engine.status);
    await until(() => engine.verifiedRoster?.body.devices.some((e: RosterEntry) => e.id === phone.id));
    const lists = (e = engine) => e.verifiedRoster.body.devices.some((d: RosterEntry) => d.id === phone.id);
    // Removed by the host.
    clock += 1_000;
    await engine.noteRemoval({ deviceId: phone.id });
    engine.lastRosterPublishAt = 0;
    await engine.maybePublishRoster(engine.status);
    await until(() => !lists() && engine.verifiedRoster.body.removed.some((r: { id: string }) => r.id === phone.id));
    // Admitted again: listed by the next roster; certifying settles the admission and ends the earlier removal.
    let failCleanup = mode !== 'normal';
    let removeDuringRetry = mode === 'newer removal';
    let failedWrites = 0;
    const put = engine.put.bind(engine);
    engine.put = async (puts: [string, unknown][], deletes?: string[]) => {
      const cleanup = puts.some(([key, value]) => key === engine.localRemovalsKey && Array.isArray(value) && value.length === 0);
      if (cleanup && failCleanup) {
        failedWrites++;
        throw new DOMException('Write aborted', 'AbortError');
      }
      await put(puts, deletes);
      if (cleanup && removeDuringRetry) {
        removeDuringRetry = false;
        clock += 1_000;
        await engine.noteRemoval({ deviceId: phone.id });
      }
    };
    clock += 1_000;
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human', memberId: them } });
    engine.lastRosterPublishAt = 0;
    await engine.maybePublishRoster(engine.status);
    await until(() => lists());
    await until(() => !engine.certifying);
    await engine.maybeCertify(engine.status);
    if (failCleanup) {
      expect(failedWrites).toBeGreaterThan(0);
      expect(engine.vouches.some((v: { device?: { id: string } }) => v.device?.id === phone.id)).toBe(true);
      expect(engine.localRemovals).toEqual(records.get(engine.localRemovalsKey));
      expect(engine.localRemovals.some((r: { id: string }) => r.id === phone.id)).toBe(true);
      failCleanup = false;
      await engine.maybeCertify(engine.status);
    }
    if (mode === 'newer removal') {
      expect(engine.localRemovals).toEqual(records.get(engine.localRemovalsKey));
      expect(engine.localRemovals).toContainEqual(expect.objectContaining({ id: phone.id, at: clock }));
      await engine.close();
      const again = await engineWith();
      expect(again.engine.localRemovals).toContainEqual(expect.objectContaining({ id: phone.id, at: clock }));
      await again.engine.close();
      return;
    }
    expect(engine.vouches.some((v: { device?: { id: string } }) => v.device?.id === phone.id)).toBe(false);
    expect(engine.localRemovals.some((r: { id: string }) => r.id === phone.id)).toBe(false);
    const signed = engine.verifiedRoster;
    await engine.close();
    // Reloaded: nothing brings the removal back.
    const again = await engineWith();
    again.engine.now = () => clock;
    expect(again.engine.localRemovals.some((r: { id: string }) => r.id === phone.id)).toBe(false);
    await again.engine.update(statusWith({ ownerId: me, members, devices, roster: signed }));
    await again.until(() => !!again.engine.verifiedRoster);
    again.engine.lastRosterPublishAt = 0;
    await again.engine.maybePublishRoster(again.engine.status);
    expect(lists(again.engine)).toBe(true);
    expect(again.engine.verifiedRoster.body.version).toBe(signed.body.version);
    // Removed again after the admission: it stays out.
    clock += 1_000;
    await again.engine.noteRemoval({ deviceId: phone.id });
    again.engine.lastRosterPublishAt = 0;
    await again.engine.maybePublishRoster(again.engine.status);
    await again.until(() => !lists(again.engine));
    await again.engine.close();
  });

  test('a device certified against the roster by the host\'s device is trusted; one certified by a member without the authority is not', async () => {
    const me1 = await self(), host = await withEnc(high), phone = await withEnc(high2);
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(phone, them, 's-phone')];
    // This device (member `me`, not the host) certifying a device of `them`: refused, and said once.
    const { engine, errors } = await engineWith();
    await engine.update(statusWith({ roster, devices, delegations: [await certify(me1, entryOf(phone, them), roster)] }));
    expect(engine.trust.has(phone.id)).toBe(false);
    expect(engine.peers.has(phone.id)).toBe(false);
    expect(errors.some(e => e.includes('Ignored a certificate'))).toBe(true);
    expect(engine.status.trust).toMatchObject({ unconfirmed: [phone.id] });
    expect(engine.status.trust.certified).toBeUndefined();
    // The host's own device certifying it.
    await engine.update(statusWith({ roster, devices, delegations: [await certify(host, entryOf(phone, them), roster)] }));
    expect(engine.trust.has(phone.id)).toBe(true);
    expect(engine.trust.isDelegated(phone.id)).toBe(true);
    expect(engine.peers.has(phone.id)).toBe(true);
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id).sort()).toEqual([host.id, phone.id].sort());
    expect(engine.isVfsPeerAuthorized(phone.id, true)).toBe(true);
    expect(engine.status.trust.unconfirmed).toEqual([]);
    // Trusted on the certificate alone, which the page shows as linked and not listed yet (device-listing.ts).
    expect(engine.status.trust.certified).toEqual([phone.id]);
    // The service stops listing it: it is gone (the service may take trust away, never add it).
    await engine.update(statusWith({ roster, devices: devices.slice(0, 2), delegations: [await certify(host, entryOf(phone, them), roster)] }));
    expect(engine.trust.has(phone.id)).toBe(false);
    expect(engine.status.trust.certified).toBeUndefined();
    await engine.close();
  });

  test('after a reload, an older roster and another roster under the same version are refused: a removal stays', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)]);
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: v1, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
    const first = await engineWith();
    await first.engine.update(statusWith({ roster: v1, devices }));
    await first.engine.update(statusWith({ roster: v2, devices }));
    expect(first.engine.verifiedRoster.body.version).toBe(2);
    await first.engine.close();

    const next = await engineWith();
    expect(next.engine.verifiedRoster?.body.version).toBe(2);
    await next.engine.update(statusWith({ roster: v1, devices }));
    expect(next.engine.verifiedRoster.body.version).toBe(2);
    expect(next.engine.trust.has(gone.id)).toBe(false);
    expect(next.engine.peers.has(gone.id)).toBe(false);
    expect(next.errors.some(e => e.includes('older room roster'))).toBe(true);
    const fork = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)], { prev: v1 });
    await next.engine.update(statusWith({ roster: fork, devices }));
    expect(next.engine.verifiedRoster).toEqual(v2);
    expect(next.engine.trust.has(gone.id)).toBe(false);
    expect(next.errors.some(e => e.includes('differs from the one this device holds'))).toBe(true);
    await next.engine.close();
  });

  /** A two-person room: `them`'s device hosts v1, then hands the room to this device in v2 (signed by the host before). */
  async function handoff() {
    const me1 = await self(), host = await withEnc(high);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const v2 = await signRoster({ v: 1, room: roomId, version: 2, prev: await hashRosterBody(v1.body), at: Date.now() + 1, host: me1.id,
      devices: [entryOf(me1, me), entryOf(host, them)].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, host.sign);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    return { me1, host, v1, v2, devices };
  }

  test('a reload right after a host transfer keeps the verified handoff roster, and still refuses the roster before it', async () => {
    const { v1, v2, devices } = await handoff();
    const first = await engineWith();
    // `them` still owns the room in the service's records: this device does not publish a roster here.
    await first.engine.update(statusWith({ roster: v1, devices }));
    await first.engine.update(statusWith({ roster: v2, devices }));
    expect(first.engine.verifiedRoster).toEqual(v2);
    await first.engine.close();

    const next = await engineWith();
    expect(next.engine.verifiedRoster).toEqual(v2);
    expect(next.engine.trust.anchored).toBe(true);
    await next.engine.update(statusWith({ roster: v1, devices }));
    expect(next.engine.verifiedRoster).toEqual(v2);
    expect(next.errors.some(e => e.includes('older room roster'))).toBe(true);
    await next.engine.close();
  });

  test("a reload with a pinned link after a host transfer resumes at the new host, and the new host's next roster verifies", async () => {
    const { me1, host, v1, v2, devices } = await handoff();
    const first = await engineWith({ hostPin: host.id.slice(0, 32) });
    await first.engine.update(statusWith({ roster: v1, devices }));
    await first.engine.update(statusWith({ roster: v2, devices }));
    await first.engine.close();
    const next = await engineWith({ hostPin: host.id.slice(0, 32) });
    expect(next.engine.verifiedRoster).toEqual(v2);
    const v3 = await rosterBy(me1, 3, [entryOf(me1, me), entryOf(host, them)], { prev: v2 });
    await next.engine.update(statusWith({ roster: v3, devices }));
    expect(next.engine.verifiedRoster).toEqual(v3);
    await next.engine.close();
  });

  test('a kept handoff roster without the roster before it is no anchor, and the roster before it is still refused', async () => {
    const { v1, v2, devices } = await handoff();
    // Only the handoff roster kept (its predecessor lost): it does not verify on its own.
    records.set(`roster-history:${local.id}:${roomId}`, [v2]);
    const { engine } = await engineWith();
    expect(engine.verifiedRoster).toBeUndefined();
    await engine.update(statusWith({ roster: v1, devices }));
    expect(engine.verifiedRoster).toBeUndefined();
    await engine.close();
  });

  test('a roster from another host than the link pinned is refused, and a pinned device trusts nobody until the pinned host\'s roster comes', async () => {
    const me1 = await self(), host = await withEnc(high), other = await withEnc(high2);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(other, them, 's-other')];
    const { engine, errors } = await engineWith({ hostPin: host.id.slice(0, 32) });
    // No roster yet: the service's list does not count.
    await engine.update(statusWith({ devices }));
    expect(engine.trust.anchored).toBe(true);
    expect(engine.peers.size).toBe(0);
    expect(engine.isVfsPeerAuthorized(host.id, false)).toBe(false);
    expect(engine.status.trust).toMatchObject({ unconfirmed: [host.id, other.id], waiting: true });
    // A roster signed by another device than the pinned host.
    const forged = await rosterBy(other, 1, [entryOf(me1, me), entryOf(other, them)]);
    await engine.update(statusWith({ roster: forged, devices }));
    expect(engine.verifiedRoster).toBeUndefined();
    expect(engine.peers.size).toBe(0);
    expect(errors.some(e => e.includes('Ignored a room roster'))).toBe(true);
    // The pinned host's roster.
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    await engine.update(statusWith({ roster, devices }));
    expect(engine.verifiedRoster).toEqual(roster);
    expect(engine.peers.has(host.id)).toBe(true);
    expect(engine.peers.has(other.id)).toBe(false);
    await engine.close();
  });

  test('a first roster that does not list this device is not taken: it waits for the host, trusting nobody, and says so', async () => {
    const me1 = await self(), host = await withEnc(high);
    const roster = await rosterBy(host, 1, [entryOf(host, them)]);
    const { engine, errors } = await engineWith();
    await engine.update(statusWith({ roster, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
    // Not its first roster: an old roster the service keeps serving a device that holds none would stay its floor.
    expect(engine.verifiedRoster).toBeUndefined();
    expect(engine.status.trust).toMatchObject({ unconfirmed: [host.id], waiting: true });
    expect(errors.some(e => e.includes('does not list this device'))).toBe(true);
    expect(engine.peers.size).toBe(0);
    // The host's next roster lists it: taken, and its devices are peers.
    const next = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them)], { prev: roster });
    await engine.update(statusWith({ roster: next, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
    expect(engine.verifiedRoster?.signature).toBe(next.signature);
    expect(engine.status.trust).toMatchObject({ unconfirmed: [] });
    expect(engine.status.trust.waiting).toBeUndefined();
    expect([...engine.peers.keys()]).toEqual([host.id]);
    await engine.close();
  });

  test('a person who is not the host certifies nothing: the key a link answer names comes from the room service', async () => {
    const me1 = await self(), host = await withEnc(high), planted = await withEnc(high2);
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    // The service answers this person's link with a key of its own making, listed under this person's member.
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(planted, me, 's-planted')];
    const { engine, calls } = await engineWith();
    await engine.update(statusWith({ roster, devices }));
    await engine.vouch({ device: { id: planted.id, publicKey: planted.publicKey } });
    await engine.update(statusWith({ roster, devices }));
    await Bun.sleep(30);
    expect(engine.vouches).toEqual([]);
    expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    expect(engine.trust.has(planted.id)).toBe(false);
    await engine.close();
  });

  test("a host's device that does not sign certifies nothing a phone pairing's preview or revoke answer names, and vouches for nothing", async () => {
    // `me` owns the room; the roster is signed by another device of `me`'s, so this one certifies what it admits instead.
    const me1 = await self(), hostDev = await withEnc(high), planted = await withEnc(high2);
    const roster = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    // The service lists a key of its own under the host's member, and names it as linked and admitted in its answers.
    const devices = [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(planted, me, 's-planted')];
    const { engine, calls } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    const answer = { preview: { requestId: 'r1', label: 'Phone', publicKey: planted.publicKey, deviceId: planted.id, expiresAt: Date.now() + 60_000 },
      revoked: 1, admitted: true, linked: { id: planted.id, publicKey: planted.publicKey } };
    const api = { command: async () => answer } as unknown as BrowserApi;
    const source = new BrowserSource(api, 15, 100, 15);
    (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(roomId, engine);
    const preview = await source.command('link', roomId, { pairing: 'L'.repeat(43), phone: true, preview: true });
    const revoke = await source.command('link', roomId, { pairing: 'L'.repeat(43), phone: true, revoke: true });
    // The page gets only what each reads: the preview, the count withdrawn.
    expect(preview).toEqual({ preview: answer.preview });
    expect(revoke).toEqual({ revoked: 1 });
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    await Bun.sleep(50);
    expect(engine.vouches).toEqual([]);
    expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    expect(engine.trust.has(planted.id)).toBe(false);
    await engine.close();
  });

  test("a device of the host's that admitted a device certifies it against the roster, and members take the certificate", async () => {
    // `me` owns the room; the roster is signed by another device of `me`'s, so this one does not publish rosters itself.
    const me1 = await self(), hostDev = await withEnc(high), phone = await withEnc(high2);
    const roster = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    const devices = [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(phone, them, 's-phone')];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human' } });
    await until(() => calls.some(c => c.action === 'roster-delegate'));
    const sent = calls.find(c => c.action === 'roster-delegate')!.payload.entry;
    expect(sent.cert).toMatchObject({ by: local.id, base: { version: 1 } });
    expect(await verifyDelegatedRosterEntry(sent, roster, roomId, { requireBase: true })).toEqual({ ok: true });
    await engine.update(statusWith({ ownerId: me, roster, devices, delegations: [sent] }));
    expect(engine.trust.has(phone.id)).toBe(true);
    expect(calls.some(c => c.action === 'roster-publish')).toBe(false);
    await engine.close();
  });

  test("a device this person linked is vouched for under the member the verified roster lists this device as, never the member the service reports for it; with no roster, nothing is recorded", async () => {
    // `me` owns the room; another device of `me`'s signs the roster. The service reports this device under `them`.
    const me1 = await self(), hostDev = await withEnc(high), phone = await withEnc(high2);
    const roster = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    const { engine, calls } = await engineWith();
    // No verified roster yet: a link this device made records nothing (whatever member the service names).
    await engine.update(statusWith({ ownerId: me, memberId: them, devices: [recordOf(me1, them), recordOf(hostDev, me, 's-host')] }));
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, bound: true });
    expect(engine.vouches).toEqual([]);
    // With the roster: the vouch is under `me`, as the roster lists this device.
    const misreported = statusWith({ ownerId: me, memberId: them, roster, devices: [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(phone, them, 's-phone')] });
    await engine.update(misreported);
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, bound: true });
    expect(engine.vouches).toMatchObject([{ device: { id: phone.id }, member: { memberId: me, role: 'human' }, bound: true }]);
    // The service lists the phone under `them`: no certificate puts it there.
    await engine.update(misreported);
    await Bun.sleep(30);
    expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    await engine.close();
  });

  test('a held device certifies nothing against the roster it holds; once the hold lifts it does', async () => {
    const me1 = await self(), hostDev = await withEnc(high), phone = await withEnc(high2);
    const roster = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    const devices = [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(phone, them, 's-phone')];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    // Held (here: the service served a roster dated past this device's clock), the roster it holds may not be the room's.
    engine.rosterAhead = Date.now();
    expect(engine.rosterHeld()).toBe(true);
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human' } });
    for (let i = 0; i < 3; i++) await engine.update(statusWith({ ownerId: me, roster, devices }));
    await Bun.sleep(30);
    expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    engine.rosterAhead = undefined;
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    await until(() => calls.some(c => c.action === 'roster-delegate'));
    await engine.close();
  });

  test('round 8: a hold that starts while a certificate is being made (a relink keeps the same roster) stops it before it is delivered; a later status certifies', async () => {
    const me1 = await self(), hostDev = await withEnc(high), phone = await withEnc(high2);
    const roster = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    const devices = [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(phone, them, 's-phone')];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    // The hold starts after maybeCertify asked, as the certificate is being made: the verified roster stays the same object.
    const save = engine.savePinnedVouches.bind(engine);
    let started = false;
    engine.savePinnedVouches = async () => { await save(); if (!started) { started = true; engine.rosterRelink = true; } };
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human' } });
    await until(() => started);
    await Bun.sleep(30);
    expect(engine.verifiedRoster).toBe(roster);
    expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    engine.rosterRelink = false;
    await engine.update(statusWith({ ownerId: me, roster, devices }));
    await until(() => calls.some(c => c.action === 'roster-delegate'));
    expect(calls.find(c => c.action === 'roster-delegate')!.payload.entry.cert).toMatchObject({ by: local.id, base: { version: 1 } });
    await engine.close();
  });

  for (const answer of ['400', '409'] as const) {
    test(`a certificate the service refuses as made for an older roster (${answer}) has lapsed: no error, not sent again under that roster, made once more against the next`, async () => {
      const me1 = await self(), hostDev = await withEnc(high), phone = await withEnc(high2);
      const v1 = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
      const devices = [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(phone, them, 's-phone')];
      const delegate = (payload: { entry: { cert: { base: { version: number } } } }) => {
        if (payload.entry.cert.base.version > 1) return {};
        throw answer === '400'
          ? Object.assign(new Error('Delegated entry was made for roster version 1, not 2'), { status: 400 })
          : Object.assign(new Error('A newer roster was already published. Refresh and try again.'), { status: 409, code: 'stale-roster' });
      };
      const { engine, calls, errors, until } = await engineWith({ delegate });
      await engine.update(statusWith({ ownerId: me, roster: v1, devices }));
      await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human' } });
      const sent = () => calls.filter(c => c.action === 'roster-delegate').map(c => c.payload.entry.cert.base.version as number);
      await until(() => sent().length >= 1);
      // Statuses go on under v1: the lapsed certificate is not made again for it.
      for (let i = 0; i < 4; i++) await engine.update(statusWith({ ownerId: me, roster: v1, devices }));
      await Bun.sleep(30);
      expect(sent()).toEqual([1]);
      expect(errors).toEqual([]);
      // The host's v2: made again, once, against it.
      const v2 = await rosterBy(hostDev, 2, [entryOf(me1, me), entryOf(hostDev, me)], { prev: v1 });
      await engine.update(statusWith({ ownerId: me, roster: v2, devices }));
      await until(() => sent().length >= 2);
      for (let i = 0; i < 3; i++) await engine.update(statusWith({ ownerId: me, roster: v2, devices }));
      await Bun.sleep(30);
      expect(sent()).toEqual([1, 2]);
      await engine.close();
    });
  }

  test('a certificate is not made while the room service holds a newer roster than this device verified', async () => {
    const me1 = await self(), hostDev = await withEnc(high), phone = await withEnc(high2);
    const v1 = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    const v2 = await rosterBy(hostDev, 2, [entryOf(me1, me), entryOf(hostDev, me)], { prev: v1 });
    const devices = [recordOf(me1, me), recordOf(hostDev, me, 's-host'), recordOf(phone, them, 's-phone')];
    const { engine, calls } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster: v1, devices }));
    // The service now serves v2, which this device has not taken (yet): nothing is certified against v1.
    const { certifyAdmitted } = await import('./roster-publish');
    let delivered = 0;
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, decided: true, member: { role: 'human' } });
    await Bun.sleep(30);
    calls.length = 0;
    engine.certified.clear();
    await certifyAdmitted({
      roomId, deviceId: local.id, roster: v1, status: statusWith({ ownerId: me, roster: v2, devices }) as never, now: Date.now(),
      vouches: () => engine.vouches, setVouches: () => {}, saveVouches: async () => {}, proves: async () => true, live: () => true,
      trust: () => engine.trust, vouchHolds: () => true, savePinnedVouches: async () => {}, certified: new Set<string>(), signFn: engine.signFn,
      deliver: async () => { delivered++; },
    });
    expect(delivered).toBe(0);
    await engine.close();
  });

  test('a device signs no roster as host on the service\'s word: not when the service names it owner and hides the host, nor without a roster in a room that has one', async () => {
    // The roster's host is another member's device; this device is in it as `me`.
    const me1 = await self(), hostDev = await withEnc(high);
    const v1 = await rosterBy(hostDev, 1, [entryOf(hostDev, them), entryOf(me1, me)]);
    const { engine, calls } = await engineWith();
    await engine.update(statusWith({ roster: v1, devices: [recordOf(me1, me), recordOf(hostDev, them, 's-host')] }));
    expect(engine.verifiedRoster?.signature).toBe(v1.signature);
    // The service now says this device's member owns the room, and leaves the host out of the room's devices.
    for (let i = 0; i < 3; i++) {
      engine.lastRosterPublishAt = 0;
      await engine.update(statusWith({ ownerId: me, roster: v1, devices: [recordOf(me1, me)] }));
      await Bun.sleep(20);
    }
    expect(calls.some(c => c.action === 'roster-publish')).toBe(false);
    // A roster this device signed as host anyway, after the host's, is refused by a device anchored at the host's.
    const usurped = await rosterBy(me1, 2, [entryOf(me1, me)], { prev: v1 });
    await engine.update(statusWith({ ownerId: me, roster: usurped, devices: [recordOf(me1, me)] }));
    expect(engine.verifiedRoster?.signature).toBe(v1.signature);
    expect(engine.roster()?.body.host).toBe(hostDev.id);
    await engine.close();

    // No roster held (nothing kept either), and the service serves one this device cannot verify: it does not start a
    // chain of its own.
    records.clear();
    const fresh = await engineWith();
    const tampered = { ...v1, body: { ...v1.body, at: v1.body.at + 1 } };
    for (let i = 0; i < 3; i++) {
      fresh.engine.lastRosterPublishAt = 0;
      await fresh.engine.update(statusWith({ ownerId: me, roster: tampered, devices: [recordOf(me1, me)] }));
      await Bun.sleep(20);
    }
    expect(fresh.engine.verifiedRoster).toBeUndefined();
    expect(fresh.calls.some(c => c.action === 'roster-publish')).toBe(false);
    // In a room whose service serves no roster, the owner's device starts the first one, only if it made the room here.
    fresh.engine.lastRosterPublishAt = 0;
    await fresh.engine.update(statusWith({ ownerId: me, devices: [recordOf(me1, me)] }));
    await Bun.sleep(20);
    expect(fresh.calls.some(c => c.action === 'roster-publish')).toBe(false);
    records.set(`room-created:${local.id}:${roomId}`, Date.now());
    fresh.engine.lastRosterPublishAt = 0;
    await fresh.engine.update(statusWith({ ownerId: me, devices: [recordOf(me1, me)] }));
    await fresh.until(() => fresh.calls.some(c => c.action === 'roster-publish'));
    expect(fresh.calls.find(c => c.action === 'roster-publish')!.payload.roster.body).toMatchObject({ version: 1, host: local.id });
    await fresh.engine.close();
  });

  test('the host does not list a device its roster removed (revoked or not, whatever the service reports) when the service lists it again or a link names it, only after deciding on it again', async () => {
   for (const revoked of [true, false]) {
    records.clear();
    const me1 = await self(), guest = await withEnc(high);
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(guest, them)], { at: Date.now() - 10_000 });
    const v2 = await rosterBy(me1, 2, [entryOf(me1, me)], { prev: v1, removed: [{ id: guest.id, at: Date.now() - 5_000, revoked }], at: Date.now() - 5_000 });
    // The service reports the removal with the flag flipped: a revoked device as one that left, and the other way round.
    const formerDevices = [{ id: guest.id, publicKey: guest.publicKey, memberId: them, retiredAt: Date.now() - 5_000, ...(revoked ? {} : { revoked: true }) }];
    const devices = [recordOf(me1, me), recordOf(guest, them, 's-guest')];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster: v1, devices: [recordOf(me1, me)] }));
    await engine.update(statusWith({ ownerId: me, roster: v2, devices, formerDevices }));
    await Bun.sleep(30);
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    expect(published().every(r => !r.body.devices.some(d => d.id === guest.id))).toBe(true);
    expect(engine.trust.has(guest.id)).toBe(false);
    // A link whose answer names the removed device under a member (the room service's word, not a decision on it): still out.
    await engine.vouch({ device: { id: guest.id, publicKey: guest.publicKey }, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, roster: engine.verifiedRoster, devices, formerDevices }));
    await Bun.sleep(30);
    expect(published().every(r => !r.body.devices.some(d => d.id === guest.id))).toBe(true);
    expect(engine.trust.has(guest.id)).toBe(false);
    // The host decides on its request again (from this device): the next roster lists it.
    await engine.vouch({ device: { id: guest.id, publicKey: guest.publicKey }, decided: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, roster: engine.verifiedRoster, devices }));
    await until(() => published().some(r => r.body.devices.some(d => d.id === guest.id)));
    const relisted = published().find(r => r.body.devices.some(d => d.id === guest.id))!;
    expect(relisted.body.removed.some(r => r.id === guest.id)).toBe(false);
    await engine.close();
   }
  });
  test("the host's own link of its desktop app after a removal, on the key it checked, lists the app again; anyone else's decision records none", async () => {
    records.clear();
    const me1 = await self(), app = await withEnc(high);
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(app, me)], { at: Date.now() - 10_000 });
    const v2 = await rosterBy(me1, 2, [entryOf(me1, me)], { prev: v1, removed: [{ id: app.id, at: Date.now() - 5_000, revoked: false }], at: Date.now() - 5_000 });
    const devices = [recordOf(me1, me), recordOf(app, me, 's-app')];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ ownerId: me, roster: v1, devices: [recordOf(me1, me)] }));
    await engine.update(statusWith({ ownerId: me, roster: v2, devices }));
    await Bun.sleep(30);
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    expect(published().every(r => !r.body.devices.some(d => d.id === app.id))).toBe(true);
    // Add to desktop app, paired anew: the link's key checked here (command-flow.ts afterCommand), with no member given.
    await engine.vouch({ device: { id: app.id, publicKey: app.publicKey }, decided: true, bound: true });
    expect(engine.vouches.find((v: any) => v.device?.id === app.id)).toMatchObject({ decided: true, bound: true, member: { memberId: me } });
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, roster: engine.verifiedRoster, devices }));
    await until(() => published().some(r => r.body.devices.some(d => d.id === app.id)));
    await engine.close();
    // A device not of the host's records a checked link as checked, never as a decision: no removal is undone by it.
    const { withAdmission } = await import('./roster-publish');
    const admitted = withAdmission([], { device: { id: app.id, publicKey: app.publicKey }, decided: true, bound: true }, { host: false, bound: true, at: 1, memberId: them });
    expect(admitted).toEqual([{ at: 1, device: { id: app.id, publicKey: app.publicKey }, member: { memberId: them, role: 'human' }, bound: true }]);
  });
  test("the host's own checked link after it removed its desktop app ends that removal, across a restart; a removal decided after the link stays", async () => {
    records.clear();
    const me1 = await self(), app = await withEnc(high);
    records.set(`room-created:${local.id}:${roomId}`, Date.now());
    let clock = Date.now();
    const { engine, until } = await engineWith();
    engine.now = () => clock;
    const members = [{ id: me, name: 'Me', role: 'human' }];
    const devices = [recordOf(me1, me), recordOf(app, me, 's-app')];
    const lists = (e = engine) => e.verifiedRoster.body.devices.some((d: RosterEntry) => d.id === app.id);
    const publish = async (e = engine) => { e.lastRosterPublishAt = 0; await e.maybePublishRoster(e.status); };
    // Linked once and listed.
    engine.lastRosterPublishAt = 0;
    await engine.update(statusWith({ ownerId: me, members, devices }));
    await until(() => !!engine.verifiedRoster);
    await engine.vouch({ device: { id: app.id, publicKey: app.publicKey }, decided: true, bound: true });
    await publish();
    await until(() => lists());
    await engine.maybeCertify(engine.status);
    // Removed here.
    clock += 1_000;
    await engine.noteRemoval({ deviceId: app.id });
    await publish();
    await until(() => !lists() && engine.verifiedRoster.body.removed.some((r: { id: string }) => r.id === app.id));
    // Add to desktop app, paired anew: the key checked here, no member given (command-flow.ts afterCommand).
    clock += 1_000;
    await engine.vouch({ device: { id: app.id, publicKey: app.publicKey }, decided: true, bound: true });
    await publish();
    await until(() => lists());
    // Certifying takes the admission up: it ends the earlier removal and goes.
    await engine.maybeCertify(engine.status);
    expect(engine.vouches.some((v: { device?: { id: string } }) => v.device?.id === app.id)).toBe(false);
    expect(engine.localRemovals.some((r: { id: string }) => r.id === app.id)).toBe(false);
    const signed = engine.verifiedRoster;
    await engine.close();
    // Restarted: the removal does not come back, and the app stays listed.
    const again = await engineWith();
    again.engine.now = () => clock;
    expect(again.engine.localRemovals.some((r: { id: string }) => r.id === app.id)).toBe(false);
    await again.engine.update(statusWith({ ownerId: me, members, devices, roster: signed }));
    await again.until(() => !!again.engine.verifiedRoster);
    await publish(again.engine);
    expect(lists(again.engine)).toBe(true);
    // Linked again (a roster lists the app on that link), then removed after the link before certifying took the link
    // up (held back here, as a certificate pass still running would). The removal ends the link's admission
    // (roster-gossip.ts noteRemoval), so nothing ends the removal: it stays, and the next roster leaves the app out.
    again.engine.certifying = true;
    clock += 1_000;
    await again.engine.vouch({ device: { id: app.id, publicKey: app.publicKey }, decided: true, bound: true });
    await publish(again.engine);
    expect(lists(again.engine)).toBe(true);
    clock += 1_000;
    await again.engine.noteRemoval({ deviceId: app.id });
    expect(again.engine.vouches.some((v: { device?: { id: string } }) => v.device?.id === app.id)).toBe(false);
    again.engine.certifying = false;
    await again.engine.maybeCertify(again.engine.status);
    expect(again.engine.localRemovals.some((r: { id: string }) => r.id === app.id)).toBe(true);
    await publish(again.engine);
    await again.until(() => !lists(again.engine));
    expect(lists(again.engine)).toBe(false);
    await again.engine.close();
  });
  const agentRecordOf =(d: Dev, memberId: string, proof?: string) => ({ ...recordOf(d, memberId, `s-${memberId}`), ...(proof ? { joinProof: proof } : {}) });

  test("the room link this device shares carries its link secret and the host's pin, and a request proving that secret is marked", async () => {
    const me1 = await self(), host = await withEnc(high), joiner = await withEnc(high2);
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const { engine } = await engineWith();
    await engine.update(statusWith({ roster, devices }));
    const invite: string = engine.status.trust.invite;
    const key = parseJoinKey(invite)!;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(invite).toBe(`k=${key}&h=${host.id.slice(0, 32)}`);
    expect(engine.status.trust.host).toBe(host.id);
    // Two requests: one proves the secret for its own key; the other carries a proof made for another key (the
    // service put its own key behind a real request), and a third has no proof at all.
    const good = { id: 'r-good', name: 'Ana', kind: 'person', state: 'pending', expiresAt: Date.now() + 60_000,
      device: { id: joiner.id, publicKey: joiner.publicKey, label: 'd', memberId: '', admittedAt: 0, joinProof: await joinProof(key, roomId, joiner.publicKey) } };
    const swapped = { ...good, id: 'r-swapped', device: { ...good.device, id: high.id, publicKey: high.publicKey } };
    const bare = { ...good, id: 'r-bare', device: { ...good.device, joinProof: undefined } };
    await engine.update(statusWith({ roster, devices, requests: [good, swapped, bare] }));
    expect(engine.status.trust.linkedRequests).toEqual(['r-good']);
    // The secret is kept: after a reload the same link still proves.
    await engine.close();
    const next = await engineWith();
    await next.engine.update(statusWith({ roster, devices, requests: [good] }));
    expect(next.engine.status.trust.invite).toBe(invite);
    expect(next.engine.status.trust.linkedRequests).toEqual(['r-good']);
    await next.engine.close();
  });

  test('a removal in the room retires the link secret: a request proving an older link is no longer marked, after a reload too', async () => {
    const me1 = await self(), host = await withEnc(high), joiner = await withEnc(high2), gone = await withEnc(low);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)]);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const all = [...devices, recordOf(gone, them, 's-gone')];
    const { engine } = await engineWith();
    await engine.update(statusWith({ roster: v1, devices: all }));
    const oldKey = parseJoinKey(engine.status.trust.invite)!;
    const request = async (key: string) => ({ id: 'r-1', name: 'Ana', kind: 'person', state: 'pending', expiresAt: Date.now() + 60_000,
      device: { id: joiner.id, publicKey: joiner.publicKey, label: 'd', memberId: '', admittedAt: 0, joinProof: await joinProof(key, roomId, joiner.publicKey) } });
    const before = await request(oldKey);
    // A roster with nobody newly removed keeps the secret.
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)], { prev: v1 });
    await engine.update(statusWith({ roster: v2, devices: all, requests: [before] }));
    expect(parseJoinKey(engine.status.trust.invite)).toBe(oldKey);
    expect(engine.status.trust.linkedRequests).toEqual(['r-1']);
    // The host removes a device: the links this device shared until now no longer mark a request.
    const v3 = await rosterBy(host, 3, [entryOf(me1, me), entryOf(host, them)], { prev: v2, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    await engine.update(statusWith({ roster: v3, devices, requests: [before] }));
    const newKey = parseJoinKey(engine.status.trust.invite)!;
    expect(newKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newKey).not.toBe(oldKey);
    expect(engine.status.trust.linkedRequests).toBeUndefined();
    await engine.update(statusWith({ roster: v3, devices, requests: [await request(newKey)] }));
    expect(engine.status.trust.linkedRequests).toEqual(['r-1']);
    await engine.close();
    // Kept across a reload: the old secret does not come back.
    const next = await engineWith();
    await next.engine.update(statusWith({ roster: v3, devices, requests: [before] }));
    expect(parseJoinKey(next.engine.status.trust.invite)).toBe(newKey);
    expect(next.engine.status.trust.linkedRequests).toBeUndefined();
    await next.engine.close();
  });

  test('an agent link is matched by the proof made with its secret, never by name: a key the service swaps in is not certified', async () => {
    // `me` owns the room; another device of `me`'s signs the roster, so this one certifies and does not publish.
    const me1 = await self(), hostDev = await withEnc(high), agent = await withEnc(high2);
    const roster = await rosterBy(hostDev, 1, [entryOf(me1, me), entryOf(hostDev, me)]);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: 'bot', name: 'Bot', role: 'agent', operatorId: me }];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ ownerId: me, members, roster, devices: [recordOf(me1, me), recordOf(hostDev, me, 's-host')] }));
    const key = engine.newAgentLinkKey();
    await engine.vouch({ agentLink: { name: 'Bot', key } });
    // The service lists an agent of this person's under the link's name, with a key of its own: no proof, or a proof
    // copied from the real agent (made for the real key). Neither is matched or certified.
    const realProof = await joinProof(key, roomId, agent.publicKey);
    const planted = await withEnc(low);
    for (const proof of [undefined, realProof]) {
      await engine.update(statusWith({ ownerId: me, members, roster, devices: [recordOf(me1, me), recordOf(hostDev, me, 's-host'), agentRecordOf(planted, 'bot', proof)] }));
      await Bun.sleep(30);
      expect(engine.vouches.some((v: any) => v.device)).toBe(false);
      expect(calls.some(c => c.action === 'roster-delegate')).toBe(false);
    }
    // The real agent, with its proof: matched, bound and certified.
    await engine.update(statusWith({ ownerId: me, members, roster, devices: [recordOf(me1, me), recordOf(hostDev, me, 's-host'), agentRecordOf(agent, 'bot', realProof)] }));
    await until(() => calls.some(c => c.action === 'roster-delegate'));
    expect(engine.vouches.find((v: any) => v.device)).toMatchObject({ device: { id: agent.id }, bound: true });
    const sent = calls.find(c => c.action === 'roster-delegate')!.payload.entry;
    expect(sent).toMatchObject({ id: agent.id, sign: agent.publicKey, role: 'agent', operatorId: me });
    await engine.close();
  });

  test("a person who is not the host certifies their own agent and the phone whose words they compared, and nothing they did not check", async () => {
    const me1 = await self(), host = await withEnc(high), agent = await withEnc(high2), phone = await withEnc(low);
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: 'bot', name: 'Bot', role: 'agent', operatorId: me }];
    const { engine, calls, until } = await engineWith();
    await engine.update(statusWith({ members, roster, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
    const key = engine.newAgentLinkKey();
    await engine.vouch({ agentLink: { name: 'Bot', key } });
    // A phone linked by code (no words compared): not vouched for. The phone whose words were compared: bound.
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey } });
    expect(engine.vouches.some((v: any) => v.device?.id === phone.id)).toBe(false);
    await engine.vouch({ device: { id: phone.id, publicKey: phone.publicKey }, bound: true });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), agentRecordOf(agent, 'bot', await joinProof(key, roomId, agent.publicKey)), recordOf(phone, me, 's-phone')];
    await engine.update(statusWith({ members, roster, devices }));
    await until(() => calls.filter(c => c.action === 'roster-delegate').length >= 2);
    const certified = calls.filter(c => c.action === 'roster-delegate').map(c => c.payload.entry);
    expect(certified.map(e => e.id).sort()).toEqual([agent.id, phone.id].sort());
    // Members take both: a person may certify their own devices and agents (relay-crypto checkCertAuthority).
    await engine.update(statusWith({ members, roster, devices, delegations: certified }));
    expect(engine.trust.has(agent.id)).toBe(true);
    expect(engine.trust.has(phone.id)).toBe(true);
    await engine.close();
  });

  test('the roster host lists no device the service adds on its own; it lists one it admitted, confirmed or someone certified', async () => {
    const me1 = await self(), guest = await withEnc(high), ghost = await withEnc(high2), certified = await withEnc(low);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(guest, them)], { at: Date.now() - 10_000 });
    const { engine, calls, until } = await engineWith();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    const listed = (id: string) => published().some(r => r.body.devices.some(d => d.id === id));
    const devices = [recordOf(me1, me), recordOf(guest, them, 's-guest'), recordOf(ghost, them, 's-ghost')];
    await engine.update(statusWith({ ownerId: me, members, roster: v1, devices }));
    await Bun.sleep(40);
    expect(listed(ghost.id)).toBe(false);
    // A device another of the host's... here: certified by the guest's own device for its own member, against v1.
    const cert = await certify(guest, entryOf(certified, them), engine.verifiedRoster);
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, members, roster: engine.verifiedRoster, devices: [...devices, recordOf(certified, them, 's-cert')], delegations: [cert] }));
    await until(() => listed(certified.id));
    expect(listed(ghost.id)).toBe(false);
    // The host confirms the remaining one itself, by the key it was shown: listed next.
    await engine.confirmDevices([{ id: ghost.id, publicKey: ghost.publicKey, member: { memberId: them, role: 'human' } }]);
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, members, roster: engine.verifiedRoster, devices: [...devices, recordOf(certified, them, 's-cert')] }));
    await until(() => listed(ghost.id));
    await engine.close();
  });
  test('the host confirms a device only by the key it was shown, and never a device its roster removed', async () => {
    const me1 = await self(), guest = await withEnc(high), shown = await withEnc(high2), other = await withEnc(low);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    // Admission times, as this release's host gives them (roster-stamp.ts, stampAdmissions).
    const v1 = await rosterBy(me1, 1, [admitted(entryOf(me1, me)), admitted(entryOf(guest, them))], { at: Date.now() - 10_000 });
    const v2 = await rosterBy(me1, 2, [admitted(entryOf(me1, me))], { prev: v1, removed: [{ id: guest.id, at: Date.now() - 5_000, revoked: true }], at: Date.now() - 5_000 });
    const { engine, calls: engineCalls, until: engineUntil } = await engineWith();
    const asThem = { memberId: them, role: 'human' as const };
    await engine.update(statusWith({ ownerId: me, members, roster: v1, devices: [recordOf(me1, me), recordOf(guest, them, 's-guest')] }));
    await engine.update(statusWith({ ownerId: me, members, roster: v2, devices: [recordOf(me1, me), recordOf(guest, them, 's-guest')] }));
    expect(engine.verifiedRoster.body.removed.some((r: { id: string }) => r.id === guest.id)).toBe(true);
    // By the time the host clicks, the service lists another key under the id it was shown (dropped as a record,
    // since the id is not that key's hash), or the shown id is gone and another device stands there: nothing is vouched.
    await engine.update(statusWith({ ownerId: me, members, roster: v2, devices: [recordOf(me1, me), { ...recordOf(shown, them, 's-shown'), publicKey: other.publicKey }] }));
    await engine.confirmDevices([{ id: shown.id, publicKey: shown.publicKey, member: asThem }]);
    await engine.confirmDevices([{ id: shown.id, publicKey: other.publicKey, member: asThem }]);
    expect(engine.vouches).toEqual([]);
    // The revoked device, listed again by the service and confirmed from the members list: still not vouched for.
    await engine.update(statusWith({ ownerId: me, members, roster: v2, devices: [recordOf(me1, me), recordOf(guest, them, 's-guest'), recordOf(shown, them, 's-shown')] }));
    await engine.confirmDevices([{ id: guest.id, publicKey: guest.publicKey, member: asThem }]);
    expect(engine.vouches.some((v: any) => v.device?.id === guest.id)).toBe(false);
    // The device the host was shown, under the key it was shown: vouched for, and never as a decision on a request.
    const { calls, until } = { calls: engineCalls, until: engineUntil };
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    expect(published().some(r => r.body.devices.some(d => d.id === shown.id || d.id === guest.id))).toBe(false);
    // The device the host was shown, under the key it was shown: vouched for (never as a decision on a request), so
    // the host's next roster lists it, and still not the revoked one.
    await engine.confirmDevices([{ id: shown.id, publicKey: shown.publicKey, member: asThem }]);
    expect(engine.vouches.every((v: any) => v.decided === undefined)).toBe(true);
    await until(() => published().some(r => r.body.devices.some(d => d.id === shown.id)));
    expect(published().some(r => r.body.devices.some(d => d.id === guest.id))).toBe(false);
    await engine.close();
  });

  test('the host does not list a removed device again from a vouch made before the removal; a new decision brings it back', async () => {
    const me1 = await self(), guest = await withEnc(high);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    // Admission times, as this release's host gives them (roster-stamp.ts, stampAdmissions).
    const v1 = await rosterBy(me1, 1, [admitted(entryOf(me1, me)), admitted(entryOf(guest, them))], { at: Date.now() - 10_000 });
    const v2 = await rosterBy(me1, 2, [admitted(entryOf(me1, me))], { prev: v1, removed: [{ id: guest.id, at: Date.now() - 5_000, revoked: false }], at: Date.now() - 5_000 });
    const devices = [recordOf(me1, me), recordOf(guest, them, 's-guest')];
    const { engine, calls, until } = await engineWith();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    await engine.update(statusWith({ ownerId: me, members, roster: v1, devices }));
    await engine.update(statusWith({ ownerId: me, members, roster: v2, devices: [recordOf(me1, me)] }));
    // The host's admission of it from before the removal is still kept (a stale record), and the service lists the
    // removed device again under the same key and member.
    engine.vouches = [{ at: Date.now() - 8_000, device: { id: guest.id, publicKey: guest.publicKey }, decided: true, member: { memberId: them, role: 'human' } }];
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, members, roster: engine.verifiedRoster, devices }));
    await Bun.sleep(40);
    expect(published().some(r => r.body.devices.some(d => d.id === guest.id))).toBe(false);
    expect(engine.vouches.some((v: any) => v.device?.id === guest.id)).toBe(false);
    // Confirming it from the members list does not bring it back either; deciding on its request again does.
    await engine.confirmDevices([{ id: guest.id, publicKey: guest.publicKey, member: { memberId: them, role: 'human' } }]);
    expect(engine.vouches).toEqual([]);
    await engine.vouch({ device: { id: guest.id, publicKey: guest.publicKey }, decided: true, member: { role: 'human' } });
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, members, roster: engine.verifiedRoster, devices }));
    await until(() => published().some(r => r.body.devices.some(d => d.id === guest.id)));
    await engine.close();
  });

  test('a device confirms one from the members list only as the host its verified roster names: otherwise it refuses and records nothing', async () => {
    const me1 = await self(), host = await withEnc(high), shown = await withEnc(high2);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    const asThem = { memberId: them, role: 'human' as const };
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(shown, them, 's-shown')];
    // No verified roster: the service says this person hosts the room, and that is not enough.
    const first = await engineWith();
    await first.engine.update(statusWith({ ownerId: me, members, devices }));
    expect(first.engine.verifiedRoster).toBeUndefined();
    await expect(first.engine.confirmDevices([{ id: shown.id, publicKey: shown.publicKey, member: asThem }])).rejects.toMatchObject({ code: 'device-confirm-not-host' });
    expect(first.engine.vouches).toEqual([]);
    await first.engine.close();
    // A roster names another member's device the host, whatever the service says: refused too.
    const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const second = await engineWith();
    await second.engine.update(statusWith({ ownerId: me, members, roster, devices }));
    expect(second.engine.verifiedRoster).toEqual(roster);
    await expect(second.engine.confirmDevices([{ id: shown.id, publicKey: shown.publicKey, member: asThem }])).rejects.toMatchObject({ code: 'device-confirm-not-host' });
    expect(second.engine.vouches).toEqual([]);
    await second.engine.close();
  });

  test('when the host role reaches this device by a transfer, the admissions made before it on a key the service named are dropped; checked ones stay', async () => {
    const me1 = await self(), host = await withEnc(high);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const v2 = await stepBy(host, me1, [entryOf(me1, me), entryOf(host, them)], v1);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const { engine } = await engineWith();
    await engine.update(statusWith({ members, roster: v1, devices }));
    const asThem = { memberId: them, role: 'human' as const }, at = Date.now();
    const dev = (c: string) => ({ id: c.repeat(64), publicKey: `key-${c}` });
    // Kept from before: by hand, by hand while an earlier roster named this member the host, a key checked here, and
    // agent links with and without a secret.
    engine.vouches = [
      { at, device: dev('a'), decided: true, member: asThem },
      { at, device: dev('b'), decided: true, asHost: true, member: asThem },
      { at, device: dev('c'), bound: true, member: asThem },
      { at, agentLink: { name: 'Keyed', key: engine.newAgentLinkKey(), until: at + 60_000 } },
      { at, agentLink: { name: 'Open', until: at + 60_000 } },
    ];
    await engine.update(statusWith({ members, roster: v2, devices }));
    expect(engine.verifiedRoster).toEqual(v2);
    expect(engine.vouches.map((v: any) => v.device?.id ?? v.agentLink.name)).toEqual([dev('c').id, 'Keyed']);
    // Hosting already: the next roster drops nothing, and what it confirms now is made as the host.
    engine.vouches = [{ at, device: dev('a'), decided: true, member: asThem }];
    const v3 = await stepBy(me1, me1, [entryOf(me1, me), entryOf(host, them)], v2);
    await engine.update(statusWith({ ownerId: me, members, roster: v3, devices }));
    expect(engine.verifiedRoster).toEqual(v3);
    expect(engine.vouches.map((v: any) => v.device?.id)).toEqual([dev('a').id]);
    await engine.vouch({ device: dev('d'), decided: true, member: asThem });
    expect(engine.vouches.find((v: any) => v.device?.id === dev('d').id)).toMatchObject({ asHost: true });
    await engine.close();
  });

  test('with no roster held before, the first one naming this member the host drops what was admitted by hand while no verified roster did', async () => {
    const me1 = await self(), host = await withEnc(high);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const asThem = { memberId: them, role: 'human' as const }, at = Date.now();
    const dev = (c: string) => ({ id: c.repeat(64), publicKey: `key-${c}` });
    const { engine } = await engineWith();
    // Kept from before any roster: a decision made on the service's word that this person hosts (not as the host's), one
    // made while an earlier roster named this member the host, and a key checked here.
    await engine.update(statusWith({ members, devices }));
    engine.vouches = [
      { at, device: dev('a'), decided: true, member: asThem },
      { at, device: dev('b'), decided: true, asHost: true, member: asThem },
      { at, device: dev('c'), bound: true, member: asThem }];
    // The first roster this device verifies names it the host: it never saw who hosted before.
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(host, them)]);
    await engine.update(statusWith({ ownerId: me, members, roster: v1, devices }));
    expect(engine.verifiedRoster).toEqual(v1);
    expect(engine.vouches.map((v: any) => v.device.id).sort()).toEqual([dev('b').id, dev('c').id].sort());
    await engine.close();
  });

  test('the device that made the room starts its roster, listed in it, and what it admits after is the host\'s and is listed', async () => {
    const me1 = await self(), joiner = await withEnc(high);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }];
    records.set(`room-created:${local.id}:${roomId}`, Date.now());
    const { engine, calls, until } = await engineWith();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    engine.lastRosterPublishAt = 0;
    await engine.update(statusWith({ ownerId: me, members, devices: [recordOf(me1, me)] }));
    await until(() => !!engine.verifiedRoster);
    // Its first roster is its own, lists it, and names it the host: the arrival drops nothing it had not got. Adopted when
    // signed, then delivered (roster-publish.ts): the next pass waits for that delivery to end.
    const first = engine.verifiedRoster as SignedRoster;
    await until(() => published().length > 0 && !engine.unpublished.length && !engine.publishingRoster);
    expect(first.body.host).toBe(local.id);
    expect(first.body.devices.map(d => d.id)).toContain(local.id);
    expect(engine.rosterUnlisted).toBe(false);
    // Admitted now: made as the host its roster names, and kept when its next roster lists the device.
    await engine.vouch({ device: { id: joiner.id, publicKey: joiner.publicKey }, decided: true, member: { role: 'human', memberId: them } });
    expect(engine.vouches.find((v: any) => v.device?.id === joiner.id)).toMatchObject({ asHost: true });
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    await engine.update(statusWith({ ownerId: me, members, roster: first, devices: [recordOf(me1, me), recordOf(joiner, them, 's-j')] }));
    // The host adopts the roster it signs at once and then sends it (roster-publish.ts): a later one lists the device.
    await until(() => (engine.verifiedRoster as SignedRoster).body.devices.some(d => d.id === joiner.id));
    const listing = engine.verifiedRoster as SignedRoster;
    expect(listing.body.version).toBeGreaterThan(first.body.version);
    await until(() => published().some(r => r.signature === listing.signature));
    expect(engine.vouches.some((v: any) => v.device?.id === joiner.id)).toBe(true);
    await engine.close();
  });

  // Upgrade from the released engine (origin/main at 45d29b12): what it stored is its kept rosters alone, under
  // `roster-history:<device>:<room>`, an array of signed rosters in the shape below. It kept no admissions (its host
  // listed every device the room service listed with a valid key binding), no created mark, floor or anchor host.
  test('upgrade: a host that kept its rosters keeps every device they list, admits as the host, and lists no device it never admitted', async () => {
    const me1 = await self(), guest = await withEnc(high), joiner = await withEnc(high2), stranger = await withEnc(low);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' },
      { id: 'new', name: 'New', role: 'human' }, { id: 'other', name: 'Other', role: 'human' }];
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(guest, them)], { at: Date.now() - 60_000 });
    records.set(`roster-history:${local.id}:${roomId}`, JSON.parse(JSON.stringify([v1])));
    // Also a by-hand admission without `asHost` or `bound`, as an engine from before `asHost` kept it: a host that held
    // its roster all along is no arrival (roster-check.ts hostArrival), so it is kept and listed.
    records.set(`roster-vouches:${local.id}:${roomId}`, [{ at: Date.now() - 30_000, device: { id: joiner.id, publicKey: joiner.publicKey }, decided: true, member: { role: 'human' } }]);
    const { engine, calls, until } = await engineWith();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    // The kept roster is its anchor on load: nothing lost, nothing held.
    expect(engine.verifiedRoster).toEqual(v1);
    expect(engine.rosterLost).toBe(false);
    engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
    // The service lists a device the host admitted (joiner), and one it never did (stranger), both with valid bindings.
    await engine.update(statusWith({ ownerId: me, members, roster: v1,
      devices: [recordOf(me1, me), recordOf(guest, them, 's-g'), recordOf(joiner, 'new', 's-j'), recordOf(stranger, 'other', 's-s')] }));
    await until(() => published().length > 0 && engine.verifiedRoster !== v1);
    const v2 = engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    expect(v2.body.devices.map(d => d.id).sort()).toEqual([local.id, guest.id, joiner.id].sort());
    expect(engine.vouches.map((v: any) => v.device?.id)).toEqual([joiner.id]);
    expect(engine.trust.has(stranger.id)).toBe(false);
    expect(engine.status.trust.unconfirmed).toContain(stranger.id);
    // What it admits now is the host's.
    await engine.vouch({ device: { id: stranger.id, publicKey: stranger.publicKey }, decided: true, member: { role: 'human' } });
    expect(engine.vouches.find((v: any) => v.device?.id === stranger.id)).toMatchObject({ asHost: true });
    await engine.close();
  });

  test('upgrade: a member device that kept its rosters keeps its place, and waits for nobody', async () => {
    const me1 = await self(), host = await withEnc(high);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)], { at: Date.now() - 60_000 });
    records.set(`roster-history:${local.id}:${roomId}`, JSON.parse(JSON.stringify([v1])));
    const { engine, errors } = await engineWith();
    expect(engine.verifiedRoster).toEqual(v1);
    await engine.update(statusWith({ roster: v1, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
    expect(engine.verifiedRoster).toEqual(v1);
    expect(engine.trust.has(local.id)).toBe(true);
    expect(engine.status.trust.waiting).toBeUndefined();
    expect(engine.ownMember()).toBe(me);
    expect(engine.rosterHeld()).toBe(false);
    expect(engine.peers.has(host.id)).toBe(true);
    expect(errors.filter(e => /roster/i.test(e))).toEqual([]);
    await engine.close();
  });

  test('the host lists a device it admitted only as the member it was admitted as, and keeps the member its roster gives', async () => {
    const me1 = await self(), guest = await withEnc(high), joiner = await withEnc(high2), bot = await withEnc(low);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: 'new', name: 'New', role: 'human' },
      { id: 'bot', name: 'Bot', role: 'agent', operatorId: them }, { id: 'other-bot', name: 'Other', role: 'agent', operatorId: them }];
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(guest, them)], { at: Date.now() - 10_000 });
    const { engine, calls } = await engineWith();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    const latest = () => published().at(-1)!;
    const base = [recordOf(me1, me), recordOf(guest, them, 's-guest')];
    await engine.update(statusWith({ ownerId: me, members, roster: v1, devices: base }));
    // A request admitted as a new person, and a replacement admitted as the guest's agent `bot`.
    await engine.vouch({ device: { id: joiner.id, publicKey: joiner.publicKey }, decided: true, member: { role: 'human' } });
    await engine.vouch({ device: { id: bot.id, publicKey: bot.publicKey }, decided: true, member: { memberId: 'bot', role: 'agent', operatorId: them } });
    const publish = async (devices: unknown[], ms: unknown[] = members) => {
      const before = published().length;
      engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
      await engine.update(statusWith({ ownerId: me, members: ms, roster: engine.verifiedRoster, devices }));
      for (let i = 0; i < 50 && published().length === before; i++) await Bun.sleep(10);
      return published().length === before ? engine.verifiedRoster as SignedRoster : latest();
    };
    const ids = (r: SignedRoster) => r.body.devices.map(d => d.id).sort();
    const without = [me1.id, guest.id].sort();
    // The new person's device re-presented under the host's own member, or under a member the roster already has; the
    // agent under another agent of the same operator: none listed.
    expect(ids(await publish([...base, recordOf(joiner, me, 's-j')]))).toEqual(without);
    expect(ids(await publish([...base, recordOf(joiner, them, 's-j')]))).toEqual(without);
    expect(ids(await publish([...base, recordOf(bot, 'other-bot', 's-b')]))).toEqual(without);
    // Role swap (the new member presented as an agent) and operator swap (the agent under the host as operator).
    expect(ids(await publish([...base, recordOf(joiner, 'new', 's-j')], members.map(m => m.id === 'new' ? { ...m, role: 'agent', operatorId: them } : m)))).toEqual(without);
    expect(ids(await publish([...base, recordOf(bot, 'bot', 's-b')], members.map(m => m.id === 'bot' ? { ...m, operatorId: me } : m)))).toEqual(without);
    // As admitted: both listed.
    const admitted = await publish([...base, recordOf(joiner, 'new', 's-j'), recordOf(bot, 'bot', 's-b')]);
    expect(ids(admitted)).toEqual([me1.id, guest.id, joiner.id, bot.id].sort());
    expect(admitted.body.devices.find(d => d.id === bot.id)).toMatchObject({ memberId: 'bot', role: 'agent', operatorId: them });
    // Listed now: the service moving it to the host's member, or the guest's device too, changes nothing in the roster.
    const moved = await publish([recordOf(me1, me), recordOf(guest, me, 's-guest'), recordOf(joiner, me, 's-j'), recordOf(bot, 'bot', 's-b')]);
    expect(moved.body.devices.find(d => d.id === joiner.id)).toMatchObject({ memberId: 'new', role: 'human' });
    expect(moved.body.devices.find(d => d.id === guest.id)).toMatchObject({ memberId: them, role: 'human' });
    await engine.close();
  });

  /** Rosters `from` signs after `prev`: its own (`to` itself) or a host transfer to `to`. */
  const stepBy = async (from: Dev, to: Dev, devices: RosterEntry[], prev: SignedRoster, removed: { id: string; at: number; revoked: boolean }[] = []) =>
    signRoster({ v: 1, room: roomId, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1, host: to.id,
      devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed }, from.sign);
  /** A `roster-chain` answer from the rosters a service keeps: those after `since`. */
  const chainOf = (rosters: SignedRoster[]) => (since: number) => ({ roomId, since, current: rosters.at(-1)!.body.version, steps: rosters.filter(r => r.body.version > since).map(roster => ({ roster })), complete: true });

  test('a device offline across a host transfer catches up through every roster in between, verifying each', async () => {
    const me1 = await self(), host = await withEnc(high), next = await withEnc(high2);
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(next, them)]);
    const v2 = await stepBy(host, next, [entryOf(me1, me), entryOf(host, them), entryOf(next, them)], v1);
    const v3 = await stepBy(next, next, [entryOf(me1, me), entryOf(next, them)], v2, [{ id: host.id, at: Date.now(), revoked: false }]);
    const devices = [recordOf(me1, me), recordOf(next, them, 's-next')];
    let kept = [v1];
    const { engine, errors, calls } = await engineWith({ chain: since => chainOf(kept)(since) });
    await engine.update(statusWith({ roster: v1, devices: [...devices, recordOf(host, them, 's-host')] }));
    expect(engine.verifiedRoster).toEqual(v1);
    // Back online, the service offers v3, and (before this fix) the device stayed at v1. Without v2 it still does.
    await engine.update(statusWith({ roster: v3, devices }));
    expect(engine.verifiedRoster).toEqual(v1);
    expect(errors.some(e => e.includes('The room roster could not be verified') && e.includes('keeps version 1'))).toBe(true);
    expect(calls.filter(c => c.action === 'roster-chain').map(c => c.payload)).toEqual([{ since: 1 }]);
    // The service keeps v2 and v3: every step verifies, and the device reaches v3 at the new host.
    kept = [v1, v2, v3];
    engine.rosterCatchUp = undefined;
    await engine.update(statusWith({ roster: v3, devices }));
    expect(engine.verifiedRoster).toEqual(v3);
    expect(engine.pinnedHost).toBe(next.id);
    expect(engine.trust.has(host.id)).toBe(false);
    expect(engine.trust.has(next.id)).toBe(true);
    // The handoff roster is kept beside v3: a reload resumes at v3.
    await engine.close();
    const again = await engineWith();
    expect(again.engine.verifiedRoster).toEqual(v3);
    await again.engine.close();
  });

  test('offline across two host transfers, and an old host taking the room back for a device that missed the transfer is refused', async () => {
    const me1 = await self(), a = await withEnc(high), b = await withEnc(high2), c = await withEnc(low);
    const memberB = crypto.randomUUID(), memberC = crypto.randomUUID();
    const all = [entryOf(me1, me), entryOf(a, them), entryOf(b, memberB), entryOf(c, memberC)];
    const v1 = await rosterBy(a, 1, all);
    const v2 = await stepBy(a, b, all, v1);
    const v3 = await stepBy(b, c, all, v2);
    const v4 = await stepBy(c, c, all, v3);
    const devices = [recordOf(me1, me), recordOf(a, them, 's-a'), recordOf(b, memberB, 's-b'), recordOf(c, memberC, 's-c')];
    let kept = [v1, v2, v3, v4];
    const { engine, errors } = await engineWith({ chain: since => chainOf(kept)(since) });
    await engine.update(statusWith({ roster: v1, devices }));
    await engine.update(statusWith({ roster: v4, devices }));
    expect(engine.verifiedRoster).toEqual(v4);
    expect(engine.pinnedHost).toBe(c.id);
    // Another device, still at v1, is offered a roster the old host `a` signed as v3 after handing the room to b.
    records.clear();
    const retaken = await stepBy(a, a, all, v2);
    kept = [v1, v2, retaken];
    const other = await engineWith({ chain: since => chainOf(kept)(since) });
    await other.engine.update(statusWith({ roster: v1, devices }));
    await other.engine.update(statusWith({ roster: retaken, devices }));
    expect(other.engine.verifiedRoster).toEqual(v1);
    expect(other.errors.some(e => e.includes('could not be verified') && e.includes('roster version 3'))).toBe(true);
    expect(errors.some(e => e.includes('could not be verified'))).toBe(false);
    await other.engine.close();
    await engine.close();
  });

  test('many ordinary versions in between are walked, and a withheld, forged or reordered step or a fork leaves the device at its anchor', async () => {
    const me1 = await self(), host = await withEnc(high), x = await withEnc(high2);
    const devs = [entryOf(me1, me), entryOf(host, them)];
    const chain = [await rosterBy(host, 1, devs)];
    for (let i = 0; i < 40; i++) chain.push(await stepBy(host, host, devs, chain.at(-1)!));
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host')];
    const cases: [string, (since: number) => unknown, SignedRoster][] = [
      ['withheld', since => chainOf(chain.filter(r => r.body.version !== 20))(since), chain[40]!],
      ['forged', async since => ({ steps: [{ roster: await stepBy(x, x, [entryOf(me1, me), entryOf(x, them)], chain[0]!) }], complete: true }), chain[40]!],
      ['reordered', since => ({ steps: chainOf(chain)(since).steps.reverse(), complete: true }), chain[40]!],
      ['fork', since => chainOf(chain.slice(0, 3))(since), await stepBy(host, host, [entryOf(host, them)], chain[1]!, [{ id: me1.id, at: 1, revoked: true }])],
    ];
    for (const [name, answer, target] of cases) {
      records.clear();
      const { engine, errors } = await engineWith({ chain: answer });
      await engine.update(statusWith({ roster: chain[0], devices }));
      await engine.update(statusWith({ roster: target, devices }));
      expect([name, engine.verifiedRoster.body.version]).toEqual([name, 1]);
      expect([name, errors.some(e => e.includes('could not be verified'))]).toEqual([name, true]);
      await engine.close();
    }
    records.clear();
    const { engine, calls } = await engineWith({ chain: since => ({ ...chainOf(chain)(since), steps: chainOf(chain)(since).steps.slice(0, 16), complete: false }) });
    await engine.update(statusWith({ roster: chain[0], devices }));
    await engine.update(statusWith({ roster: chain[40], devices }));
    expect(engine.verifiedRoster).toEqual(chain[40]);
    expect(calls.filter(c => c.action === 'roster-chain').map(c => c.payload.since)).toEqual([1, 17, 33]);
    await engine.close();
  });

  test('a reload in the middle of a catch-up resumes from the anchor, not from a step part of the way', async () => {
    const me1 = await self(), host = await withEnc(high), next = await withEnc(high2);
    const all = [entryOf(me1, me), entryOf(host, them), entryOf(next, them)];
    const v1 = await rosterBy(host, 1, all);
    const v2 = await stepBy(host, next, all, v1);
    const v3 = await stepBy(next, next, all, v2);
    const v4 = await stepBy(next, next, all, v3);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(next, them, 's-next')];
    // The first answer stops after the transfer, and the next one never comes (the tab closes).
    let answers = 0;
    const first = await engineWith({ chain: since => { if (answers++) throw new Error('gone'); return { steps: [{ roster: v2 }], complete: false }; } });
    await first.engine.update(statusWith({ roster: v1, devices }));
    await first.engine.update(statusWith({ roster: v4, devices }));
    expect(first.engine.verifiedRoster).toEqual(v1);
    await first.engine.close();
    const second = await engineWith({ chain: chainOf([v1, v2, v3, v4]) });
    expect(second.engine.verifiedRoster).toEqual(v1);
    await second.engine.update(statusWith({ roster: v4, devices }));
    expect(second.engine.verifiedRoster).toEqual(v4);
    expect(second.calls.find(c => c.action === 'roster-chain')!.payload).toEqual({ since: 1 });
    await second.engine.close();
  });

  test('the service backdating a removal does not bring the device back from an admission made before it (R3)', async () => {
    const me1 = await self(), x = await withEnc(high);
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: 'new', name: 'New', role: 'human' }];
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me)], { at: Date.now() - 10_000 });
    const { engine, calls } = await engineWith();
    const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
    const republish = async (fields: Record<string, unknown>) => {
      engine.lastRosterPublishAt = 0; engine.lastRosterCheck = undefined;
      await engine.update(statusWith({ ownerId: me, members, roster: engine.verifiedRoster, ...fields }));
      await Bun.sleep(40);
      for (let i = 0; i < 200 && engine.publishingRoster; i++) await Bun.sleep(5);
    };
    await engine.update(statusWith({ ownerId: me, members, roster: v1, devices: [recordOf(me1, me)] }));
    // 1. The host admits X.
    await engine.vouch({ device: { id: x.id, publicKey: x.publicKey }, decided: true, member: { role: 'human' } });
    // 2. The service lists X without its encryption key (so no roster lists it yet).
    const bare = { id: x.id, publicKey: x.publicKey, label: 'd', memberId: 'new', admittedAt: 1 };
    await republish({ devices: [recordOf(me1, me), bare] });
    // 3. The service reports X retired an hour ago: the host's next roster removes it, at the host's own time.
    await republish({ devices: [recordOf(me1, me)], formerDevices: [{ ...bare, retiredAt: Date.now() - 3_600_000, revoked: true }] });
    const removal = published().find(r => r.body.removed.some(e => e.id === x.id));
    expect(removal).toBeDefined();
    expect(removal!.body.removed.find(e => e.id === x.id)!.at).toBeGreaterThan(Date.now() - 60_000);
    expect(engine.vouches.some((v: any) => v.device?.id === x.id)).toBe(false);
    // 4. The service lists X again with a session: it stays out.
    for (let i = 0; i < 3; i++) await republish({ devices: [recordOf(me1, me), recordOf(x, 'new', 's-x')] });
    expect(published().some(r => r.body.version > removal!.body.version && r.body.devices.some(d => d.id === x.id))).toBe(false);
    expect(engine.trust.has(x.id)).toBe(false);
    await engine.close();
  });

  describe('upgrade from rosters signed before heads (kept as the release before them kept them)', () => {
    /** A roster as that release signed it: the canonical body alone, no head mark and no head. */
    const legacyBy = async (by: Dev, version: number, devices: RosterEntry[], at: number, prev?: SignedRoster): Promise<SignedRoster> => {
      const body = canonicalize({ v: 1 as const, room: roomId, version, prev: prev ? await hashRosterBody(prev.body) : '', at, host: by.id,
        devices: [...devices].sort((a, b) => a.id.localeCompare(b.id)), removed: [] });
      return { body, signature: await by.sign(body) };
    };
    /** The upgraded host's next roster over the same devices: marked and with a head, as every roster is signed now. */
    const renewedBy = async (by: Dev, previous: SignedRoster, at: number) => {
      const { hv: _, ...body } = previous.body;
      return signRoster({ ...body, version: previous.body.version + 1, at, prev: await hashRosterBody(previous.body) }, by.sign);
    };
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: 'bot', name: 'Bot', role: 'agent', operatorId: them }];
    const relayInto = (engine: any) => {
      const enqueued: { packet: any; recipients: string[] }[] = [];
      const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
        enqueuePacket(packet: any, opts: any) { enqueued.push({ packet, recipients: opts.recipients.map((r: RosterEntry) => r.id) }); return crypto.randomUUID(); } };
      engine.relayClient = fakeRelay;
      engine.createRelayClient = () => fakeRelay;
      return enqueued;
    };

    test('a member resumes its legacy anchor, crosses to the marked roster through the chain, sends, and takes no unmarked roster after', async () => {
      const me1 = await self(), host = await withEnc(high), bot = await withEnc(high2);
      const entries = [entryOf(me1, me), entryOf(host, them), { ...entryOf(bot, 'bot'), role: 'agent' as const, operatorId: them }];
      const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), { ...recordOf(bot, 'bot'), wakeable: true }];
      const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
      const l1 = await legacyBy(host, 1, entries, t0), l2 = await legacyBy(host, 2, entries, t0 + 1, l1);
      // While this member was away: the host's last renewal before it upgraded, then its first one after.
      const l3 = await legacyBy(host, 3, entries, t0 + 2, l2);
      const m4 = await renewedBy(host, l3, Date.now() - 1_000);
      const kept = [l1, l2, l3, m4];
      const chain = (since: number) => ({ steps: kept.filter(r => r.body.version > since).map(roster => ({ roster })), complete: true });
      records.set(`roster-history:${local.id}:${roomId}`, [l1, l2]);
      const { engine, calls } = await engineWith({ chain });
      expect(engine.verifiedRoster).toEqual(l2);
      // On a legacy anchor its claim has no head: others take it as unproven.
      expect(await engine.rosterClaim()).toMatchObject({ v: 2, s: '' });
      const enqueued = relayInto(engine);
      await engine.update(statusWith({ members, roster: l2, devices }));
      expect(engine.verifiedRoster).toEqual(l2);
      // The service now presents the marked roster: reached through the legacy step before it.
      await engine.update(statusWith({ members, roster: m4, devices }));
      expect(engine.verifiedRoster.body.version).toBe(4);
      expect(engine.verifiedRoster.head).toBe(m4.head);
      expect(calls.filter(c => c.action === 'roster-chain').map(c => c.payload.since)).toEqual([2]);
      expect(engine.rosterHeld()).toBe(false);
      expect(await engine.rosterClaim()).toMatchObject({ v: 4, s: m4.head });
      await engine.send('after the upgrade');
      engine.flush();
      const sent = enqueued.filter(e => e.packet?.body?.kind === 'message' && e.packet.body.text === 'after the upgrade');
      expect(sent.length).toBe(1);
      expect(sent[0]!.recipients.sort()).toEqual([host.id, bot.id].sort());
      // A legacy roster offered afterwards (a renewal of the marked one, signed without a head): refused, live and after a reload.
      const l5 = await legacyBy(host, 5, entries, Date.now(), m4);
      kept.push(l5);
      await engine.update(statusWith({ members, roster: l5, devices }));
      expect(engine.verifiedRoster.body.version).toBe(4);
      await engine.close();
      const next = await engineWith({ chain });
      expect(next.engine.verifiedRoster.body.version).toBe(4);
      await next.engine.update(statusWith({ members, roster: l5, devices }));
      expect(next.engine.verifiedRoster.body.version).toBe(4);
      await next.engine.close();
    });

    test('the host resumes its legacy anchor with no created mark, and its next renewal is marked and carries a head', async () => {
      const me1 = await self(), guest = await withEnc(high);
      const entries = [entryOf(me1, me), entryOf(guest, them)];
      const devices = [recordOf(me1, me), recordOf(guest, them, 's-guest')];
      const t0 = Date.now() - 3 * ROSTER_REFRESH_MS;
      const l1 = await legacyBy(me1, 1, entries, t0), l2 = await legacyBy(me1, 2, entries, t0 + 1, l1);
      records.set(`roster-history:${local.id}:${roomId}`, [l1, l2]);
      const { engine, calls, until } = await engineWith();
      const published = () => calls.filter(c => c.action === 'roster-publish').map(c => c.payload.roster as SignedRoster);
      expect(engine.verifiedRoster).toEqual(l2);
      await engine.update(statusWith({ ownerId: me, members, roster: l2, devices }));
      await until(() => published().length > 0);
      const m3 = published()[0]!;
      expect(m3.body.version).toBe(3);
      expect(m3.body.hv).toBe(1);
      expect(typeof m3.head).toBe('string');
      expect(m3.body.prev).toBe(await hashRosterBody(l2.body));
      expect(engine.verifiedRoster.body.version).toBe(3);
      await engine.close();
    });

    test('staleness on a legacy anchor counts from its own date: a host that does not upgrade within the window holds the room', async () => {
      const me1 = await self(), host = await withEnc(high);
      const entries = [entryOf(me1, me), entryOf(host, them)];
      const l1 = await legacyBy(host, 1, entries, Date.now() - ROSTER_STALE_MS - 60_000);
      records.set(`roster-history:${local.id}:${roomId}`, [l1]);
      const { engine } = await engineWith();
      await engine.update(statusWith({ members, roster: l1, devices: [recordOf(me1, me), recordOf(host, them, 's-host')] }));
      expect(engine.verifiedRoster).toEqual(l1);
      expect(engine.status.trust.stale).toBe(true);
      expect(engine.relayRecipients()).toEqual([]);
      await engine.close();
    });
  });

  test('an anchored device whose kept rosters are gone or unreadable stays pinned to the host it reached, and starts no roster (R6)', async () => {
    const me1 = await self(), host = await withEnc(high), other = await withEnc(high2);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(other, them, 's-other')];
    for (const kept of [[], 'not a list', [{ body: 'x' }]]) {
      records.clear();
      records.set(`roster-anchor-host:${local.id}:${roomId}`, host.id);
      records.set(`roster-history:${local.id}:${roomId}`, kept);
      const { engine, calls } = await engineWith();
      expect(engine.pinnedHost).toBe(host.id);
      expect(engine.trust.anchored).toBe(true);
      // A roster from another device, and the service naming this device's member as the owner: neither is taken.
      await engine.update(statusWith({ ownerId: me, roster: await rosterBy(other, 1, [entryOf(me1, me), entryOf(other, them)]), devices }));
      expect(engine.verifiedRoster).toBeUndefined();
      await engine.update(statusWith({ ownerId: me, devices }));
      await Bun.sleep(30);
      expect(calls.some(c => c.action === 'roster-publish')).toBe(false);
      expect(engine.peers.size).toBe(0);
      // The host it reached still verifies.
      const roster = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
      await engine.update(statusWith({ roster, devices }));
      expect(engine.verifiedRoster).toEqual(roster);
      await engine.close();
    }
  });

  test('a device whose kept rosters are lost and that holds no host pin takes no roster, says so, and stays so after a reload until a pinned link', async () => {
    const me1 = await self(), host = await withEnc(high), other = await withEnc(high2);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(other, them, 's-other')];
    const real = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const made = await rosterBy(other, 1, [entryOf(me1, me), entryOf(other, them)]);
    for (const kept of ['not a list', [{ body: 'x' }], [made]]) {
      records.clear();
      records.set(`roster-history:${local.id}:${roomId}`, kept);
      // A roster kept that does not verify again (here, one the service made, with no host kept to check it against)
      // is no anchor either.
      if (Array.isArray(kept) && kept[0] === made) records.set(`roster-history:${local.id}:${roomId}`, [{ ...made, signature: real.signature }]);
      for (let reload = 0; reload < 2; reload++) {
        const { engine, errors, calls } = await engineWith();
        expect(engine.trust.anchored).toBe(true);
        for (const roster of [made, real]) await engine.update(statusWith({ ownerId: me, roster, devices }));
        expect(engine.verifiedRoster).toBeUndefined();
        // (The kept roster's own version is refused as a fork of it before anything else.)
        expect(errors.some(e => e.startsWith('The room roster could not be verified: the rosters this device kept') || e.includes('differs from the one this device holds'))).toBe(true);
        expect(engine.status.trust).toMatchObject({ waiting: true, lost: true });
        expect(engine.peers.size).toBe(0);
        await Bun.sleep(20);
        expect(calls.some(c => c.action === 'roster-publish')).toBe(false);
        await engine.close();
      }
      // (A roster kept under version 1 that does not verify still bars another version 1: nothing older or equal returns.)
      if (Array.isArray(kept) && kept[0] === made) continue;
      // Joined again with a pinned link: only the pinned host's roster, kept from then on.
      const pinned = await engineWith({ hostPin: host.id.slice(0, 32) });
      await pinned.engine.update(statusWith({ roster: made, devices }));
      expect(pinned.engine.verifiedRoster).toBeUndefined();
      await pinned.engine.update(statusWith({ roster: real, devices }));
      expect(pinned.engine.verifiedRoster).toEqual(real);
      expect(pinned.engine.status.trust.lost).toBeUndefined();
      await pinned.engine.close();
      const after = await engineWith();
      expect(after.engine.verifiedRoster).toEqual(real);
      await after.engine.close();
    }
  });

  test('a saved host pin this device can no longer use (a legacy short pin, a damaged value, a read that fails) is no pin and no lack of one: no roster until a pinned link', async () => {
    const me1 = await self(), host = await withEnc(high), other = await withEnc(high2);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(other, them, 's-other')];
    const real = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const made = await rosterBy(other, 1, [entryOf(me1, me), entryOf(other, them)]);
    const pinKey = `host-pin:${local.id}:${roomId}`;
    const cases: [string, () => void][] = [
      ['a legacy 8-hex pin', () => records.set(pinKey, host.id.slice(0, 8))],
      ['a legacy 16-hex pin', () => records.set(pinKey, host.id.slice(0, 16))],
      ['a damaged value', () => records.set(pinKey, { pin: host.id })],
      ['a pin in capitals', () => records.set(pinKey, host.id.slice(0, 32).toUpperCase())],
      ['a read that fails', () => { records.set(pinKey, host.id.slice(0, 32)); fakeStorage.failReads.add(pinKey); }],
    ];
    for (const [name, damage] of cases) {
      records.clear(); fakeStorage.failReads.clear();
      damage();
      const { engine, errors } = await engineWith();
      expect([name, engine.pinnedHost]).toEqual([name, undefined]);
      expect([name, engine.trust.anchored]).toEqual([name, true]);
      // Not trust on first use: neither the service's own roster nor the real one is taken.
      for (const roster of [made, real]) await engine.update(statusWith({ roster, devices }));
      expect([name, engine.verifiedRoster]).toEqual([name, undefined]);
      expect(errors.some(e => e.startsWith('The room roster could not be verified'))).toBe(true);
      expect(engine.status.trust).toMatchObject({ waiting: true, lost: true });
      expect(engine.peers.size).toBe(0);
      await engine.close();
      fakeStorage.failReads.clear();
      // A link with a full pin brings it back, and the pin it carries replaces the one that could not be used.
      const pinned = await engineWith({ hostPin: host.id.slice(0, 32) });
      await pinned.engine.update(statusWith({ roster: made, devices }));
      expect(pinned.engine.verifiedRoster).toBeUndefined();
      await pinned.engine.update(statusWith({ roster: real, devices }));
      expect([name, pinned.engine.verifiedRoster]).toEqual([name, real]);
      expect(records.get(pinKey)).toBe(host.id.slice(0, 32));
      await pinned.engine.close();
    }
    // Never saved at all: the first roster is taken, as before (trust on first use is for a device that never had a pin).
    records.clear();
    const fresh = await engineWith();
    await fresh.engine.update(statusWith({ roster: real, devices }));
    expect(fresh.engine.verifiedRoster).toEqual(real);
    await fresh.engine.close();
  });

  test('round 8: with no pin kept (a room this device made, or one joined without a pin), a link naming another host than the verified one is not taken and its pin never kept', async () => {
    const me1 = await self(), host = await withEnc(high), other = await withEnc(high2);
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(other, them, 's-other')];
    const real = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them)]);
    const made = await rosterBy(other, 2, [entryOf(me1, me), entryOf(other, them)]);
    const pinKey = `host-pin:${local.id}:${roomId}`;
    records.clear();
    const first = await engineWith();
    await first.engine.update(statusWith({ roster: real, devices }));
    expect(first.engine.verifiedRoster).toEqual(real);
    await first.engine.close();
    expect(records.has(pinKey)).toBe(false);
    // Removed from the list and opened again from a link that names another host.
    const { engine, errors, codes } = await engineWith({ hostPin: other.id.slice(0, 32) });
    await Bun.sleep(20);
    expect(records.has(pinKey)).toBe(false);
    expect(engine.pinnedHost).toBe(host.id);
    expect(errors.some(e => e.includes('names another host'))).toBe(true);
    // Said with its code, which the page shows in the reader's language (R8-7).
    expect(codes).toContain('link-pin-other');
    await engine.update(statusWith({ roster: made, devices }));
    expect(engine.verifiedRoster).toEqual(real);
    await engine.close();
    records.clear();
  });

  test('the highest roster version a device accepted outlives its history: an older roster from the same host is refused, and an unreadable mark refuses every roster', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2);
    const withGone = [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)], without = [entryOf(me1, me), entryOf(host, them)];
    const v1 = await rosterBy(host, 1, withGone), v2 = await rosterBy(host, 2, withGone, { prev: v1 }), v3 = await rosterBy(host, 3, withGone, { prev: v2 });
    const v4 = await rosterBy(host, 4, without, { prev: v3 }), v5 = await rosterBy(host, 5, without, { prev: v4 }), v6 = await rosterBy(host, 6, without, { prev: v5 });
    const devices = [recordOf(me1, me), recordOf(host, them, 's-host'), recordOf(gone, them, 's-gone')];
    const historyKey = `roster-history:${local.id}:${roomId}`, highKey = `roster-high:${local.id}:${roomId}`;
    // Accepts v5 under the pin, and keeps the mark beside the anchor.
    const first = await engineWith({ hostPin: host.id.slice(0, 32) });
    await first.engine.update(statusWith({ roster: v5, devices }));
    expect(first.engine.verifiedRoster).toEqual(v5);
    await first.engine.close();
    expect(records.get(highKey)).toBe(5);
    for (const kept of ['not a list', [], [{ body: 'x' }]]) {
      records.set(historyKey, kept);
      const { engine, errors } = await engineWith();
      expect(engine.pinnedHost).toBe(host.id);
      // v3, which the host did sign and which still lists the removed device, is refused under the floor.
      await engine.update(statusWith({ roster: v3, devices }));
      expect(engine.verifiedRoster).toBeUndefined();
      expect(errors.join('|')).toContain('Ignored an older room roster (version 3) from the room service: this device already holds version 5.');
      expect(engine.trust.has(gone.id)).toBe(false);
      expect(engine.peers.has(gone.id)).toBe(false);
      expect(records.get(historyKey)).toEqual(kept);
      await engine.close();
    }
    // The mark itself unreadable (or damaged), with no kept roster that verifies: every roster is refused, a newer one too.
    for (const damage of [() => records.set(highKey, 'five'), () => fakeStorage.failReads.add(highKey)]) {
      records.set(historyKey, 'not a list'); records.set(highKey, 5); fakeStorage.failReads.clear();
      damage();
      const { engine, errors } = await engineWith();
      for (const roster of [v3, v6]) await engine.update(statusWith({ roster, devices }));
      expect(engine.verifiedRoster).toBeUndefined();
      expect(errors.some(e => e.includes('cannot tell which roster version it accepted last'))).toBe(true);
      expect(engine.status.trust).toMatchObject({ lost: true });
      await engine.close();
    }
    fakeStorage.failReads.clear();
  });

  test('with a roster, the member a record speaks for is the roster\'s on every path: WebRTC, relay, prior members and former devices (R4)', async () => {
    const me1 = await self(), host = await withEnc(high), gone = await withEnc(high2), ghost = await withEnc(low);
    const other = crypto.randomUUID();
    const members = [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }, { id: other, name: 'Other', role: 'human' }];
    const t0 = Date.now() - 60_000;
    // v1 lists `gone` under `other`; v2 moves it to `them`; v3 removes it (not revoked).
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, them), entryOf(gone, other)], { at: t0 });
    const v2 = await rosterBy(host, 2, [entryOf(me1, me), entryOf(host, them), entryOf(gone, them)], { prev: v1, at: t0 + 10_000 });
    const v3 = await rosterBy(host, 3, [entryOf(me1, me), entryOf(host, them)], { prev: v2, removed: [{ id: gone.id, at: t0 + 20_000, revoked: false }], at: t0 + 20_000 });
    // The service lists the host's device under `other`, with `them` as a prior member; and two former devices: the
    // removed one (under `other`) and a ghost no roster names.
    const devices = [recordOf(me1, me), { ...recordOf(host, other, 's-host'), priorMembers: [{ memberId: them }] }];
    const formerDevices = [{ ...recordOf(gone, other), retiredAt: t0 + 30_000 }, { ...recordOf(ghost, them), retiredAt: Date.now() + 60_000 }];
    const { engine } = await engineWith();
    for (const roster of [v1, v2, v3]) await engine.update(statusWith({ members, roster, devices, formerDevices }));
    expect(engine.verifiedRoster).toEqual(v3);
    for (const fromRelay of [false, true]) {
      // The host's device: the roster's member, whatever the service's record or prior members say.
      expect(engine.signerFor(host.id, Date.now(), fromRelay)).toEqual({ publicKey: host.publicKey, memberId: them });
      expect(engine.signerFor(host.id, Date.now(), fromRelay, other)).toEqual({ publicKey: host.publicKey, memberId: them });
      // The removed device: up to its removal, as the member the kept rosters gave it then.
      expect(engine.signerFor(gone.id, t0 + 5_000, fromRelay, other)).toEqual({ publicKey: gone.publicKey, memberId: other });
      expect(engine.signerFor(gone.id, t0 + 15_000, fromRelay, other)).toEqual({ publicKey: gone.publicKey, memberId: them });
      expect(engine.signerFor(gone.id, t0 + 15_000, fromRelay)).toEqual({ publicKey: gone.publicKey, memberId: them });
      // After the roster's removal time, even though the service says it retired later: nothing.
      expect(engine.signerFor(gone.id, t0 + 25_000, fromRelay)).toBeUndefined();
      // A former device the roster never removed: no signer.
      expect(engine.signerFor(ghost.id, Date.now(), fromRelay)).toBeUndefined();
    }
    // Over WebRTC: the host's message as the roster's member is taken; as the service's member it is not.
    const channel = { readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, sent: [] as string[], send(t: string) { this.sent.push(t); }, addEventListener() {} } as any;
    const peer = { pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} }, session: 's-host', started: Date.now(), sent: new Map(), resync: new Resync() };
    engine.peers.set(host.id, peer);
    engine.channelVerified(peer, host.id, channel);
    const say = async (memberId: string, text: string) => {
      const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: host.id, memberId, text, at: Date.now() };
      channel.onmessage({ data: JSON.stringify({ body, signature: await host.sign(body) }) });
      for (let i = 0; i < 50 && engine.incoming.size; i++) await Bun.sleep(2);
      await engine.serial;
      return body.id;
    };
    const asRoster = await say(them, 'as the roster says');
    const asService = await say(other, 'as the service says');
    const held = engine.messages.map((m: any) => m.packet.body.id);
    expect(held).toContain(asRoster);
    expect(held).not.toContain(asService);
    // This device signs as the member the roster gives it, though the service names another.
    await engine.update(statusWith({ members, roster: v3, devices: [{ ...recordOf(me1, other) }, recordOf(host, them, 's-host')], memberId: other, formerDevices }));
    await engine.send('mine');
    const mine = engine.messages.find((m: any) => m.packet.body.text === 'mine');
    expect(mine.packet.body.memberId).toBe(me);
    await engine.close();
  });
});

describe('the workspace between browser devices, history for newcomers off (roster-workspace.ts)', () => {
  /** A roster this device verified: `them` flagged or not, this device the host unless `host` says otherwise. */
  const rosterOf = (opts: { flagged?: boolean; history?: boolean; host?: string; selfFlagged?: boolean } = {}) => ({
    body: {
      v: 1, room: roomId, version: 3, prev: '', at: Date.now(), host: opts.host ?? local.id,
      // Each with its key and a capability, as a verified roster lists them: the trusted devices (roster-trust.ts).
      devices: [
        { id: local.id, sign: local.publicKey, memberId: me, role: 'human', cap: { level: 99 } },
        { id: remote.id, sign: remote.publicKey, memberId: them, role: 'human', cap: { level: 99 } },
      ], removed: [],
      memberJoins: [{ id: me, at: 1, ...(opts.selfFlagged === false ? {} : { workspace: true }) }, { id: them, at: 2, ...(opts.flagged ? { workspace: true } : {}) }],
      ...(opts.history ? { historyForNewcomers: true } : {}),
    },
    signature: 'x'.repeat(88),
  });
  const ops = { kind: 'vfs-ops', v: 1, roomId, deviceId: remote.id, records: [], more: false };
  const have = { kind: 'vfs-have', v: 1, roomId, deviceId: remote.id, frontierHash: 'c'.repeat(64), latestEpoch: 1, heads: {} };

  async function holder(roster: ReturnType<typeof rosterOf>) {
    const accepted: unknown[] = [];
    let served = 0;
    const stubVfs = {
      getFrontierHash: async () => 'a'.repeat(64),
      buildHave: async () => ({ ...have, deviceId: local.id }),
      handleHave: async () => { served++; return { keyPackets: [], opsPages: [], scannedRecords: 0 }; },
      acceptOps: async (pkt: unknown) => { accepted.push(pkt); return { applied: 0, duplicates: 0, buffered: 0, rejected: [] }; },
    };
    const peers = new BrowserPeers(
      {} as never, roomId, local.id, 'session', () => {}, () => {},
      () => {}, () => {}, () => {}, () => {}, () => {}, () => Date.now(),
      { vfs: stubVfs as never },
    ) as any;
    peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await peers.load();
    peers.status = status;
    peers.verifiedRoster = roster;
    const channel = fakeChannel();
    const peer = { pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} }, session: 's', started: Date.now(), sent: new Map(), resync: new Resync() };
    peers.peers.set(remote.id, peer);
    peers.channelVerified(peer, remote.id, channel);
    const settle = async () => { while (peers.incoming.size) await Bun.sleep(1); await peers.serial; };
    const deliver = async (packet: unknown) => { channel.onmessage!({ data: JSON.stringify(packet) }); await settle(); };
    const vfsSent = () => channel.sent.filter(text => (JSON.parse(text) as { kind?: string }).kind?.startsWith('vfs-')).length;
    return { peers, channel, deliver, accepted, served: () => served, vfsSent };
  }

  test('a newcomer without the flag is sent, served and granted nothing, and nothing it sends is taken', async () => {
    const h = await holder(rosterOf());
    expect(h.peers.hasWorkspace()).toBe(true);
    expect(h.peers.workspacePeer(remote.id)).toBe(false);
    expect(h.peers.sendVfsPackets([ops])).toBe(false);
    expect(h.peers.sendCanvasPacket({ kind: 'canvas-live-hello' })).toBe(false);
    await h.deliver(ops);
    await h.deliver(have);
    expect(h.accepted).toEqual([]);
    expect(h.served()).toBe(0);
    expect(h.vfsSent()).toBe(0);
    await h.peers.close();
  });

  test('shared later: the next verified roster flags it, and documents flow both ways', async () => {
    const h = await holder(rosterOf());
    expect(h.peers.sendVfsPackets([ops])).toBe(false);
    const shared = rosterOf({ flagged: true });
    h.peers.rosterAnchor = shared;
    h.peers.verifiedRoster = shared;
    expect(h.peers.workspacePeer(remote.id)).toBe(true);
    expect(h.peers.sendVfsPackets([ops])).toBe(true);
    await h.deliver(ops);
    expect(h.accepted.length).toBe(1);
    await h.peers.close();
  });

  test('history on: every member has it, flag or not, as before', async () => {
    const h = await holder(rosterOf({ history: true }));
    expect(h.peers.workspacePeer(remote.id)).toBe(true);
    await h.deliver(ops);
    expect(h.accepted.length).toBe(1);
    await h.peers.close();
  });

  test('a device without it opens nothing, sends nothing and takes nothing, even from the host', async () => {
    const h = await holder(rosterOf({ host: remote.id, flagged: true, selfFlagged: false }));
    // The roster's host device is the other one here, so `them` is the host's member: it has the workspace.
    expect(h.peers.hasWorkspace()).toBe(false);
    expect(h.peers.mayOpenWorkspace()).toBe(false);
    expect(h.peers.sendVfsPackets([ops])).toBe(false);
    await h.deliver(ops);
    expect(h.accepted).toEqual([]);
    expect(h.vfsSent()).toBe(0);
    await h.peers.close();
  });

  test('a held holder serves and takes nothing: frames wait until its roster is current again', async () => {
    const h = await holder(rosterOf({ host: remote.id, flagged: true }));
    h.peers.rosterHeld = () => true;
    expect(h.peers.hasWorkspace()).toBe(false);
    expect(h.peers.sendVfsPackets([ops])).toBe(false);
    await h.deliver(ops);
    await h.deliver(have);
    expect(h.accepted).toEqual([]);
    expect(h.served()).toBe(0);
    await h.peers.close();
  });

  test('with a roster anchor not verified yet, nothing is judged: frames wait and nothing opens', async () => {
    const h = await holder(rosterOf({ flagged: true }));
    h.peers.rosterAnchor = h.peers.verifiedRoster;
    h.peers.verifiedRoster = undefined;
    expect(h.peers.mayOpenWorkspace()).toBe(false);
    await h.deliver(ops);
    expect(h.accepted).toEqual([]);
    await h.peers.close();
  });

  test('a device that never held a roster for the room keeps the workspace as before rosters; one ever anchored never falls back', async () => {
    const h = await holder(undefined as never);
    expect(h.peers.hasWorkspace()).toBe(true);
    expect(h.peers.mayOpenWorkspace()).toBe(true);
    expect(h.peers.workspacePeer(remote.id)).toBe(true);
    expect(h.peers.sendVfsPackets([ops])).toBe(true);
    await h.deliver(ops);
    await h.deliver(have);
    expect(h.accepted.length).toBe(1);
    expect(h.served()).toBe(1);
    // Anchored without a verified roster in each way it can be: a host pin waiting for its roster, a kept anchor not
    // verified yet, rosters lost, the floor lost, or a device the roster does not list. All wait, and agree.
    for (const anchored of [{ pinnedHost: 'd'.repeat(64) }, { rosterAnchor: rosterOf({ flagged: true }) }, { rosterLost: true }, { rosterFloorLost: true }, { rosterUnlisted: true }]) {
      const a = await holder(undefined as never);
      Object.assign(a.peers, anchored);
      expect([a.peers.hasWorkspace(), a.peers.mayOpenWorkspace(), a.peers.workspacePeer(remote.id)]).toEqual([false, false, false]);
      expect(a.peers.sendVfsPackets([ops])).toBe(false);
      await a.deliver(ops);
      expect(a.accepted).toEqual([]);
      await a.peers.close();
    }
    // In the upgrade wait the anchor is a roster from an older release, which records no member joins: the workspace is
    // judged by it, open as before, as the document host role is (rosterHost).
    const flagged = rosterOf({ flagged: true });
    const legacy = { ...flagged, body: { ...flagged.body, memberJoins: undefined } };
    const w = await holder(undefined as never);
    Object.assign(w.peers, { rosterAnchor: legacy });
    expect([w.peers.hasWorkspace(), w.peers.mayOpenWorkspace(), w.peers.workspacePeer(remote.id)]).toEqual([true, true, true]);
    // A device the older roster does not list gets nothing of it, and held, nobody does.
    expect(w.peers.workspacePeer('f'.repeat(64))).toBe(false);
    w.peers.rosterRelink = true;
    expect([w.peers.hasWorkspace(), w.peers.workspacePeer(remote.id)]).toEqual([false, false]);
    await w.peers.close();
    await h.peers.close();
  });
});
