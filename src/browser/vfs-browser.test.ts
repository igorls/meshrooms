import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers } from './peers';
import { Resync } from './pacer';
import type { AgentHandoff } from './protocol';
import { claimFence } from './storage';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type SignedRoster,
} from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';
import { createBrowserVfsSession, type BrowserVfsController } from './vfs-browser';
import { VfsRoomEngine, type VfsChangeEvent } from './vfs/engine';
import { VFS_KEY_TURN_MIN_INTERVAL_MS } from './vfs/pacing';
import { MemoryVfsStore, type VfsStore } from './vfs/store';
import type { VfsPacket } from './vfs/wire';

installFakeIndexedDB();

async function makeDeviceIdentity(roomId: string, memberId: string) {
  const signKeys = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', signKeys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const signFn = async (value: unknown) =>
    Buffer.from(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        signKeys.privateKey,
        new TextEncoder().encode(JSON.stringify(value)),
      ),
    ).toString('base64');
  const encKeys = await generateEncKeyPair(false);
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const encVersion = 1;
  const encSig = await signEncBinding(signFn, {
    room: roomId,
    deviceId: id,
    enc: encPublicKey,
    encVersion,
  });
  const cap = await signDeviceCapability(signFn, { room: roomId, deviceId: id, enc: encPublicKey, encVersion, at: 1 });
  return { id, memberId, publicKey, signFn, encKeys, encPublicKey, encVersion, encSig, cap };
}

type FakeChannel = {
  readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  sent: string[];
  send(text: string): void;
  onmessage?: (event: { data: string }) => void;
  onopen?: () => void;
  onclose?: () => void;
  addEventListener(type: string, fn: () => void): void;
};

function makeChannelPair(): [FakeChannel, FakeChannel] {
  const a: FakeChannel = {
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    sent: [],
    send(text) {
      this.sent.push(text);
      queueMicrotask(() => {
        b.onmessage?.({ data: text });
      });
    },
    addEventListener() {},
  };
  const b: FakeChannel = {
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    sent: [],
    send(text) {
      this.sent.push(text);
      queueMicrotask(() => {
        a.onmessage?.({ data: text });
      });
    },
    addEventListener() {},
  };
  return [a, b];
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
    await Bun.sleep(10);
  }
}

/**
 * A remote write lands as separate records: the create TreeOp, then its DocOps, then the Commit. A
 * remote `doc-created` event and `listDocs()` already show the doc after the first one, while its text
 * is still empty. This turns true once `engine` holds `nodeId` at the writer's `rev`, so every DocOp
 * of that write has been applied.
 */
function docAtRev(engine: VfsRoomEngine | undefined, nodeId: string, rev: string): boolean {
  return engine?.listDocs().some(d => d.nodeId === nodeId && d.rev === rev) ?? false;
}

const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  fakeStorage.records.clear();
  fakeStorage.writes = 0;
  fakeStorage.failWith = undefined;
});
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function makeSignedRoster(
  roomId: string,
  host: Awaited<ReturnType<typeof makeDeviceIdentity>>,
  devices: Array<Awaited<ReturnType<typeof makeDeviceIdentity>>>,
  version = 1,
  prev = '',
): Promise<SignedRoster> {
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version,
    prev,
    at: Date.now(),
    host: host.id,
    devices: devices.map(d => ({
      id: d.id,
      memberId: d.memberId,
      sign: d.publicKey,
      enc: d.encPublicKey,
      encVersion: d.encVersion,
      encSig: d.encSig, cap: d.cap,
      role: 'human',
    })),
    removed: [],
  };
  return await signRoster(body, host.signFn);
}

describe('createBrowserVfsSession (RoomVfsApi contract conformance)', () => {
  test('creates on a new path, writes with baseRev conflict checks, reads history, diffs, and strips outbound', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    const roster = await makeSignedRoster(roomId, dev, [dev]);
    const store = new MemoryVfsStore();
    const broadcasted: unknown[] = [];
    let attachedEngine: any;

    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => broadcasted.push(...pkts),
      attachEngine: eng => {
        attachedEngine = eng;
      },
    });
    cleanups.push(() => vfs.close());

    expect(vfs.state()).toEqual({ status: 'loading', epoch: 0 });
    const events: VfsChangeEvent[] = [];
    const stop = vfs.changes(e => events.push(e));

    await vfs.ensureOpen({
      memberId,
      isHost: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store,
    });
    expect(vfs.state()).toEqual({ status: 'waiting-epoch', epoch: 0 });
    await expect(vfs.write('notes/plan.md', 'x')).rejects.toMatchObject({ code: 'VFS_EPOCH_UNINITIALIZED' });

    await attachedEngine.bootstrapEpoch1(roster);
    expect(vfs.state()).toEqual({ status: 'ready', epoch: 1 });
    expect(events.some(e => e.kind === 'epoch-updated' && e.epoch === 1)).toBe(true);

    const created = await vfs.write('notes/plan.md', 'one\n', { createOnly: true });
    expect(created.path).toBe('notes/plan.md');
    expect('outbound' in created).toBe(false);
    expect(broadcasted.length).toBeGreaterThan(0);
    // createOnly refuses to overwrite an existing or case-colliding path with VFS_ALREADY_EXISTS
    await expect(vfs.write('notes/plan.md', 'overwrite\n', { createOnly: true })).rejects.toMatchObject({
      code: 'VFS_ALREADY_EXISTS',
    });
    await expect(vfs.write('Notes/Plan.md', 'case-collide\n', { createOnly: true })).rejects.toMatchObject({
      code: 'VFS_ALREADY_EXISTS',
    });

    const read1 = await vfs.read(created.nodeId);
    expect([read1.text, read1.rev, read1.deleted]).toEqual(['one\n', created.rev, false]);

    const second = await vfs.write('notes/plan.md', 'one\ntwo\n', { baseRev: created.rev, message: 'add two' });
    expect('outbound' in second).toBe(false);
    await expect(vfs.write(created.nodeId, 'lost\n', { baseRev: created.rev })).rejects.toMatchObject({
      code: 'VFS_CONFLICT',
    });
    expect((await vfs.read(created.nodeId)).text).toBe('one\ntwo\n');
    expect((await vfs.read(created.nodeId, { rev: created.rev })).text).toBe('one\n');

    const hist = await vfs.history(created.nodeId);
    expect(hist.map(h => h.commitId)).toEqual([second.commitId, created.commitId]);
    expect(hist[0]?.message).toBe('add two');
    expect(await vfs.history(created.nodeId, { limit: 1 })).toHaveLength(1);

    const diff = await vfs.diff(created.nodeId, created.rev);
    expect([diff.identical, diff.addedLines, diff.removedLines]).toEqual([false, 1, 0]);
    expect(diff.unified).toContain('+two');

    const docEvents = events.filter(e => e.kind !== 'epoch-updated');
    expect(docEvents.map(e => [e.kind, e.source])).toEqual([
      ['doc-created', 'self'],
      ['doc-updated', 'self'],
    ]);

    stop();
    await vfs.write(created.nodeId, 'three\n');
    expect(events.filter(e => e.kind !== 'epoch-updated')).toHaveLength(2);
  });

  test('reports waiting-roster while the host roster leaves this device out, and waiting-epoch once it does not', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    let attachedEngine: any;
    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: () => undefined,
      attachEngine: eng => {
        attachedEngine = eng;
      },
    });
    cleanups.push(() => vfs.close());
    await vfs.ensureOpen({
      memberId,
      isHost: false,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store: new MemoryVfsStore(),
    });
    expect(vfs.state()).toEqual({ status: 'waiting-epoch', epoch: 0 });

    attachedEngine.noteRosterStanding(true);
    expect(vfs.state()).toEqual({ status: 'waiting-roster', epoch: 0 });
    await expect(vfs.write('notes/plan.md', 'x')).rejects.toMatchObject({ code: 'VFS_EPOCH_UNINITIALIZED' });

    attachedEngine.noteRosterStanding(false);
    expect(vfs.state()).toEqual({ status: 'waiting-epoch', epoch: 0 });
  });

  test('reverts, removes, restores as commits, and lists deleted docs only when asked', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    const roster = await makeSignedRoster(roomId, dev, [dev]);
    const store = new MemoryVfsStore();
    let attachedEngine: any;

    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      attachEngine: eng => {
        attachedEngine = eng;
      },
    });
    cleanups.push(() => vfs.close());

    await vfs.ensureOpen({
      memberId,
      isHost: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store,
    });
    await attachedEngine.bootstrapEpoch1(roster);

    const first = await vfs.write('a.md', 'v1');
    await vfs.write('a.md', 'v2');
    const reverted = await vfs.revert(first.nodeId, first.commitId);
    expect('outbound' in reverted).toBe(false);
    expect([reverted.targetCommitId, reverted.noChanges]).toEqual([first.commitId, false]);
    expect((await vfs.read('a.md')).text).toBe('v1');
    expect((await vfs.history('a.md'))[0]?.revertsCommit).toBe(first.commitId);

    const removed = await vfs.remove('a.md');
    expect('outbound' in removed).toBe(false);
    expect(removed).toMatchObject({ deleted: true });
    expect(await vfs.list()).toEqual([]);
    expect((await vfs.list({ includeDeleted: true })).map(d => [d.path, d.deleted])).toEqual([['a.md', true]]);
    await expect(vfs.remove(first.nodeId)).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });

    const restored = await vfs.restore(first.nodeId);
    expect('outbound' in restored).toBe(false);
    expect(restored).toMatchObject({ deleted: false });
    expect((await vfs.list()).map(d => d.path)).toEqual(['a.md']);
    await expect(vfs.read('missing.md')).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
  });

  test('fails open for chat when store open throws, reporting unavailable state and emitting epoch-updated', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    const brokenStore = {
      kind: 'indexeddb',
      openRoom: async () => {
        throw new Error('IDB quota blocked');
      },
      deleteRoom: async () => {},
      close: async () => {},
    } as unknown as VfsStore;

    const vfs = createBrowserVfsSession({ roomId, broadcast: () => {} });
    cleanups.push(() => vfs.close());
    const events: VfsChangeEvent[] = [];
    vfs.changes(e => events.push(e));

    await vfs.ensureOpen({
      memberId,
      isHost: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store: brokenStore,
    });

    expect(vfs.state()).toEqual({ status: 'unavailable', epoch: 0, error: 'IDB quota blocked' });
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('epoch-updated');
    await expect(vfs.list()).rejects.toMatchObject({ code: 'VFS_STORAGE_CLOSED' });
  });
});

describe('2-peer BrowserPeers <-> BrowserVfsSession live sync', () => {
  test('host bootstraps Epoch 1, syncs doc create/update both ways, emits remote VfsChangeEvent, and closes cleanly', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');
    expect(await hashRosterBody(roster.body)).toBeTruthy();

    const makeStatus = (self: typeof hostDev) => ({
      roomId,
      title: 'VFS Sync Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: self.id,
      memberId: self.memberId,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        {
          id: hostDev.id,
          publicKey: hostDev.publicKey,
          label: 'Host browser',
          memberId: hostMember,
          admittedAt: 1,
          enc: hostDev.encPublicKey,
          encVersion: hostDev.encVersion,
          encSig: hostDev.encSig, cap: hostDev.cap,
        },
        {
          id: peerDev.id,
          publicKey: peerDev.publicKey,
          label: 'Peer browser',
          memberId: peerMember,
          admittedAt: 2,
          enc: peerDev.encPublicKey,
          encVersion: peerDev.encVersion,
          encSig: peerDev.encSig, cap: peerDev.cap,
        },
      ],
    });

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await hostPeers.load();
    await peerPeers.load();

    const [hostChan, peerChan] = makeChannelPair();
    const hostPeerEntry = {
      pc: { connectionState: 'connected', close() {} },
      session: 's-peer',
      started: Date.now(),
      sent: new Map(),
      resync: new Resync(),
    };
    const peerPeerEntry = {
      pc: { connectionState: 'connected', close() {} },
      session: 's-host',
      started: Date.now(),
      sent: new Map(),
      resync: new Resync(),
    };
    hostPeers.peers.set(peerDev.id, hostPeerEntry);
    peerPeers.peers.set(hostDev.id, peerPeerEntry);
    hostPeers.channelVerified(hostPeerEntry, peerDev.id, hostChan);
    peerPeers.channelVerified(peerPeerEntry, hostDev.id, peerChan);

    const hostVfs: BrowserVfsController = createBrowserVfsSession({
      roomId,
      broadcast: pkts => hostPeers.sendVfsPackets(pkts),
      attachEngine: eng => hostPeers.setVfsEngine(eng),
    });
    const peerVfs: BrowserVfsController = createBrowserVfsSession({
      roomId,
      broadcast: pkts => peerPeers.sendVfsPackets(pkts),
      attachEngine: eng => peerPeers.setVfsEngine(eng),
    });
    cleanups.push(async () => {
      await hostVfs.close();
      await peerVfs.close();
      await hostPeers.close();
      await peerPeers.close();
    });

    const hostEvents: VfsChangeEvent[] = [];
    const peerEvents: VfsChangeEvent[] = [];
    hostVfs.changes(e => hostEvents.push(e));
    peerVfs.changes(e => peerEvents.push(e));

    // Deliver verified status + roster to both peers, then open VFS sessions.
    await hostPeers.update(makeStatus(hostDev));
    await peerPeers.update(makeStatus(peerDev));

    await peerVfs.ensureOpen({
      memberId: peerMember,
      isHost: false,
      deviceId: peerDev.id,
      encPrivateKey: peerDev.encKeys.privateKey,
      encVersion: peerDev.encVersion,
      signFn: peerDev.signFn,
      store: new MemoryVfsStore(),
    });
    expect(peerVfs.state()).toEqual({ status: 'waiting-epoch', epoch: 0 });

    await hostVfs.ensureOpen({
      memberId: hostMember,
      isHost: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: new MemoryVfsStore(),
    });

    // Host bootstraps Epoch 1 and sends key epoch + wrap to peer automatically.
    await waitFor(() => hostVfs.state().status === 'ready' && peerVfs.state().status === 'ready');
    expect(hostVfs.state()).toEqual({ status: 'ready', epoch: 1 });
    expect(peerVfs.state()).toEqual({ status: 'ready', epoch: 1 });

    // Host writes a document -> Peer receives remote doc-created and reads identical text.
    const created = await hostVfs.write('notes/spec.md', 'hello from host\n');
    await waitFor(() =>
      peerEvents.some(e => e.kind === 'doc-created' && e.source === 'remote')
      && docAtRev(peerPeers.vfs(), created.nodeId, created.rev));
    const peerRead = await peerVfs.read('notes/spec.md');
    expect(peerRead.text).toBe('hello from host\n');
    expect(peerRead.nodeId).toBe(created.nodeId);

    // Peer edits the document -> Host receives remote doc-updated and converges.
    const edited = await peerVfs.write('notes/spec.md', 'hello from host\nedited by peer\n', { baseRev: peerRead.rev });
    await waitFor(() =>
      hostEvents.some(e => e.kind === 'doc-updated' && e.source === 'remote')
      && docAtRev(hostPeers.vfs(), created.nodeId, edited.rev));
    expect((await hostVfs.read('notes/spec.md')).text).toBe('hello from host\nedited by peer\n');

    // Clean close detaches engines and marks sessions unavailable.
    await hostVfs.close();
    await peerVfs.close();
    expect(hostPeers.vfs()).toBeUndefined();
    expect(peerPeers.vfs()).toBeUndefined();
    expect(hostVfs.state().status).toBe('unavailable');
    expect(peerVfs.state().status).toBe('unavailable');
  });
});

describe('PR #228 review hardening (Findings 1-5)', () => {
  test('Finding 1: non-persistent MemoryVfsStore fallback is refused (permanent unavailable, never mints epoch)', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    let openCalls = 0;
    let memClosed = false;
    const memStore = new MemoryVfsStore();
    const origClose = memStore.close.bind(memStore);
    memStore.close = async () => {
      memClosed = true;
      await origClose();
    };
    let attached: unknown;

    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      attachEngine: eng => {
        attached = eng;
      },
    });
    cleanups.push(() => vfs.close());
    const events: VfsChangeEvent[] = [];
    vfs.changes(e => events.push(e));

    const openParams = {
      memberId,
      isHost: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      openStore: async () => {
        openCalls++;
        return { store: memStore, persistent: false as const, reason: 'Safari Private Browsing' };
      },
    };
    await vfs.ensureOpen(openParams);
    expect(memClosed).toBe(true);
    expect(attached).toBeUndefined();
    expect(vfs.state()).toEqual({ status: 'unavailable', epoch: 0, error: 'Safari Private Browsing' });
    expect(events).toHaveLength(1);
    await expect(vfs.write('a.md', 'nope')).rejects.toMatchObject({ code: 'VFS_STORAGE_CLOSED' });

    // Permanent failure: subsequent ensureOpen calls must NOT retry or re-emit epoch-updated.
    await vfs.ensureOpen(openParams);
    expect(openCalls).toBe(1);
    expect(events).toHaveLength(1);
  });

  test('Finding 2: offline peer (no open DC, no session) is NOT marked granted and receives grant once online', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    // Start with host-only roster v1 so host mints Epoch 1, then admit peer in roster v2 (offline first).
    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev], 1, '');
    const roster2 = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 2, await hashRosterBody(roster1.body));

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await hostPeers.load();
    await peerPeers.load();

    // Stub a connected relay client on hostPeers to prove offline device (no session!) STILL does not get granted!
    const relayEnqueued: unknown[] = [];
    hostPeers.relayClient = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      enqueuePacket: (pkt: unknown) => {
        relayEnqueued.push(pkt);
        return 'r-1';
      },
      stop: () => {},
    };

    const hostVfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => hostPeers.sendVfsPackets(pkts),
      attachEngine: eng => hostPeers.setVfsEngine(eng),
    });
    const peerVfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => peerPeers.sendVfsPackets(pkts),
      attachEngine: eng => peerPeers.setVfsEngine(eng),
    });
    cleanups.push(async () => {
      await hostVfs.close();
      await peerVfs.close();
      await hostPeers.close();
      await peerPeers.close();
    });

    const baseStatus = (self: typeof hostDev, r: SignedRoster, peerOnlineSession?: string) => ({
      roomId,
      title: 'Offline Grant Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: self.id,
      memberId: self.memberId,
      ownerId: hostMember,
      roster: r,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        {
          id: hostDev.id,
          publicKey: hostDev.publicKey,
          label: 'Host',
          memberId: hostMember,
          admittedAt: 1,
          session: 's-host',
          enc: hostDev.encPublicKey,
          encVersion: hostDev.encVersion,
          encSig: hostDev.encSig, cap: hostDev.cap,
        },
        ...(r.body.version >= 2
          ? [{
              id: peerDev.id,
              publicKey: peerDev.publicKey,
              label: 'Peer',
              memberId: peerMember,
              admittedAt: 2,
              ...(peerOnlineSession ? { session: peerOnlineSession } : {}),
              enc: peerDev.encPublicKey,
              encVersion: peerDev.encVersion,
              encSig: peerDev.encSig, cap: peerDev.cap,
            }]
          : []),
      ],
    });

    await hostPeers.update(baseStatus(hostDev, roster1));
    await hostVfs.ensureOpen({
      memberId: hostMember,
      isHost: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: new MemoryVfsStore(),
    });
    await waitFor(() => hostVfs.state().status === 'ready');

    // Roster v2 admits peerDev, but peerDev has NO open WebRTC DC and NO `session` (offline!).
    await hostPeers.update(baseStatus(hostDev, roster2, undefined));
    await hostPeers.ensureVfsEpochAndGrants();
    expect(relayEnqueued).toHaveLength(0);
    expect(hostPeers.vfs().keyring.needsKeyGrant(peerDev.id, peerDev.encVersion, 1)).toBe(true);

    // Now peer connects over WebRTC -> host immediately delivers the pending grant and peer reaches ready!
    const [hostChan, peerChan] = makeChannelPair();
    const hostPeerEntry = { pc: { connectionState: 'connected', close() {} }, session: 's-peer', started: Date.now(), sent: new Map(), resync: new Resync() };
    const peerPeerEntry = { pc: { connectionState: 'connected', close() {} }, session: 's-host', started: Date.now(), sent: new Map(), resync: new Resync() };
    hostPeers.peers.set(peerDev.id, hostPeerEntry);
    peerPeers.peers.set(hostDev.id, peerPeerEntry);
    hostPeers.channelVerified(hostPeerEntry, peerDev.id, hostChan);
    peerPeers.channelVerified(peerPeerEntry, hostDev.id, peerChan);

    await peerPeers.update(baseStatus(peerDev, roster2, 's-peer'));
    await peerVfs.ensureOpen({
      memberId: peerMember,
      isHost: false,
      deviceId: peerDev.id,
      encPrivateKey: peerDev.encKeys.privateKey,
      encVersion: peerDev.encVersion,
      signFn: peerDev.signFn,
      store: new MemoryVfsStore(),
    });
    await hostPeers.update(baseStatus(hostDev, roster2, 's-peer'));
    await waitFor(() => peerVfs.state().status === 'ready');
    expect(hostPeers.vfs().keyring.needsKeyGrant(peerDev.id, peerDev.encVersion, 1)).toBe(false);
  });

  test('Finding 3: atomic upsertDoc handles case-folded path updates, uppercase nodeId, and recreating a soft-deleted path', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    const roster = await makeSignedRoster(roomId, dev, [dev]);
    let attachedEngine: any;

    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      attachEngine: eng => {
        attachedEngine = eng;
      },
    });
    cleanups.push(() => vfs.close());

    await vfs.ensureOpen({
      memberId,
      isHost: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store: new MemoryVfsStore(),
    });
    await attachedEngine.bootstrapEpoch1(roster);

    const created = await vfs.write('notes/plan.md', 'v1');
    // Case-folded path updates existing doc instead of throwing VFS_ALREADY_EXISTS
    const updatedByCase = await vfs.write('Notes/Plan.md', 'v2');
    expect(updatedByCase.nodeId).toBe(created.nodeId);
    expect((await vfs.read(created.nodeId)).text).toBe('v2');

    // Uppercase nodeId updates existing doc
    const updatedByUpperId = await vfs.write(created.nodeId.toUpperCase(), 'v3');
    expect(updatedByUpperId.nodeId).toBe(created.nodeId);
    expect((await vfs.read(created.nodeId)).text).toBe('v3');

    // createOnly on case-folded active path still rejects with VFS_ALREADY_EXISTS
    await expect(vfs.write('NOTES/PLAN.MD', 'collide', { createOnly: true })).rejects.toMatchObject({
      code: 'VFS_ALREADY_EXISTS',
    });

    // Soft-delete, then write to the same path creates a brand-new doc (and writing deleted nodeId rejects VFS_NOT_FOUND)
    await vfs.remove(created.nodeId);
    await expect(vfs.write(created.nodeId, 'revive?')).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
    const recreated = await vfs.write('notes/plan.md', 'fresh');
    expect(recreated.nodeId).not.toBe(created.nodeId);
    expect((await vfs.read('notes/plan.md')).text).toBe('fresh');
  });

  test('Finding 4: transient ensureOpen failures respect exponential backoff and deduplicate epoch-updated events', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    let clock = 10_000;
    let attempts = 0;

    const brokenStore = {
      kind: 'indexeddb',
      openRoom: async () => {
        attempts++;
        throw new Error('transient IDB lock');
      },
      deleteRoom: async () => {},
      close: async () => {},
    } as unknown as VfsStore;

    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      now: () => clock,
    });
    cleanups.push(() => vfs.close());
    const events: VfsChangeEvent[] = [];
    vfs.changes(e => events.push(e));

    const params = {
      memberId,
      isHost: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store: brokenStore,
    };
    await vfs.ensureOpen(params);
    expect(attempts).toBe(1);
    expect(events).toHaveLength(1);

    // Within 2s backoff window -> skipped (0 extra attempts, 0 extra events)
    clock += 1_000;
    await vfs.ensureOpen(params);
    expect(attempts).toBe(1);
    expect(events).toHaveLength(1);

    // Past 2s backoff -> retries once, same error state -> STILL no duplicate epoch-updated!
    clock += 1_500;
    await vfs.ensureOpen(params);
    expect(attempts).toBe(2);
    expect(events).toHaveLength(1);

    // Next backoff is 4s -> skipped at +3s, allowed at +4s
    clock += 3_000;
    await vfs.ensureOpen(params);
    expect(attempts).toBe(2);
    clock += 1_500;
    await vfs.ensureOpen(params);
    expect(attempts).toBe(3);
  });

  test('Finding 5: idle admitted room stays lazy until VFS API call or inbound vfs-* packet arrives and replays buffered frames', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    const makeStatus = (self: typeof hostDev) => ({
      roomId,
      title: 'Lazy VFS Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: self.id,
      memberId: self.memberId,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap },
      ],
    });

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await hostPeers.load();
    await peerPeers.load();

    const [hostChan, peerChan] = makeChannelPair();
    const hostPeerEntry = { pc: { connectionState: 'connected', close() {} }, session: 's-peer', started: Date.now(), sent: new Map(), resync: new Resync() };
    const peerPeerEntry = { pc: { connectionState: 'connected', close() {} }, session: 's-host', started: Date.now(), sent: new Map(), resync: new Resync() };
    hostPeers.peers.set(peerDev.id, hostPeerEntry);
    peerPeers.peers.set(hostDev.id, peerPeerEntry);
    hostPeers.channelVerified(hostPeerEntry, peerDev.id, hostChan);
    peerPeers.channelVerified(peerPeerEntry, hostDev.id, peerChan);

    let peerStoreOpens = 0;
    const peerMemStore = new MemoryVfsStore();
    const origOpenRoom = peerMemStore.openRoom.bind(peerMemStore);
    peerMemStore.openRoom = async (rid, q) => {
      peerStoreOpens++;
      return origOpenRoom(rid, q);
    };

    const hostVfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => hostPeers.sendVfsPackets(pkts),
      attachEngine: eng => hostPeers.setVfsEngine(eng),
    });
    const peerVfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => peerPeers.sendVfsPackets(pkts),
      attachEngine: eng => peerPeers.setVfsEngine(eng),
    });
    peerPeers.setVfsFrameHint(() => {
      void peerVfs.activate();
    });
    cleanups.push(async () => {
      await hostVfs.close();
      await peerVfs.close();
      await hostPeers.close();
      await peerPeers.close();
    });

    await hostPeers.update(makeStatus(hostDev));
    await peerPeers.update(makeStatus(peerDev));

    // Peer is admitted, but idle: setAdmittedParams must NOT open store or send vfs-have!
    peerVfs.setAdmittedParams({
      memberId: peerMember,
      isHost: false,
      deviceId: peerDev.id,
      encPrivateKey: peerDev.encKeys.privateKey,
      encVersion: peerDev.encVersion,
      signFn: peerDev.signFn,
      store: peerMemStore,
    });
    await Bun.sleep(40);
    expect(peerStoreOpens).toBe(0);
    expect(peerPeers.vfs()).toBeUndefined();
    expect(peerChan.sent.filter(s => s.includes('"vfs-'))).toHaveLength(0);

    // Now host opens VFS & writes a doc -> inbound vfs-* frames wake peer lazily and replay buffered frames!
    await hostVfs.ensureOpen({
      memberId: hostMember,
      isHost: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: new MemoryVfsStore(),
    });
    await waitFor(() => hostVfs.state().status === 'ready');
    const lazyDoc = await hostVfs.write('lazy/doc.md', 'arrived lazily');

    await waitFor(() => peerVfs.state().status === 'ready');
    expect(peerStoreOpens).toBe(1);
    await waitFor(() => docAtRev(peerPeers.vfs(), lazyDoc.nodeId, lazyDoc.rev));
    expect(peerPeers.vfs().listDocs()).toHaveLength(1);
    expect((await peerVfs.read('lazy/doc.md')).text).toBe('arrived lazily');
  });

  test('R2-Finding 1: 100 vfs-have flood never evicts buffered key frames, relay ack is held until replay, and close before attach never acks', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    // Prepare host engine & genuine Epoch 1 key-epoch + key-wrap + record packets.
    const hostStore = new MemoryVfsStore();
    const hostRoomStore = await hostStore.openRoom(roomId);
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      store: hostRoomStore,
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    const boot = await hostEngine.bootstrapEpoch1(roster);
    const created = await hostEngine.upsertDoc({
      nodeIdOrPath: 'notes/keyed.md',
      content: 'ordered after key',
      requestId: crypto.randomUUID(),
    });
    const havePacket = await hostEngine.buildHave();

    const makePeerStatus = () => ({
      roomId,
      title: 'Ack-Held Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: peerDev.id,
      memberId: peerMember,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap },
      ],
    });

    // Part A: Flood 100 vfs-have frames AFTER key + record packets -> keys survive, relay ack held until setVfsEngine.
    const ackedCursors: number[] = [];
    let envelopeSeq = 0;
    const envelopeMap = new Map<string, unknown>();
    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, {
      decryptRelay: async env => ({
        from: (env as { from: string }).from,
        id: (env as { id: string }).id,
        rosterVersion: 1,
        packet: envelopeMap.get((env as { id: string }).id),
      }) as never,
    }) as any;
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await peerPeers.load();
    peerPeers.relayClient = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      enqueuePacket: () => 'r-out',
      ackCursor: (c: number) => ackedCursors.push(c),
      stop: () => {},
    };
    await peerPeers.update(makePeerStatus());

    let hintCount = 0;
    peerPeers.setVfsFrameHint(() => { hintCount++; });

    const deliverRelayed = async (pkt: unknown, cursor: number) => {
      const id = `env-${++envelopeSeq}`;
      envelopeMap.set(id, pkt);
      await peerPeers.handleRelayEnvelope({ from: hostDev.id, id }, cursor);
    };

    let cursor = 1;
    for (const pkt of boot.packets) {
      await deliverRelayed(pkt, cursor++);
    }
    for (const pkt of created.outbound) {
      await deliverRelayed(pkt, cursor++);
    }
    // Flood 100 vfs-have frames
    for (let i = 0; i < 100; i++) {
      await deliverRelayed(havePacket, cursor++);
    }
    await Bun.sleep(20);

    // Relay ack MUST be held before VFS engine attaches, and replay guard MUST NOT mark them seen yet.
    expect(hintCount).toBeGreaterThan(0);
    expect(ackedCursors).toHaveLength(0);
    expect(peerPeers.relaySeen.seen(hostDev.id, 'env-1')).toBe(false);

    // Attach VFS engine -> ordered replay runs inside transaction, decrypts doc, and releases relay acks!
    const peerStore = new MemoryVfsStore();
    const peerRoomStore = await peerStore.openRoom(roomId);
    const peerEngine = await VfsRoomEngine.open({
      roomId,
      store: peerRoomStore,
      selfMemberId: peerMember,
      selfDeviceId: peerDev.id,
      selfRole: 'human',
      selfEncPrivateKey: peerDev.encKeys.privateKey,
      selfEncVersion: peerDev.encVersion,
      sign: peerDev.signFn,
      isHost: false,
    });
    cleanups.push(async () => {
      await hostEngine.close();
      await peerEngine.close();
      await peerPeers.close();
    });

    peerPeers.setVfsEngine(peerEngine, { manageEpochs: false });
    await waitFor(() => peerEngine.keyring.activeEpoch === 1 && docAtRev(peerEngine, created.nodeId, created.rev));
    expect(peerEngine.listDocs()).toHaveLength(1);
    expect((await peerEngine.readDoc('notes/keyed.md')).text).toBe('ordered after key');
    await waitFor(() => ackedCursors.includes(1) && peerPeers.relaySeen.seen(hostDev.id, 'env-1'));

    // Part B: Close/detach before attach MUST resolve false (no false ack, not marked seen).
    const acked2: number[] = [];
    const peerPeers2 = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer2', () => {}, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, {
      decryptRelay: async env => ({
        from: (env as { from: string }).from,
        id: (env as { id: string }).id,
        rosterVersion: 1,
        packet: boot.packets[0],
      }) as never,
    }) as any;
    peerPeers2.fenced(await claimFence(`owner:${peerDev.id}:${roomId}:2`));
    await peerPeers2.load();
    peerPeers2.relayClient = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      enqueuePacket: () => 'r-out2',
      ackCursor: (c: number) => acked2.push(c),
      stop: () => {},
    };
    await peerPeers2.update(makePeerStatus());
    peerPeers2.setVfsFrameHint(() => {});
    await peerPeers2.handleRelayEnvelope({ from: hostDev.id, id: 'env-close-1' }, 42);
    await peerPeers2.close();
    await Bun.sleep(20);
    expect(acked2).toHaveLength(0);
    expect(peerPeers2.relaySeen.seen(hostDev.id, 'env-close-1')).toBe(false);
  });

  test('R2-Finding 2: host activates VFS eagerly on persisted epoch marker OR when roster gains a revoked device and rotates epoch', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    // Pre-populate a persistent store with Epoch 1 (simulating reload after VFS was already used).
    const sharedStore = new MemoryVfsStore();
    const seedRoomStore = await sharedStore.openRoom(roomId);
    const seedEngine = await VfsRoomEngine.open({
      roomId,
      store: seedRoomStore,
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    await seedEngine.bootstrapEpoch1(roster1);
    await seedEngine.close();

    // Case A: Reloaded host with persisted marker activates eagerly on setAdmittedParams (never clicked Docs).
    let markerSet = true;
    let attachedA: VfsRoomEngine | undefined;
    const vfsA = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      attachEngine: eng => { attachedA = eng; },
      hasPersistedEpochHint: () => markerSet,
      markPersistedEpochHint: () => { markerSet = true; },
    });
    cleanups.push(() => vfsA.close());

    vfsA.setAdmittedParams({
      memberId: hostMember,
      isHost: true,
      relayEnabled: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: sharedStore,
    });
    await waitFor(() => vfsA.state().status === 'ready' && attachedA !== undefined);
    expect(vfsA.state().epoch).toBe(1);
    await vfsA.close();

    // Case B: Host WITHOUT persisted marker whose roster gains a revoked device activates eagerly and rotates to Epoch 2!
    const roster2Body = {
      v: 1 as const,
      room: roomId,
      version: 2,
      prev: await hashRosterBody(roster1.body),
      at: Date.now() + 1_000,
      host: hostDev.id,
      devices: roster1.body.devices.filter(d => d.id === hostDev.id),
      removed: [{ id: peerDev.id, at: Date.now(), revoked: true }],
    };
    const roster2: SignedRoster = await signRoster(roster2Body, hostDev.signFn);

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    await hostPeers.load();
    const vfsB = createBrowserVfsSession({
      roomId,
      broadcast: pkts => hostPeers.sendVfsPackets(pkts),
      attachEngine: eng => hostPeers.setVfsEngine(eng),
      hasPersistedEpochHint: () => false,
      markPersistedEpochHint: () => {},
    });
    hostPeers.setVfsRosterHint(() => { void vfsB.activate(); });
    cleanups.push(async () => {
      await vfsB.close();
      await hostPeers.close();
    });

    const baseStatus = (r: SignedRoster) => ({
      roomId,
      title: 'Revoke Eager Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: hostDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      roster: r,
      members: [{ id: hostMember, name: 'Host', role: 'human' as const }],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
      ],
    });

    // Admitted with roster1 (no revocations, no marker) -> stays dormant!
    await hostPeers.update(baseStatus(roster1));
    vfsB.setAdmittedParams({
      memberId: hostMember,
      isHost: true,
      relayEnabled: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: sharedStore,
    });
    await Bun.sleep(30);
    expect(hostPeers.vfs()).toBeUndefined();

    // Roster2 arrives with peerDev revoked -> host activates eagerly and rotates Epoch 1 -> Epoch 2!
    await hostPeers.update(baseStatus(roster2));
    // The keyring moves to Epoch 2 before rotateEpoch persists it and emits `epoch-updated`, and only that
    // event moves the session's state, so wait on the session rather than on the keyring.
    await waitFor(() => vfsB.state().epoch === 2);
    expect(vfsB.state()).toEqual({ status: 'ready', epoch: 2 });
    expect(hostPeers.vfs()?.keyring.activeEpoch).toBe(2);
  });

  test('R2-Finding 3: roster changing mid-ensureVfsEpochAndGrants aborts stale broadcast and re-runs against fresh roster', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');
    const roster2Body = {
      v: 1 as const,
      room: roomId,
      version: 2,
      prev: await hashRosterBody(roster1.body),
      at: Date.now() + 1_000,
      host: hostDev.id,
      devices: roster1.body.devices.filter(d => d.id === hostDev.id),
      removed: [{ id: peerDev.id, at: Date.now(), revoked: true }],
    };
    const roster2: SignedRoster = await signRoster(roster2Body, hostDev.signFn);

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    await hostPeers.load();
    const store = new MemoryVfsStore();
    const roomStore = await store.openRoom(roomId);
    const engine = await VfsRoomEngine.open({
      roomId,
      store: roomStore,
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    cleanups.push(async () => {
      await engine.close();
      await hostPeers.close();
    });

    const broadcasted: VfsPacket[][] = [];
    hostPeers.sendVfsPackets = (pkts: readonly VfsPacket[]) => {
      broadcasted.push([...pkts]);
      return true;
    };

    const makeStatus = (r: SignedRoster) => ({
      roomId,
      title: 'Stale Roster Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: hostDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      roster: r,
      members: [{ id: hostMember, name: 'Host', role: 'human' as const }],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
      ],
    });
    await hostPeers.update(makeStatus(roster1));

    // Intercept bootstrapEpoch1 so roster2 arrives WHILE bootstrapEpoch1 is still awaiting!
    const origBootstrap = engine.bootstrapEpoch1.bind(engine);
    engine.bootstrapEpoch1 = async (r: SignedRoster) => {
      const res = await origBootstrap(r);
      await hostPeers.update(makeStatus(roster2));
      return res;
    };

    hostPeers.setVfsEngine(engine, { manageEpochs: true });
    await waitFor(() => engine.keyring.activeEpoch === 2 && broadcasted.length === 1);
    // Stale Epoch-1 broadcast (which included wraps for revoked peerDev) was ABORTED!
    // Only the fresh Epoch-2 rotation broadcast (with roster2, excluding peerDev) was sent!
    expect(broadcasted).toHaveLength(1);
    const sentWraps = broadcasted[0]!.filter(p => p.kind === 'vfs-key-wrap');
    expect(sentWraps.every(w => (w as { toDeviceId?: string }).toDeviceId !== peerDev.id)).toBe(true);
  });

  test('the host rotates the document key for every device a roster removed (round 8: one that left by itself too), once each, a handoff included', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const agentMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const oldAgent = await makeDeviceIdentity(roomId, agentMember);
    const newAgent = await makeDeviceIdentity(roomId, agentMember);
    const leaver = await makeDeviceIdentity(roomId, crypto.randomUUID());
    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev, oldAgent, leaver], 1, '');
    const nextRoster = async (prev: SignedRoster, devices: typeof hostDev[], removed: { id: string; at: number; revoked: boolean }[]) =>
      signRoster({ ...(await makeSignedRoster(roomId, hostDev, devices, prev.body.version + 1, await hashRosterBody(prev.body))).body, removed }, hostDev.signFn);

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    await hostPeers.load();
    const store = new MemoryVfsStore();
    const engine = await VfsRoomEngine.open({
      roomId, store: await store.openRoom(roomId), selfMemberId: hostMember, selfDeviceId: hostDev.id, selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey, selfEncVersion: hostDev.encVersion, sign: hostDev.signFn, isHost: true,
    });
    cleanups.push(async () => { await engine.close(); await hostPeers.close(); });
    const broadcasted: VfsPacket[][] = [];
    hostPeers.sendVfsPackets = (pkts: readonly VfsPacket[]) => { broadcasted.push([...pkts]); return true; };
    const status = (r: SignedRoster, handoffs?: AgentHandoff[]) => ({
      roomId, title: 'Handoff Room', epoch: 'e1', hostOnline: true, deviceId: hostDev.id, memberId: hostMember, ownerId: hostMember, roster: r,
      members: [{ id: hostMember, name: 'Host', role: 'human' as const }],
      devices: [{ id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap }],
      ...(handoffs ? { handoffs } : {}),
    });
    await hostPeers.update(status(roster1));
    hostPeers.setVfsEngine(engine, { manageEpochs: true });
    await waitFor(() => engine.keyring.activeEpoch === 1);

    // A device that left by itself: retired, not revoked, no handoff. Whether it was revoked is the service's word for a
    // removal the host did not make, so the key turns for it too (keyRotationDue), once.
    const roster2 = await nextRoster(roster1, [hostDev, oldAgent], [{ id: leaver.id, at: Date.now(), revoked: false }]);
    await hostPeers.update(status(roster2));
    await waitFor(() => engine.keyring.activeEpoch === 2);
    expect(engine.keyring.hasRotatedRetired(leaver.id)).toBe(true);
    await hostPeers.update(status(roster2));
    await Bun.sleep(50);
    expect(engine.keyring.activeEpoch).toBe(2);

    // The agent's old device is handed off: retired, not revoked, and the room lists the handoff. The key rotates.
    broadcasted.length = 0;
    const roster3 = await nextRoster(roster2, [hostDev, newAgent], [
      { id: leaver.id, at: Date.now(), revoked: false }, { id: oldAgent.id, at: Date.now(), revoked: false },
    ]);
    const handoff: AgentHandoff = { id: crypto.randomUUID(), at: Date.now(), memberId: agentMember, by: hostMember, from: [oldAgent.id], to: newAgent.id };
    // Model a second removal outside the coalescing window without sleeping for 30 seconds.
    hostPeers.now = () => Date.now() + VFS_KEY_TURN_MIN_INTERVAL_MS;
    await hostPeers.update(status(roster3, [handoff]));
    await waitFor(() => engine.keyring.activeEpoch === 3 && broadcasted.length > 0);
    const recipients = broadcasted.flat().flatMap(p => p.kind === 'vfs-key-wrap' ? Object.keys(p.chunk.body.wraps) : []);
    expect(recipients).not.toContain(oldAgent.id);
    expect(recipients).toContain(newAgent.id);
    expect(engine.keyring.hasRotatedRetired(oldAgent.id)).toBe(true);
    expect(engine.keyring.hasRotatedRevoked(oldAgent.id)).toBe(false);
    // Seen again (the next status, a restart), it is not rotated for twice.
    await hostPeers.update(status(roster3, [handoff]));
    await Bun.sleep(50);
    expect(engine.keyring.activeEpoch).toBe(3);
  });

  test('R2-Finding 4: permanentFailure and close() clear frame hint so subsequent vfs-* packets drop early', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    const peers = new BrowserPeers({} as never, roomId, dev.id, 's-1', () => {}, () => {}) as any;
    peers.fenced(await claimFence(`owner:${dev.id}:${roomId}`));
    await peers.load();
    cleanups.push(() => peers.close());

    let clearCalls = 0;
    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      clearFrameHint: () => {
        clearCalls++;
        peers.setVfsFrameHint(undefined);
      },
    });
    cleanups.push(() => vfs.close());

    let hintFired = 0;
    peers.setVfsFrameHint(() => { hintFired++; });

    // 1. Non-persistent store latches permanentFailure and clears frame hint!
    await vfs.ensureOpen({
      memberId,
      isHost: true,
      relayEnabled: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      openStore: async () => ({
        store: new MemoryVfsStore(),
        persistent: false,
        reason: 'Private browsing disables IndexedDB.',
      }),
    });
    expect(vfs.state()).toEqual({
      status: 'unavailable',
      epoch: 0,
      error: 'Private browsing disables IndexedDB.',
    });
    expect(clearCalls).toBe(1);
    expect(peers.onVfsFrameHint).toBeUndefined();

    // 2. Subsequent vfs-* packet is dropped early before buffering or chat transaction!
    const origTx = peers.transaction.bind(peers);
    let txCalls = 0;
    peers.transaction = (work: () => Promise<unknown>) => {
      txCalls++;
      return origTx(work);
    };
    peers.handleIncomingPacket(dev.id, { kind: 'vfs-record', v: 1, roomId } as never, false);
    expect(hintFired).toBe(0);
    expect(txCalls).toBe(0);
    expect(peers.vfsBufferedDataFrames).toHaveLength(0);

    // 3. close() also clears frame hint on a fresh session!
    let clearCalls2 = 0;
    const vfs2 = createBrowserVfsSession({
      roomId,
      broadcast: () => {},
      clearFrameHint: () => { clearCalls2++; },
    });
    await vfs2.close();
    expect(clearCalls2).toBe(1);
  });

  test('R3-1: malformed key frames rejected before buffering; key buffer deduplicates and enforces 64-frame / 256 KiB cap', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    const hostStore = new MemoryVfsStore();
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      store: await hostStore.openRoom(roomId),
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    const boot = await hostEngine.bootstrapEpoch1(roster);
    cleanups.push(() => hostEngine.close());

    const peers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    peers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await peers.load();
    cleanups.push(() => peers.close());
    await peers.update({
      roomId,
      title: 'Bounded Key Buffer Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: peerDev.id,
      memberId: peerMember,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap },
      ],
    });

    let hintCalls = 0;
    peers.setVfsFrameHint(() => { hintCalls++; });

    // 1. Malformed junk vfs-key-grant is rejected immediately (false, 0 buffered, 0 hints).
    const junkOk = await peers.bufferLazyVfsFrame(hostDev.id, hostMember, { kind: 'vfs-key-grant', v: 1, roomId }, true);
    expect(junkOk).toBe(false);
    expect(hintCalls).toBe(0);
    expect(peers.vfsBufferedKeyFrames.size).toBe(0);

    // 2. Valid key-epoch packet buffers once; duplicate retries deduplicate without adding slots or bytes.
    const epochPkt = boot.packets.find(p => p.kind === 'vfs-key-epoch')!;
    const p1 = peers.bufferLazyVfsFrame(hostDev.id, hostMember, epochPkt, true);
    const bytesAfterOne = peers.vfsBufferedKeyBytes;
    const p2 = peers.bufferLazyVfsFrame(hostDev.id, hostMember, epochPkt, true);
    expect(peers.vfsBufferedKeyFrames.size).toBe(1);
    expect(peers.vfsBufferedKeyBytes).toBe(bytesAfterOne);

    // 3. Cap at 64 frames / 256 KiB: fill with distinct synthetic valid-shaped epoch headers across distinct members
    //    so ReceiveQuota does not trip first, and verify the 65th frame is refused with false!
    for (let ep = 2; ep <= 65; ep++) {
      const cloned = structuredClone(epochPkt) as any;
      cloned.header.body.epoch = ep;
      cloned.header.body.prevEpochHash = '0'.repeat(64);
      const resPromise = peers.bufferLazyVfsFrame(hostDev.id, `member-${ep}`, cloned, true);
      if (ep === 65) {
        expect(await resPromise).toBe(false);
      }
    }
    expect(peers.vfsBufferedKeyFrames.size).toBe(64);
    expect(peers.vfsBufferedKeyBytes).toBeLessThanOrEqual(262_144);

    // Clean up pending promises so no dangling waiters remain.
    peers.setVfsFrameHint(undefined);
    expect(await p1).toBe(false);
    expect(await p2).toBe(false);
  });

  test('R3-2: transient relayEnabled:false transitions to unavailable and recovers cleanly to ready when relayEnabled becomes true', async () => {
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const dev = await makeDeviceIdentity(roomId, memberId);
    const roster = await makeSignedRoster(roomId, dev, [dev]);
    const peers = new BrowserPeers({} as never, roomId, dev.id, 's-1', () => {}, () => {}) as any;
    peers.fenced(await claimFence(`owner:${dev.id}:${roomId}`));
    await peers.load();

    let clearHintCalls = 0;
    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => peers.sendVfsPackets(pkts),
      attachEngine: (eng, opts) => peers.setVfsEngine(eng, opts),
      clearFrameHint: () => { clearHintCalls++; },
    });
    peers.setVfsFrameHint(() => { void vfs.activate({ reason: 'frame' }); });
    cleanups.push(async () => {
      await vfs.close();
      await peers.close();
    });

    const store = new MemoryVfsStore();
    // 1. Admitted initially with relayEnabled: false -> unavailable, frame hint NOT permanently cleared.
    vfs.setAdmittedParams({
      memberId,
      isHost: true,
      relayEnabled: false,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store,
    });
    expect(vfs.state()).toEqual({
      status: 'unavailable',
      epoch: 0,
      error: 'Shared documents require a relay-enabled room service.',
    });
    expect(clearHintCalls).toBe(0);

    // 2. Later status brings relayEnabled: true + host-signed roster -> recovers cleanly to ready!
    await peers.update({
      roomId,
      title: 'Relay Recovery Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: dev.id,
      memberId,
      ownerId: memberId,
      roster,
      members: [{ id: memberId, name: 'Host', role: 'human' as const }],
      devices: [
        { id: dev.id, publicKey: dev.publicKey, label: 'Host', memberId, admittedAt: 1, session: 's-1', enc: dev.encPublicKey, encVersion: dev.encVersion, encSig: dev.encSig, cap: dev.cap },
      ],
    });
    vfs.setAdmittedParams({
      memberId,
      isHost: true,
      relayEnabled: true,
      deviceId: dev.id,
      encPrivateKey: dev.encKeys.privateKey,
      encVersion: dev.encVersion,
      signFn: dev.signFn,
      store,
    });
    await vfs.activate();
    await waitFor(() => vfs.state().status === 'ready');
    expect(vfs.state().epoch).toBe(1);
  });

  test('R3-3: roster changing mid-bootstrapEpoch1 delivers minted epoch to safe intersection targets (excluding newly revoked) and re-runs', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const stayMember = crypto.randomUUID();
    const revokeMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const stayDev = await makeDeviceIdentity(roomId, stayMember);
    const revokeDev = await makeDeviceIdentity(roomId, revokeMember);

    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev, stayDev, revokeDev], 1, '');
    const roster2Body = {
      v: 1 as const,
      room: roomId,
      version: 2,
      prev: await hashRosterBody(roster1.body),
      at: Date.now() + 1_000,
      host: hostDev.id,
      devices: roster1.body.devices.filter(d => d.id !== revokeDev.id),
      removed: [{ id: revokeDev.id, at: Date.now(), revoked: true }],
    };
    const roster2 = await signRoster(roster2Body, hostDev.signFn);

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    await hostPeers.load();
    const store = new MemoryVfsStore();
    const engine = await VfsRoomEngine.open({
      roomId,
      store: await store.openRoom(roomId),
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    cleanups.push(async () => {
      await engine.close();
      await hostPeers.close();
    });

    const sends: Array<{ packets: readonly VfsPacket[]; targetIds?: readonly string[] }> = [];
    hostPeers.sendVfsPackets = (pkts: readonly VfsPacket[], targetIds?: readonly string[]) => {
      sends.push({ packets: [...pkts], targetIds: targetIds ? [...targetIds] : undefined });
      return true;
    };

    const makeStatus = (r: SignedRoster) => ({
      roomId,
      title: 'Intersection Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: hostDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      roster: r,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: stayMember, name: 'Stay', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: stayDev.id, publicKey: stayDev.publicKey, label: 'Stay', memberId: stayMember, admittedAt: 2, session: 's-stay', enc: stayDev.encPublicKey, encVersion: stayDev.encVersion, encSig: stayDev.encSig, cap: stayDev.cap },
      ],
    });
    await hostPeers.update(makeStatus(roster1));

    const origBootstrap = engine.bootstrapEpoch1.bind(engine);
    engine.bootstrapEpoch1 = async (r: SignedRoster) => {
      const res = await origBootstrap(r);
      await hostPeers.update(makeStatus(roster2));
      return res;
    };

    hostPeers.setVfsEngine(engine, { manageEpochs: true });
    await waitFor(() => engine.keyring.activeEpoch === 2 && sends.length >= 2);
    // First send: Epoch 1 delivered ONLY to safe intersection target [stayDev.id], NEVER to revokeDev.id!
    expect(sends[0]!.targetIds).toEqual([stayDev.id]);
    // Second send: re-run rotated to Epoch 2 against roster2!
    const ep2Header = sends[1]!.packets.find(p => p.kind === 'vfs-key-epoch') as any;
    expect(ep2Header?.header?.body?.epoch).toBe(2);
  });

  test('R3-4: buffered vfs-have replays OUTSIDE chat transaction() after key+data replay', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    const hostStore = new MemoryVfsStore();
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      store: await hostStore.openRoom(roomId),
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    const boot = await hostEngine.bootstrapEpoch1(roster);
    const havePkt = await hostEngine.buildHave();

    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await peerPeers.load();
    await peerPeers.update({
      roomId,
      title: 'Out-of-Tx Have Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: peerDev.id,
      memberId: peerMember,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap },
      ],
    });
    peerPeers.setVfsFrameHint(() => {});

    const keyWaiter = peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, boot.packets[0], true);
    const haveWaiter = peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, havePkt, true);

    let inTransaction = false;
    let serveCalledInsideTx: boolean | undefined;
    const origTx = peerPeers.transaction.bind(peerPeers);
    peerPeers.transaction = (work: () => Promise<unknown>) =>
      origTx(async () => {
        inTransaction = true;
        try { return await work(); } finally { inTransaction = false; }
      });
    const origServe = peerPeers.serveVfsHave.bind(peerPeers);
    peerPeers.serveVfsHave = async (...args: unknown[]) => {
      serveCalledInsideTx = inTransaction;
      return origServe(...args);
    };

    const peerStore = new MemoryVfsStore();
    const peerEngine = await VfsRoomEngine.open({
      roomId,
      store: await peerStore.openRoom(roomId),
      selfMemberId: peerMember,
      selfDeviceId: peerDev.id,
      selfRole: 'human',
      selfEncPrivateKey: peerDev.encKeys.privateKey,
      selfEncVersion: peerDev.encVersion,
      sign: peerDev.signFn,
      isHost: false,
    });
    cleanups.push(async () => {
      await hostEngine.close();
      await peerEngine.close();
      await peerPeers.close();
    });

    peerPeers.setVfsEngine(peerEngine, { manageEpochs: false });
    expect(await keyWaiter).toBe(true);
    expect(await haveWaiter).toBe(true);
    expect(serveCalledInsideTx).toBe(false);
  });

  test('R3-5: historical revocations on entry stay dormant and live revocation in chat-only room never mints Epoch 1', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const oldMember = crypto.randomUUID();
    const liveMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const oldDev = await makeDeviceIdentity(roomId, oldMember);
    const liveDev = await makeDeviceIdentity(roomId, liveMember);

    // Initial roster ALREADY has a historical revoked device (oldDev), room never used Documents!
    const roster1Body = {
      v: 1 as const,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: hostDev.id,
      devices: [
        { id: hostDev.id, sign: hostDev.publicKey, enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap, memberId: hostMember, role: 'human' as const },
        { id: liveDev.id, sign: liveDev.publicKey, enc: liveDev.encPublicKey, encVersion: liveDev.encVersion, encSig: liveDev.encSig, cap: liveDev.cap, memberId: liveMember, role: 'human' as const },
      ].sort((a, b) => a.id.localeCompare(b.id)),
      removed: [{ id: oldDev.id, at: Date.now() - 10_000, revoked: true }],
    };
    const roster1 = await signRoster(roster1Body, hostDev.signFn);

    const roster2Body = {
      ...roster1Body,
      version: 2,
      prev: await hashRosterBody(roster1.body),
      at: Date.now() + 1_000,
      devices: roster1Body.devices.filter(d => d.id === hostDev.id),
      removed: [...roster1Body.removed, { id: liveDev.id, at: Date.now(), revoked: true }],
    };
    const roster2 = await signRoster(roster2Body, hostDev.signFn);

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    await hostPeers.load();

    let storeOpens = 0;
    const emptyStore = new MemoryVfsStore();
    const origOpen = emptyStore.openRoom.bind(emptyStore);
    emptyStore.openRoom = async (rid, q) => {
      storeOpens++;
      return origOpen(rid, q);
    };

    const vfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => hostPeers.sendVfsPackets(pkts),
      attachEngine: (eng, opts) => hostPeers.setVfsEngine(eng, opts),
      hasPersistedEpochHint: () => false,
      markPersistedEpochHint: () => {},
    });
    hostPeers.setVfsRosterHint(() => { void vfs.activate({ reason: 'revocation-check' }); });
    cleanups.push(async () => {
      await vfs.close();
      await hostPeers.close();
    });

    const makeStatus = (r: SignedRoster) => ({
      roomId,
      title: 'Historical Revoke Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: hostDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      roster: r,
      members: [{ id: hostMember, name: 'Host', role: 'human' as const }],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
      ],
    });

    // 1. Historical revocation on entry -> room stays 100% dormant (0 IDB opens, 0 Epoch 1)!
    await hostPeers.update(makeStatus(roster1));
    vfs.setAdmittedParams({
      memberId: hostMember,
      isHost: true,
      relayEnabled: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: emptyStore,
    });
    await Bun.sleep(30);
    expect(storeOpens).toBe(0);
    expect(hostPeers.vfs()).toBeUndefined();

    // 2. Live new revocation arrives in chat-only room -> checks IDB (epoch === 0) and does NOT mint Epoch 1!
    await hostPeers.update(makeStatus(roster2));
    await waitFor(() => storeOpens === 1 && hostPeers.vfs() !== undefined);
    await Bun.sleep(30);
    expect(hostPeers.vfs().keyring.activeEpoch).toBe(0);

    // 3. Clicking Documents later (user activate) mints Epoch 1 cleanly!
    await vfs.activate({ reason: 'user' });
    // As with rotation, the keyring holds Epoch 1 before bootstrapEpoch1 persists it and emits
    // `epoch-updated`, so wait on the session's state.
    await waitFor(() => vfs.state().epoch === 1);
    expect(vfs.state()).toEqual({ status: 'ready', epoch: 1 });
    expect(hostPeers.vfs().keyring.activeEpoch).toBe(1);
  });

  test('R4-1: revocation-woken host promotes allowBootstrapEpoch1 when authorized guest sends vfs-have and delivers grants', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const guestMember = crypto.randomUUID();
    const revokedMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const guestDev = await makeDeviceIdentity(roomId, guestMember);
    const revokedDev = await makeDeviceIdentity(roomId, revokedMember);

    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev, guestDev, revokedDev], 1, '');
    const roster2Body = {
      v: 1 as const,
      room: roomId,
      version: 2,
      prev: await hashRosterBody(roster1.body),
      at: Date.now() + 1_000,
      host: hostDev.id,
      devices: roster1.body.devices.filter(d => d.id !== revokedDev.id),
      removed: [{ id: revokedDev.id, at: Date.now(), revoked: true }],
    };
    const roster2 = await signRoster(roster2Body, hostDev.signFn);

    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, () => {}) as any;
    const guestPeers = new BrowserPeers({} as never, roomId, guestDev.id, 's-guest', () => {}, () => {}) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    guestPeers.fenced(await claimFence(`owner:${guestDev.id}:${roomId}`));
    await hostPeers.load();
    await guestPeers.load();

    const [hostChan, guestChan] = makeChannelPair();
    const hostPeerEntry = { pc: { connectionState: 'connected', close() {} }, session: 's-guest', started: Date.now(), sent: new Map(), resync: new Resync() };
    const guestPeerEntry = { pc: { connectionState: 'connected', close() {} }, session: 's-host', started: Date.now(), sent: new Map(), resync: new Resync() };
    hostPeers.peers.set(guestDev.id, hostPeerEntry);
    guestPeers.peers.set(hostDev.id, guestPeerEntry);
    hostPeers.channelVerified(hostPeerEntry, guestDev.id, hostChan);
    guestPeers.channelVerified(guestPeerEntry, hostDev.id, guestChan);

    let hostMarkerSet = false;
    const hostVfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => hostPeers.sendVfsPackets(pkts),
      attachEngine: (eng, opts) => hostPeers.setVfsEngine(eng, opts),
      hasPersistedEpochHint: () => hostMarkerSet,
      markPersistedEpochHint: () => { hostMarkerSet = true; },
    });
    const guestVfs = createBrowserVfsSession({
      roomId,
      broadcast: pkts => guestPeers.sendVfsPackets(pkts),
      attachEngine: (eng, opts) => guestPeers.setVfsEngine(eng, opts),
    });
    hostPeers.setVfsFrameHint(() => { void hostVfs.activate({ reason: 'frame' }); });
    hostPeers.setVfsRosterHint(() => { void hostVfs.activate({ reason: 'revocation-check' }); });
    cleanups.push(async () => {
      await hostVfs.close();
      await guestVfs.close();
      await hostPeers.close();
      await guestPeers.close();
    });

    const makeStatus = (self: typeof hostDev, r: SignedRoster) => ({
      roomId,
      title: 'Revoke Promote Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: self.id,
      memberId: self.memberId,
      ownerId: hostMember,
      roster: r,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: guestMember, name: 'Guest', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: guestDev.id, publicKey: guestDev.publicKey, label: 'Guest', memberId: guestMember, admittedAt: 2, session: 's-guest', enc: guestDev.encPublicKey, encVersion: guestDev.encVersion, encSig: guestDev.encSig, cap: guestDev.cap },
      ],
    });

    await hostPeers.update(makeStatus(hostDev, roster1));
    await guestPeers.update(makeStatus(guestDev, roster2));
    hostVfs.setAdmittedParams({
      memberId: hostMember,
      isHost: true,
      relayEnabled: true,
      deviceId: hostDev.id,
      encPrivateKey: hostDev.encKeys.privateKey,
      encVersion: hostDev.encVersion,
      signFn: hostDev.signFn,
      store: new MemoryVfsStore(),
    });

    // Live revocation wakes host in revocation-check mode -> opens engine with epoch 0, does NOT mint Epoch 1!
    await hostPeers.update(makeStatus(hostDev, roster2));
    await waitFor(() => hostPeers.vfs() !== undefined);
    await Bun.sleep(30);
    expect(hostPeers.vfs().keyring.activeEpoch).toBe(0);

    // Authorized guest opens Documents and sends vfs-have -> host promotes allowBootstrapEpoch1, mints Epoch 1, and delivers grants!
    await guestVfs.ensureOpen({
      memberId: guestMember,
      isHost: false,
      relayEnabled: true,
      deviceId: guestDev.id,
      encPrivateKey: guestDev.encKeys.privateKey,
      encVersion: guestDev.encVersion,
      signFn: guestDev.signFn,
      store: new MemoryVfsStore(),
    });
    await waitFor(() => hostVfs.state().status === 'ready' && guestVfs.state().status === 'ready');
    expect(hostVfs.state().epoch).toBe(1);
    expect(guestVfs.state().epoch).toBe(1);
    expect(hostMarkerSet).toBe(true);
  });

  test('R4-2: 30 buffered frames (burst limit) including vfs-key-epoch replay without double-charging quota', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    const hostStore = new MemoryVfsStore();
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      store: await hostStore.openRoom(roomId),
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    const boot = await hostEngine.bootstrapEpoch1(roster);
    // Produce 28 valid vfs-record packets + 2 key packets (epoch + wrap) = 30 total (exact VFS_QUOTA_BURST).
    const records: VfsPacket[] = [];
    for (let i = 0; i < 28; i++) {
      const res = await hostEngine.upsertDoc({
        nodeIdOrPath: `burst/doc-${i}.md`,
        content: `content-${i}`,
        requestId: crypto.randomUUID(),
      });
      records.push(res.outbound[0]!);
    }

    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await peerPeers.load();
    await peerPeers.update({
      roomId,
      title: 'Burst Quota Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: peerDev.id,
      memberId: peerMember,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap },
      ],
    });
    peerPeers.setVfsFrameHint(() => {});

    // Buffer all 28 records + 2 key packets = 30 frames (exhausts the 30-burst bucket once).
    const waiters: Promise<boolean>[] = [];
    for (const rec of records) {
      waiters.push(peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, rec, true));
    }
    for (const pkt of boot.packets) {
      waiters.push(peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, pkt, true));
    }

    const peerStore = new MemoryVfsStore();
    const peerEngine = await VfsRoomEngine.open({
      roomId,
      store: await peerStore.openRoom(roomId),
      selfMemberId: peerMember,
      selfDeviceId: peerDev.id,
      selfRole: 'human',
      selfEncPrivateKey: peerDev.encKeys.privateKey,
      selfEncVersion: peerDev.encVersion,
      sign: peerDev.signFn,
      isHost: false,
    });
    cleanups.push(async () => {
      await hostEngine.close();
      await peerEngine.close();
      await peerPeers.close();
    });

    peerPeers.setVfsEngine(peerEngine, { manageEpochs: false });
    const results = await Promise.all(waiters);
    expect(results.every(Boolean)).toBe(true);
    await waitFor(() => peerEngine.keyring.activeEpoch === 1);
  });

  test('R4-3: forged vfs-key-epoch does not collide with real signed vfs-key-epoch in pre-attach key buffer', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');

    const hostStore = new MemoryVfsStore();
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      store: await hostStore.openRoom(roomId),
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    const boot = await hostEngine.bootstrapEpoch1(roster);
    const realEpoch = boot.packets.find(p => p.kind === 'vfs-key-epoch')!;
    const realWrap = boot.packets.find(p => p.kind === 'vfs-key-wrap')!;
    // Shape-valid forgery with same epoch & hostDeviceId but corrupted signature.
    const forgedEpoch = structuredClone(realEpoch) as any;
    forgedEpoch.header.signature = 'A'.repeat(86) + '==';

    const peerPeers = new BrowserPeers({} as never, roomId, peerDev.id, 's-peer', () => {}, () => {}) as any;
    peerPeers.fenced(await claimFence(`owner:${peerDev.id}:${roomId}`));
    await peerPeers.load();
    await peerPeers.update({
      roomId,
      title: 'Content Dedupe Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: peerDev.id,
      memberId: peerMember,
      ownerId: hostMember,
      roster,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        { id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap },
      ],
    });
    peerPeers.setVfsFrameHint(() => {});

    // Forgery arrives FIRST, then real signed epoch + wrap -> distinct dedupe keys!
    const forgedWaiter = peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, forgedEpoch, true);
    const realWaiter = peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, realEpoch, true);
    const wrapWaiter = peerPeers.bufferLazyVfsFrame(hostDev.id, hostMember, realWrap, true);
    expect(peerPeers.vfsBufferedKeyFrames.size).toBe(3);

    const peerStore = new MemoryVfsStore();
    const peerEngine = await VfsRoomEngine.open({
      roomId,
      store: await peerStore.openRoom(roomId),
      selfMemberId: peerMember,
      selfDeviceId: peerDev.id,
      selfRole: 'human',
      selfEncPrivateKey: peerDev.encKeys.privateKey,
      selfEncVersion: peerDev.encVersion,
      sign: peerDev.signFn,
      isHost: false,
    });
    cleanups.push(async () => {
      await hostEngine.close();
      await peerEngine.close();
      await peerPeers.close();
    });

    peerPeers.setVfsEngine(peerEngine, { manageEpochs: false });
    await forgedWaiter;
    expect(await realWaiter).toBe(true);
    expect(await wrapWaiter).toBe(true);
    expect(peerEngine.keyring.activeEpoch).toBe(1);
  });

  test('R4-4: close() during serveVfsHave never throws or calls fail(), and revoked peer buffered vfs-have is skipped', async () => {
    const roomId = crypto.randomUUID();
    const hostMember = crypto.randomUUID();
    const peerMember = crypto.randomUUID();
    const hostDev = await makeDeviceIdentity(roomId, hostMember);
    const peerDev = await makeDeviceIdentity(roomId, peerMember);
    const roster1 = await makeSignedRoster(roomId, hostDev, [hostDev, peerDev], 1, '');
    const roster2Body = {
      v: 1 as const,
      room: roomId,
      version: 2,
      prev: await hashRosterBody(roster1.body),
      at: Date.now() + 1_000,
      host: hostDev.id,
      devices: roster1.body.devices.filter(d => d.id === hostDev.id),
      removed: [{ id: peerDev.id, at: Date.now(), revoked: true }],
    };
    const roster2 = await signRoster(roster2Body, hostDev.signFn);

    const errors: string[] = [];
    const hostPeers = new BrowserPeers({} as never, roomId, hostDev.id, 's-host', () => {}, msg => errors.push(msg)) as any;
    hostPeers.fenced(await claimFence(`owner:${hostDev.id}:${roomId}`));
    await hostPeers.load();

    const makeStatus = (r: SignedRoster) => ({
      roomId,
      title: 'Close Race Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: hostDev.id,
      memberId: hostMember,
      ownerId: hostMember,
      roster: r,
      members: [
        { id: hostMember, name: 'Host', role: 'human' as const },
        { id: peerMember, name: 'Peer', role: 'human' as const },
      ],
      devices: [
        { id: hostDev.id, publicKey: hostDev.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host', enc: hostDev.encPublicKey, encVersion: hostDev.encVersion, encSig: hostDev.encSig, cap: hostDev.cap },
        ...(r.body.version === 1
          ? [{ id: peerDev.id, publicKey: peerDev.publicKey, label: 'Peer', memberId: peerMember, admittedAt: 2, session: 's-peer', enc: peerDev.encPublicKey, encVersion: peerDev.encVersion, encSig: peerDev.encSig, cap: peerDev.cap }]
          : []),
      ],
    });
    await hostPeers.update(makeStatus(roster1));

    const peerStore = new MemoryVfsStore();
    const peerEngine = await VfsRoomEngine.open({
      roomId,
      store: await peerStore.openRoom(roomId),
      selfMemberId: peerMember,
      selfDeviceId: peerDev.id,
      selfRole: 'human',
      selfEncPrivateKey: peerDev.encKeys.privateKey,
      selfEncVersion: peerDev.encVersion,
      sign: peerDev.signFn,
      isHost: false,
    });
    const peerHave = await peerEngine.buildHave();

    // Part A: peer sends vfs-have over relay while buffered, then peer is REVOKED before engine attaches ->
    // serves 0 packets AND acks cursor (resolves true for relay so cursor never stalls for 10 min)!
    const ackedCursors: number[] = [];
    const sentPackets: unknown[] = [];
    hostPeers.relayClient = {
      isConnected: () => true,
      pendingPrimaryCount: 0,
      enqueuePacket: (pkt: unknown) => { sentPackets.push(pkt); return 'r-out'; },
      ackCursor: (c: number) => ackedCursors.push(c),
      stop: () => {},
    };
    hostPeers.setVfsFrameHint(() => {});
    const bufferedPromise = hostPeers.handleIncomingPacket(peerDev.id, peerHave as never, true, undefined, undefined, {
      cursor: 101,
      replay: { from: peerDev.id, id: 'have-buf-1' },
      volatile: true,
    });
    await hostPeers.update(makeStatus(roster2));

    const hostStore = new MemoryVfsStore();
    const hostEngine = await VfsRoomEngine.open({
      roomId,
      store: await hostStore.openRoom(roomId),
      selfMemberId: hostMember,
      selfDeviceId: hostDev.id,
      selfRole: 'human',
      selfEncPrivateKey: hostDev.encKeys.privateKey,
      selfEncVersion: hostDev.encVersion,
      sign: hostDev.signFn,
      isHost: true,
    });
    cleanups.push(async () => {
      await peerEngine.close();
      await hostEngine.close();
    });
    hostPeers.setVfsEngine(hostEngine, { manageEpochs: false });
    await bufferedPromise;
    expect(sentPackets).toHaveLength(0);
    expect(ackedCursors).toContain(101);

    // Live unauthorized relay vfs-have from revoked peer ALSO serves 0 packets AND acks cursor!
    await hostPeers.handleIncomingPacket(peerDev.id, peerHave as never, true, undefined, undefined, { cursor: 102 });
    expect(sentPackets).toHaveLength(0);
    expect(ackedCursors).toContain(102);

    // Pre-attach unauthorized relay vfs-have when engine is detached ALSO serves 0 packets AND acks cursor!
    hostPeers.setVfsEngine(undefined);
    hostPeers.setVfsFrameHint(() => {});
    await hostPeers.handleIncomingPacket(peerDev.id, peerHave as never, true, undefined, undefined, { cursor: 103 });
    expect(sentPackets).toHaveLength(0);
    expect(ackedCursors).toContain(103);

    // Part B: close() mid-flight during serveVfsHave -> resolves false cleanly with 0 errors and 0 fail() calls!
    // A second host device: the first one keeps roster 2 as its anchor and would refuse roster 1 after a reload.
    const hostDevB = await makeDeviceIdentity(roomId, hostMember);
    const roster1B = await makeSignedRoster(roomId, hostDevB, [hostDevB, peerDev], 1, '');
    const statusB = makeStatus(roster1);
    statusB.roster = roster1B;
    statusB.deviceId = hostDevB.id;
    statusB.devices = [
      { id: hostDevB.id, publicKey: hostDevB.publicKey, label: 'Host', memberId: hostMember, admittedAt: 1, session: 's-host-b', enc: hostDevB.encPublicKey, encVersion: hostDevB.encVersion, encSig: hostDevB.encSig, cap: hostDevB.cap },
      ...statusB.devices.filter(d => d.id === peerDev.id),
    ];
    const hostPeersB = new BrowserPeers({} as never, roomId, hostDevB.id, 's-host-b', () => {}, msg => errors.push(msg)) as any;
    hostPeersB.fenced(await claimFence(`owner:${hostDevB.id}:${roomId}`));
    await hostPeersB.load();
    await hostPeersB.update(statusB);
    hostPeersB.setVfsEngine(hostEngine, { manageEpochs: false });
    let frontierReached = false;
    let releaseFrontier!: () => void;
    const gate = new Promise<void>(r => { releaseFrontier = r; });
    const origFrontier = hostEngine.getFrontierHash.bind(hostEngine);
    hostEngine.getFrontierHash = async () => {
      frontierReached = true;
      await gate;
      return origFrontier();
    };
    const servePromise = hostPeersB.serveVfsHave(peerDev.id, peerHave, undefined, false);
    await waitFor(() => frontierReached);
    hostPeersB.setVfsEngine(undefined);
    const closePromise = hostPeersB.close();
    releaseFrontier();
    expect(await servePromise).toBe(false);
    await closePromise;
    await hostPeers.close();
    expect(errors).toHaveLength(0);
  });
});
