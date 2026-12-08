/**
 * The workspace frames a device buffers before its Room VFS engine attaches (peers.ts bufferLazyVfsFrame), and who signs
 * the room's next roster in the upgrade wait (maySignRoster): a real BrowserPeers over the in-memory IndexedDB, driven
 * through its own receive path (a verified data channel's onmessage).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers } from './peers';
import { Resync } from './pacer';
import { claimFence, identity } from './storage';

installFakeIndexedDB();
const keyPair = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  return { id, publicKey };
};
const local = await identity(), remote = await keyPair();
const roomId = crypto.randomUUID(), me = crypto.randomUUID(), them = crypto.randomUUID();
const status = {
  roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
  members: [{ id: me, name: 'Me', role: 'human' }, { id: them, name: 'Them', role: 'human' }],
  devices: [{ id: local.id, publicKey: local.publicKey, label: 'b', memberId: me, admittedAt: 1 }, { id: remote.id, publicKey: remote.publicKey, label: 'b', memberId: them, admittedAt: 1 }],
};
/** A roster this device hosts (or `host`), listing `remote` unless `dropRemote`; `legacy`: from before capabilities. */
const rosterOf = (opts: { host?: string; legacy?: boolean; dropRemote?: boolean; version?: number; remoteFlag?: boolean; remoteAt?: number } = {}) => ({
  body: {
    v: 1, room: roomId, version: opts.version ?? 3, prev: '', at: Date.now(), host: opts.host ?? local.id,
    devices: [
      { id: local.id, sign: local.publicKey, memberId: me, role: 'human', ...(opts.legacy ? {} : { cap: { level: 99 } }) },
      ...(opts.dropRemote ? [] : [{ id: remote.id, sign: remote.publicKey, memberId: them, role: 'human', ...(opts.legacy ? {} : { cap: { level: 99 } }) }]),
    ],
    removed: opts.dropRemote ? [{ id: remote.id, at: 1, revoked: true }] : [],
    ...(opts.legacy ? {} : { memberJoins: [{ id: me, at: 1, workspace: true }, { id: them, at: opts.remoteAt ?? 2, ...(opts.remoteFlag === false ? {} : { workspace: true }) }] }),
  },
  signature: 'x'.repeat(88),
});
const ops = { kind: 'vfs-ops', v: 1, roomId, deviceId: remote.id, records: [], more: false };
const have = { kind: 'vfs-have', v: 1, roomId, deviceId: remote.id, frontierHash: 'c'.repeat(64), latestEpoch: 1, heads: {} };
type Fake = { readyState: string; bufferedAmount: number; sent: string[]; send(text: string): void; onmessage?: (event: { data: string }) => void; bufferedAmountLowThreshold: number; addEventListener(): void };
const fakeChannel = (): Fake => ({ readyState: 'open', bufferedAmount: 0, sent: [], send(text) { this.sent.push(text); }, bufferedAmountLowThreshold: 0, addEventListener() {} });

function stubEngine() {
  const accepted: unknown[] = [];
  let served = 0;
  const engine = {
    getFrontierHash: async () => 'a'.repeat(64),
    buildHave: async () => ({ ...have, deviceId: local.id }),
    handleHave: async () => { served++; return { keyPackets: [], opsPages: [], scannedRecords: 0 }; },
    acceptOps: async (pkt: unknown) => { accepted.push(pkt); return { applied: 0, duplicates: 0, buffered: 0, rejected: [] }; },
  };
  return { engine, accepted, served: () => served };
}

/** A BrowserPeers holding `roster` (verified unless legacy), with one verified data channel to `remote` and no engine yet. */
async function holder(roster: ReturnType<typeof rosterOf> | undefined) {
  const stub = stubEngine();
  const peers = new BrowserPeers(
    {} as never, roomId, local.id, 'session', () => {}, () => {},
    () => {}, () => {}, () => {}, () => {}, () => {}, () => Date.now(), {},
  ) as any;
  peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
  await peers.load();
  peers.status = status;
  if (roster) { peers.rosterAnchor = roster; if (!roster.body.devices.every(d => !('cap' in d))) peers.verifiedRoster = roster; }
  const channel = fakeChannel();
  const peer = { pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} }, session: 's', started: Date.now(), sent: new Map(), resync: new Resync() };
  peers.peers.set(remote.id, peer);
  peers.channelVerified(peer, remote.id, channel);
  const push = (packet: unknown) => channel.onmessage!({ data: JSON.stringify(packet) });
  return { peers, push, stub };
}
const settle = async (until: () => boolean) => { for (let i = 0; i < 100 && !until(); i++) await Bun.sleep(10); await Bun.sleep(50); };

beforeEach(() => { fakeStorage.records.clear(); fakeStorage.failReads.clear(); fakeStorage.failWith = undefined; });

describe('frames buffered before the engine attaches meet the workspace gate when they are handed over', () => {
  test('attached during a hold, the engine takes none of them; they are kept, and handed over once the hold ends', async () => {
    const h = await holder(rosterOf());
    h.peers.setVfsFrameHint(() => {});
    h.push(ops); h.push(have);
    await Bun.sleep(80);
    // A hold starts, and the page opens the engine meanwhile (it opens on mayOpenWorkspace, which a hold does not change).
    h.peers.rosterRelink = true;
    expect(h.peers.mayOpenWorkspace()).toBe(true);
    h.peers.setVfsEngine(h.stub.engine as never, { manageEpochs: false });
    await Bun.sleep(150);
    expect(h.stub.accepted).toEqual([]);
    expect(h.stub.served()).toBe(0);
    expect(h.peers.vfsBufferedDataFrames).toHaveLength(1);
    expect(h.peers.vfsBufferedHaveByPeer.size).toBe(1);
    // The hold ends (adoptRoster clears it and drains, as holdChanged does).
    h.peers.rosterRelink = false;
    h.peers.holdChanged();
    await settle(() => h.stub.accepted.length > 0 && h.stub.served() > 0);
    expect(h.stub.accepted).toHaveLength(1);
    expect(h.stub.served()).toBe(1);
    expect(h.peers.vfsBufferedDataFrames).toHaveLength(0);
    await h.peers.close();
  });

  test('in the upgrade wait (an anchor not verified yet) they wait too', async () => {
    const h = await holder(rosterOf());
    h.peers.setVfsFrameHint(() => {});
    h.push(ops); h.push(have);
    await Bun.sleep(80);
    h.peers.verifiedRoster = undefined;
    h.peers.setVfsEngine(h.stub.engine as never, { manageEpochs: false });
    await Bun.sleep(150);
    expect([h.stub.accepted.length, h.stub.served()]).toEqual([0, 0]);
    expect(h.peers.vfsBufferedDataFrames).toHaveLength(1);
    await h.peers.close();
  });

  test('from a device the roster held when they are handed over no longer lists, the engine takes none; they are dropped and acknowledged, as the live gate does', async () => {
    const h = await holder(rosterOf());
    h.peers.setVfsFrameHint(() => {});
    const results: boolean[] = [];
    // Buffered while the sender is listed; the promise each one carries says whether it was dealt with (a relay frame
    // is acknowledged then).
    h.peers.bufferLazyVfsFrame(remote.id, them, ops, true).then((ok: boolean) => results.push(ok));
    h.peers.bufferLazyVfsFrame(remote.id, them, have, true).then((ok: boolean) => results.push(ok));
    // A newer roster removes the sender; then the engine attaches.
    const newer = rosterOf({ dropRemote: true, version: 4 });
    h.peers.rosterAnchor = newer; h.peers.verifiedRoster = newer;
    h.peers.setVfsEngine(h.stub.engine as never, { manageEpochs: false });
    await settle(() => results.length === 2);
    expect([h.stub.accepted.length, h.stub.served()]).toEqual([0, 0]);
    expect(results).toEqual([true, true]);
    expect(h.peers.vfsBufferedDataFrames).toHaveLength(0);
    expect(h.peers.vfsBufferedHaveByPeer.size).toBe(0);
    await h.peers.close();
  });

  // A device removed and admitted again while frames it sent before the removal sit in the buffers (the engine not
  // attached all the while): they are judged by the roster held when they are handed over, which lists it again.
  for (const shared of [true, false]) {
    test(`from a device removed and admitted again ${shared ? 'with' : 'without'} the workspace, its earlier frames are ${shared ? 'handed over, as from any device that has it' : 'dropped and acknowledged'}`, async () => {
      const h = await holder(rosterOf());
      h.peers.setVfsFrameHint(() => {});
      const results: boolean[] = [];
      h.peers.bufferLazyVfsFrame(remote.id, them, ops, true).then((ok: boolean) => results.push(ok));
      h.peers.bufferLazyVfsFrame(remote.id, them, have, true).then((ok: boolean) => results.push(ok));
      // Removed (v4), then admitted again under a new join time (v5), with or without the workspace.
      const removed = rosterOf({ dropRemote: true, version: 4 });
      h.peers.rosterAnchor = removed; h.peers.verifiedRoster = removed;
      h.peers.holdChanged();
      const again = rosterOf({ version: 5, remoteAt: 5, remoteFlag: shared });
      h.peers.rosterAnchor = again; h.peers.verifiedRoster = again;
      h.peers.setVfsEngine(h.stub.engine as never, { manageEpochs: false });
      await settle(() => results.length === 2);
      expect([h.stub.accepted.length, h.stub.served()]).toEqual(shared ? [1, 1] : [0, 0]);
      expect(results).toEqual([true, true]);
      await h.peers.close();
    });
  }

  test('from a device still listed, with nothing held, they are handed over as before', async () => {
    const h = await holder(rosterOf());
    h.peers.setVfsFrameHint(() => {});
    h.push(ops); h.push(have);
    await Bun.sleep(80);
    h.peers.setVfsEngine(h.stub.engine as never, { manageEpochs: false });
    await settle(() => h.stub.accepted.length > 0 && h.stub.served() > 0);
    expect([h.stub.accepted.length, h.stub.served()]).toEqual([1, 1]);
    await h.peers.close();
  });
});

describe('who signs the next roster in the upgrade wait (maySignRoster)', () => {
  const withEnc = (s: typeof status) => ({ ...s, devices: s.devices.map(d => d.id === local.id ? { ...d, enc: 'e', encVersion: 1, encSig: 's' } : d) });

  test('the older roster\'s host renews it whoever the room service names as owner', async () => {
    const legacy = rosterOf({ legacy: true });
    const h = await holder(legacy);
    expect(h.peers.rosterHost()).toBe(local.id);
    expect(await h.peers.maySignRoster(withEnc({ ...status, ownerId: me }), legacy)).toBe(true);
    expect(await h.peers.maySignRoster(withEnc({ ...status, ownerId: them }), legacy)).toBe(true);
    await h.peers.close();
  });

  test('no other device signs one: not under a roster another device hosts, whatever the service says, and not without a roster when the service names another owner', async () => {
    const legacy = rosterOf({ legacy: true, host: remote.id });
    const h = await holder(legacy);
    expect(await h.peers.maySignRoster(withEnc({ ...status, ownerId: me }), legacy)).toBe(false);
    const verified = rosterOf({ host: remote.id });
    expect(await h.peers.maySignRoster(withEnc({ ...status, ownerId: me }), verified)).toBe(false);
    await h.peers.close();
    const none = await holder(undefined);
    expect(await none.peers.maySignRoster(withEnc({ ...status, ownerId: them }), undefined)).toBe(false);
    await none.peers.close();
  });

  test('with a verified roster the page\'s owner is the roster host\'s member, whatever the service says, and that host signs', async () => {
    const h = await holder(rosterOf());
    const prepared = await h.peers.prepareStatus({ ...status, ownerId: them });
    expect(prepared.ownerId).toBe(me);
    expect(await h.peers.maySignRoster(withEnc(prepared), h.peers.verifiedRoster)).toBe(true);
    await h.peers.close();
  });
});
