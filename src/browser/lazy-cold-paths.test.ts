import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { castVote, decisionOpKey, foldDecisions, openDecision, reviseDecision } from './decisions';
import { taskBody } from './board';
import { BrowserPeers } from './peers';
import { Resync } from './pacer';
import { BrowserSource, type RoomSession } from './source';
import { claimFence, identity } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

installFakeIndexedDB();

const repoRoot = resolve(import.meta.dir, '..', '..');

const keyPair = async () => {
  const keys = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes);
    return Buffer.from(sig).toString('base64');
  };
  return { id, publicKey, sign };
};

type FakeChannel = {
  readyState: string;
  bufferedAmount: number;
  sent: string[];
  send(text: string): void;
  onmessage?: (event: { data: string }) => void;
  bufferedAmountLowThreshold: number;
  addEventListener(): void;
};

const fakeChannel = (): FakeChannel => ({
  readyState: 'open',
  bufferedAmount: 0,
  sent: [],
  send(text) {
    this.sent.push(text);
  },
  bufferedAmountLowThreshold: 0,
  addEventListener() {},
});

beforeEach(() => {
  fakeStorage.records.clear();
  fakeStorage.failReads.clear();
  fakeStorage.failWith = undefined;
});

async function openColdRoom() {
  const local = await identity();
  const roomId = crypto.randomUUID();
  const me = crypto.randomUUID();
  const ready = Promise.withResolvers<RoomSession>();
  const api = {
    command: async (action: string) => {
      if (action === 'status') {
        return {
          roomId,
          title: 'Audit Footer Room',
          epoch: 'e1',
          hostOnline: true,
          deviceId: local.id,
          memberId: me,
          ownerId: me,
          members: [{ id: me, name: 'Me', role: 'human' }],
          devices: [{ id: local.id, publicKey: local.publicKey, label: 'local', memberId: me, admittedAt: 1 }],
          signals: [],
        };
      }
      return {};
    },
  };
  const source = new BrowserSource(api as never, 50);
  const handle = source.open(roomId, local.id, {
    ready: ready.resolve,
    status: () => {},
    messages: () => {},
    network: () => {},
    board: () => {},
    files: () => {},
    activity: () => {},
    decisions: () => {},
    reactions: () => {},
    position: () => {},
    closed: () => {},
    recent: () => {},
    lost: () => {},
  });
  const session = await Promise.race([ready.promise, handle.done.then(() => { throw new Error('Room closed before ready'); })]);
  return { local, roomId, session, handle };
}

describe('cold browser subsystems stay out of initial static imports and preserve strict arrival ordering', () => {
  test('peers.ts, source.ts, and in-thread-data-plane.ts have zero static value imports of lazy cold modules', () => {
    const checkNoStaticValueImports = (relPath: string, forbiddenSpecifiers: readonly string[]) => {
      const text = readFileSync(join(repoRoot, relPath), 'utf8');
      for (const spec of forbiddenSpecifiers) {
        const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Match `import { ... } from '<spec>'` or `import x from '<spec>'` or `import '<spec>'`, excluding `import type`
        const valueImportRe = new RegExp(`^\\s*import\\s+(?!type\\b)[^;]*?from\\s+['"]${escaped}['"]`, 'm');
        const sideEffectImportRe = new RegExp(`^\\s*import\\s+['"]${escaped}['"]`, 'm');
        expect(valueImportRe.test(text)).toBe(false);
        expect(sideEffectImportRe.test(text)).toBe(false);
      }
    };

    checkNoStaticValueImports('src/browser/peers.ts', [
      './board',
      './decisions',
      './desktop-join',
      './vfs-peers',
      './vfs/constants',
      './vfs/envelope',
      './vfs/wire',
      './vfs/pacing',
      './vfs/engine',
      './topic-curation',
      './operator-requests',
      './roster-check',
      './roster-publish',
      './roster-gossip',
      './state-boundary',
      './companion-attest',
    ]);

    checkNoStaticValueImports('src/browser/source.ts', [
      './vfs-browser',
      './canvas-browser',
      './desktop-join',
      './audit-footer',
      './multi-tab',
      './command-flow',
      './device-code-view',
    ]);

    checkNoStaticValueImports('web/src/app/data-plane/in-thread-data-plane.ts', [
      '@domain/browser/decisions',
      '@domain/browser/board',
      '@domain/browser/desktop-join',
      '@domain/browser/vfs-browser',
      '@domain/browser/audit-trail',
      '@domain/browser/audit-footer',
      '@domain/browser/operator-requests',
    ]);
  });

  test('back-to-back task and decision packets arriving while lazy modules first load preserve exact FIFO ordering', async () => {
    const local = await identity();
    const remote = await keyPair();
    const roomId = crypto.randomUUID();
    const me = crypto.randomUUID();
    const them = crypto.randomUUID();

    const boardSnapshots: number[] = [];
    const decisionSnapshots: number[] = [];
    const peers = new BrowserPeers(
      {} as never,
      roomId,
      local.id,
      'session',
      () => {},
      () => {},
      tasks => boardSnapshots.push(tasks[0]?.revision ?? 0),
      () => {},
      () => {},
      ops => decisionSnapshots.push(ops.length),
    ) as any;

    peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await peers.load();
    boardSnapshots.length = 0;
    decisionSnapshots.length = 0;
    // Simulate cold state before `./board` or `./decisions` has been cached on this instance.
    expect(peers.boardMod).toBeUndefined();
    expect(peers.decisionsMod).toBeUndefined();

    peers.status = {
      roomId,
      title: 'Ordering Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: local.id,
      memberId: me,
      ownerId: me,
      members: [
        { id: me, name: 'Me', role: 'human' },
        { id: them, name: 'Them', role: 'human' },
      ],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'local', memberId: me, admittedAt: 1 },
        { id: remote.id, publicKey: remote.publicKey, label: 'remote', memberId: them, admittedAt: 1 },
      ],
    };

    const channel = fakeChannel();
    const peer = {
      pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} },
      session: 's-remote',
      started: Date.now(),
      sent: new Map(),
      resync: new Resync(),
    };
    peers.peers.set(remote.id, peer);
    peers.channelVerified(peer, remote.id, channel);

    // 1. Build a 3-step task chain (create -> doing -> done) and deliver all 3 synchronously back-to-back.
    const t1 = taskBody({
      roomId,
      deviceId: remote.id,
      memberId: them,
      change: { title: 'Ship lazy bundle split', status: 'todo' },
    });
    const t2 = taskBody({
      roomId,
      deviceId: remote.id,
      memberId: them,
      current: {
        id: t1.taskId,
        title: t1.title,
        notes: '',
        status: 'todo',
        createdBy: them,
        updatedBy: them,
        updatedAt: new Date(t1.at).toISOString(),
        revision: 1,
      },
      change: { status: 'doing' },
    });
    const t3 = taskBody({
      roomId,
      deviceId: remote.id,
      memberId: them,
      current: {
        id: t1.taskId,
        title: t1.title,
        notes: '',
        status: 'doing',
        createdBy: them,
        updatedBy: them,
        updatedAt: new Date(t2.at).toISOString(),
        revision: 2,
      },
      change: { status: 'done' },
    });

    // 2. Build a decision open -> vote -> close chain; if vote arrived ahead of open during lazy load, admissible() would drop it!
    const dOpen = openDecision({
      roomId,
      deviceId: remote.id,
      memberId: them,
      question: 'Lazy-load cold subsystems?',
      context: '',
      mode: 'choice',
      options: ['Yes', 'No'],
      askAgents: false,
      closesAt: null,
    });
    const foldedOpen = foldDecisions([dOpen], { ownerId: me, members: peers.status.members })[0]!;
    const dVote = castVote(
      { roomId, deviceId: remote.id, memberId: them },
      foldedOpen,
      foldedOpen.options[0]!.id,
      'Clear win',
      1,
    );
    const foldedVoted = foldDecisions([dOpen, dVote], { ownerId: me, members: peers.status.members })[0]!;
    const dClose = reviseDecision({ roomId, deviceId: remote.id, memberId: them }, foldedVoted, { close: true });

    for (const body of [t1, t2, t3, dOpen, dVote, dClose]) {
      const signature = await remote.sign(body);
      channel.onmessage!({ data: JSON.stringify({ body, signature }) });
    }

    while (peers.incoming.size) await Bun.sleep(2);
    await peers.serial;

    expect(boardSnapshots).toEqual([1, 2, 3]);
    expect(peers.ops.map((p: any) => p.body.revision)).toEqual([1, 2, 3]);
    expect(decisionSnapshots).toEqual([1, 2, 3]);
    const finalDecisions = foldDecisions(
      peers.decisionOps.map((p: any) => p.body),
      { ownerId: me, members: peers.status.members },
    );
    expect(finalDecisions).toHaveLength(1);
    expect(finalDecisions[0]!.state).toBe('closed');
    expect(finalDecisions[0]!.votes).toHaveLength(1);
    expect(decisionOpKey(peers.decisionOps[0].body)).toContain(dOpen.id);

    await peers.close();
  });

  test('pre-attach VFS frames followed immediately by setVfsEngine preserve key -> data -> have ordering across cold vfs-peers load', async () => {
    const local = await identity();
    const remote = await keyPair();
    const roomId = crypto.randomUUID();
    const me = crypto.randomUUID();
    const them = crypto.randomUUID();

    const peers = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    peers.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await peers.load();
    expect(peers.vfsPeersMod).toBeUndefined();

    peers.status = {
      roomId,
      title: 'Cold VFS Buffer Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: local.id,
      memberId: me,
      ownerId: me,
      members: [
        { id: me, name: 'Me', role: 'human' },
        { id: them, name: 'Them', role: 'human' },
      ],
      devices: [
        { id: local.id, publicKey: local.publicKey, label: 'local', memberId: me, admittedAt: 1 },
        { id: remote.id, publicKey: remote.publicKey, label: 'remote', memberId: them, admittedAt: 1 },
      ],
    };

    const channel = fakeChannel();
    const peer = {
      pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} },
      session: 's-remote',
      started: Date.now(),
      sent: new Map(),
      resync: new Resync(),
    };
    peers.peers.set(remote.id, peer);
    peers.channelVerified(peer, remote.id, channel);
    peers.setVfsFrameHint(() => {});

    const events: string[] = [];
    const opsPacket = { kind: 'vfs-ops', v: 1, roomId, deviceId: remote.id, records: [], more: false };
    const havePacket = {
      kind: 'vfs-have',
      v: 1,
      roomId,
      deviceId: remote.id,
      frontierHash: 'c'.repeat(64),
      latestEpoch: 1,
      heads: {},
    };

    // Push data + have synchronously while vfsPeersMod is cold, then attach engine immediately without awaiting!
    channel.onmessage!({ data: JSON.stringify(opsPacket) });
    channel.onmessage!({ data: JSON.stringify(havePacket) });
    peers.setVfsEngine(
      {
        getFrontierHash: async () => 'a'.repeat(64),
        buildHave: async () => ({ ...havePacket, deviceId: local.id }),
        acceptOps: async () => {
          events.push('ops');
          return { applied: 0, duplicates: 0, buffered: 0, rejected: [] };
        },
        handleHave: async () => {
          events.push('have');
          return { keyPackets: [], opsPages: [], scannedRecords: 0 };
        },
      } as never,
      { manageEpochs: false },
    );

    for (let i = 0; i < 100 && events.length < 2; i++) await Bun.sleep(10);
    expect(events).toEqual(['ops', 'have']);
    await peers.close();
  });

  test('concurrent attention reads share the initial task and decision snapshots', async () => {
    const local = await keyPair(), roomId = crypto.randomUUID(), memberId = crypto.randomUUID();
    const author = { roomId, memberId, deviceId: local.id };
    const task = taskBody({ ...author, change: { title: 'First task', status: 'todo' } });
    const decision = openDecision({ ...author, question: 'Which option?', options: ['One', 'Two'] });
    const peers = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {});
    const boardKey = 'board:' + local.id + ':' + roomId;
    const decisionKey = 'decisions:' + local.id + ':' + roomId;
    fakeStorage.records.set(boardKey, [{ body: task, signature: await local.sign(task) }]);
    fakeStorage.records.set(decisionKey, [{ body: decision, signature: await local.sign(decision) }]);
    const reads = spyOn(fakeStorage.records, 'get');
    try {
      const [first, second] = await Promise.all([peers.attentionSources(), peers.attentionSources()]);
      expect(first.tasks.map(t => t.id)).toEqual([task.taskId]);
      expect(second.decisionOps.map(d => d.id)).toEqual([decision.id]);
      for (const key of [boardKey, decisionKey]) {
        expect(reads.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
      }
    } finally {
      reads.mockRestore();
      await peers.close();
    }
  });

  test('a targeted cold VFS send waits for its verified roster', async () => {
    const local = await identity(), roomId = crypto.randomUUID(), target = crypto.randomUUID();
    const peers = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    peers.hasWorkspace = () => true;
    peers.workspacePeer = () => true;
    peers.trust.has = () => true;
    peers.relayClient = { isConnected: () => true };
    const have = { kind: 'vfs-have', v: 1, roomId, deviceId: local.id, frontierHash: 'a'.repeat(64), latestEpoch: 1, heads: {} };
    try {
      expect(peers.sendVfsPacketsToPeer(target, [have])).toBe(false);
      expect(peers.vfsRelayControlQueue).toHaveLength(0);
      expect(peers.vfsPeersModPromise).toBeUndefined();
    } finally {
      peers.relayClient = undefined;
      await peers.close();
    }
  });

  test('a pending first task edit stops when the room closes during module load', async () => {
    const local = await identity(), roomId = crypto.randomUUID();
    const peers = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
    peers.status = { memberId: crypto.randomUUID() };
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    peers.loadBoardMod = async () => {
      entered.resolve();
      await release.promise;
      return import('./board');
    };
    try {
      const edit = peers.changeTask({ title: 'First task', status: 'todo' });
      await entered.promise;
      peers.stop();
      release.resolve();
      await expect(edit).rejects.toThrow('Join the room before changing tasks.');
      expect(peers.ops).toHaveLength(0);
    } finally {
      release.resolve();
      await peers.close();
    }
  });

  test('a cold relay-only data queue reports incomplete delivery if it displaces a frame', async () => {
    const self = await identity(), roomId = crypto.randomUUID();
    const peers = new BrowserPeers({} as never, roomId, self.id, 'session', () => {}, () => {}) as any;
    const target = crypto.randomUUID();
    peers.hasWorkspace = () => true;
    peers.workspacePeer = () => true;
    peers.relayRecipients = () => [{ id: target }];
    peers.relayClient = { isConnected: () => true };
    const packet = { kind: 'vfs-record', v: 1, roomId, deviceId: self.id, seq: 1, epoch: 1, objKind: 1,
      nodeId: crypto.randomUUID(), opId: crypto.randomUUID(), cid: 'a'.repeat(64), env: 'AQ==' };
    try {
      expect(peers.vfsPeersMod).toBeUndefined();
      expect(peers.sendVfsPackets(Array(128).fill(packet), [target])).toBe(true);
      const next = { ...packet, seq: 2, opId: crypto.randomUUID() };
      expect(peers.sendVfsPackets([next], [target])).toBe(false);
      expect(peers.vfsRelayQueue).toHaveLength(128);
      expect(peers.vfsRelayQueue.at(-1).packet).toBe(next);
    } finally {
      peers.relayClient = undefined;
      await peers.close();
    }
  });

  test('leaving a room while documents first load never opens its controller', async () => {
    const vfs = await import('./vfs-browser');
    const create = spyOn(vfs, 'createBrowserVfsSession');
    const { session, handle } = await openColdRoom();
    try {
      const pending = session.vfs!.list();
      session.stop();
      await expect(pending).rejects.toMatchObject({ code: 'VFS_STORAGE_CLOSED' });
      await expect(session.vfs!.list()).rejects.toMatchObject({ code: 'VFS_STORAGE_CLOSED' });
      expect(create).not.toHaveBeenCalled();
      expect(session.vfs!.state()).toEqual({ status: 'unavailable', epoch: 0 });
    } finally {
      handle.dispose();
      await handle.done.catch(() => {});
      create.mockRestore();
    }
  });

  test('room handoff waits for the document controller that stop already started closing', async () => {
    const vfs = await import('./vfs-browser');
    const original = vfs.createBrowserVfsSession;
    const created = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let closes = 0;
    const create = spyOn(vfs, 'createBrowserVfsSession').mockImplementation(options => {
      const controller = original(options);
      created.resolve();
      return { ...controller, close: async () => {
        if (++closes > 1) return;
        await release.promise;
        await controller.close();
      } };
    });
    const { session, handle } = await openColdRoom();
    try {
      session.vfs!.changes(() => {});
      await created.promise;
      session.stop();
      handle.dispose();
      let finished = false;
      void handle.done.then(() => { finished = true; });
      await Bun.sleep(0);
      expect(finished).toBe(false);
      release.resolve();
      await handle.done;
      expect(closes).toBe(1);
    } finally {
      release.resolve();
      handle.dispose();
      await handle.done.catch(() => {});
      create.mockRestore();
    }
  });

  test('BrowserSource lazy signAudit signs valid room audit footers and rejects non-footers', async () => {
    const { local, roomId, session: readySession, handle } = await openColdRoom();
    expect(readySession.vfs!.state()).toEqual({ status: 'loading', epoch: 0 });

    const validFooter = {
      type: 'footer',
      v: 1,
      roomId,
      eventCount: 5,
      chainHash: 'a'.repeat(64),
      exportedAt: Date.now(),
      exporterDeviceId: local.id,
    };
    const sig = await readySession.signAudit!(validFooter);
    expect(typeof sig).toBe('string');
    expect(sig.length).toBeGreaterThan(20);

    await expect(readySession.signAudit!({ kind: 'message', roomId, text: 'forged' })).rejects.toThrow(
      'Only an audit export footer',
    );

    handle.dispose();
    await handle.done.catch(() => {});
  });
});
