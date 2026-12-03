/**
 * End-to-end P2P Canvas Browser Session tests (`src/browser/canvas-browser.test.ts`):
 * - Two peers syncing canvases, creator-bound IDs (note, shape, frame, connector), updates,
 *   deletes, and undo/redo via `createBrowserCanvasSession` + `CanvasRoomEngine`.
 * - Anti-entropy catch-up (`canvas-live-hello` -> `canvas-have` -> `canvas-ops`).
 * - Encrypted binary live cursor frames (`LiveSenderSession` -> `LiveReceiverState`),
 *   `canvas-hand` agent presence, and `onPeerDisconnected` -> `clear-peer`.
 */
import { describe, expect, test } from 'bun:test';
import { createBrowserCanvasSession, type CanvasLivePortMessageLike, type CanvasSnapshotLike } from './canvas-browser';
import { verifyCreatorBoundCanvasId, verifyCreatorBoundObjectId, type CanvasHandPacket } from './canvas/index';
import type { CanvasPeerHook } from './peers';
import { base64, deviceId as deriveDeviceId, encode } from './protocol';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster } from './relay-crypto';
import type { BrowserVfsController, BrowserVfsRuntime } from './vfs-browser';
import { MemoryVfsStore, VfsRoomEngine, type VfsSignerLookup } from './vfs/index';

const ROOM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER_A = '11111111-1111-4111-8111-111111111111';
const MEMBER_B = '22222222-2222-4222-8222-222222222222';
const AGENT_C = '33333333-3333-4333-8333-333333333333';

async function generateKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', kp.publicKey));
  const id = await deriveDeviceId(publicKey);
  const sign = async (v: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, encode(v)));
  return { id, publicKey, sign };
}

function makeSealKey(seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) out[i] = ((seed * 37 + i * 13 + 3) & 0xff) >>> 0;
  return out;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

interface TestPeerNode {
  readonly id: string;
  readonly memberId: string;
  readonly publicKey: string;
  readonly name: string;
  readonly operatorName?: string;
  readonly engine: VfsRoomEngine;
  readonly vfs: BrowserVfsController;
  readonly peers: {
    setCanvasPeerHook(hook: CanvasPeerHook | undefined): void;
    sendCanvasPacket(packet: { kind: string }, targetIds?: readonly string[]): boolean;
    sendCanvasLiveFrame(frame: Uint8Array, targetIds?: readonly string[]): boolean;
    canvasSignerLookup(fromRelay: boolean): VfsSignerLookup;
    markCanvasPeer(id: string, next: { capable?: boolean; live?: boolean; schema?: number; drop?: boolean }): boolean;
    canvasRoomMeta(): {
      status: {
        roomId: string;
        title: string;
        epoch: string;
        hostOnline: boolean;
        deviceId: string;
        memberId?: string;
        ownerId?: string;
        members?: { id: string; name: string; operatorId?: string }[];
        devices?: { id: string; publicKey: string; label: string; admittedAt: number; session: string; memberId: string }[];
      } | undefined;
      open: { id: string; session: string; localFp?: string; remoteFp?: string }[];
    };
    peerSupportsCanvas(deviceId: string): boolean;
  };
  getHook(): CanvasPeerHook | undefined;
  deliverHelloFrom(remote: TestPeerNode, packet: unknown): Promise<void>;
  deliverPacketFrom(remote: TestPeerNode, packet: unknown): Promise<void>;
  deliverLiveFrameFrom(remote: TestPeerNode, frame: Uint8Array): void;
}

async function createPeerMesh(options?: { readonly connected?: boolean }) {
  let connected = options?.connected ?? true;
  let clock = 1_700_000_000_000;
  const now = () => (clock += 50);

  const kpA = await generateKeyPair();
  const kpB = await generateKeyPair();
  const kpC = await generateKeyPair();
  const encA = await generateEncKeyPair(false);
  const encB = await generateEncKeyPair(false);
  const encC = await generateEncKeyPair(false);
  const encPubA = await exportRawPublicKey(encA.publicKey);
  const encPubB = await exportRawPublicKey(encB.publicKey);
  const encPubC = await exportRawPublicKey(encC.publicKey);
  const encSigA = await signEncBinding(kpA.sign, { room: ROOM_ID, deviceId: kpA.id, enc: encPubA, encVersion: 1 });
  const encSigB = await signEncBinding(kpB.sign, { room: ROOM_ID, deviceId: kpB.id, enc: encPubB, encVersion: 1 });
  const encSigC = await signEncBinding(kpC.sign, { room: ROOM_ID, deviceId: kpC.id, enc: encPubC, encVersion: 1 });

  const rosterDevices = [
    { id: kpA.id, memberId: MEMBER_A, role: 'human' as const, sign: kpA.publicKey, enc: encPubA, encVersion: 1, encSig: encSigA },
    { id: kpB.id, memberId: MEMBER_B, role: 'human' as const, sign: kpB.publicKey, enc: encPubB, encVersion: 1, encSig: encSigB },
    { id: kpC.id, memberId: AGENT_C, role: 'agent' as const, sign: kpC.publicKey, enc: encPubC, encVersion: 1, encSig: encSigC },
  ];
  const roster = await signRoster(
    {
      v: 1,
      room: ROOM_ID,
      version: 1,
      prev: '',
      host: kpA.id,
      at: now(),
      devices: rosterDevices,
      removed: [],
    },
    kpA.sign,
  );

  const memberInfoMap = new Map<string, { name: string; operatorName?: string }>([
    [MEMBER_A, { name: 'Alice' }],
    [MEMBER_B, { name: 'Bob' }],
    [AGENT_C, { name: 'HelperBot', operatorName: 'Alice' }],
  ]);

  const signersByDevice = new Map<string, { publicKey: string; memberId: string; role: 'human' | 'agent' }>([
    [kpA.id, { publicKey: kpA.publicKey, memberId: MEMBER_A, role: 'human' }],
    [kpB.id, { publicKey: kpB.publicKey, memberId: MEMBER_B, role: 'human' }],
    [kpC.id, { publicKey: kpC.publicKey, memberId: AGENT_C, role: 'agent' }],
  ]);

  const signerLookup: VfsSignerLookup = (deviceId: string) => {
    const entry = signersByDevice.get(deviceId);
    if (!entry) return undefined;
    return {
      deviceId,
      signPublicKey: entry.publicKey,
      memberId: entry.memberId,
      role: entry.role,
      revoked: false,
    };
  };

  const storeA = await new MemoryVfsStore().openRoom(ROOM_ID);
  const storeB = await new MemoryVfsStore().openRoom(ROOM_ID);
  const sealA = makeSealKey(1);
  const sealB = makeSealKey(2);

  const engineA = await VfsRoomEngine.open({
    roomId: ROOM_ID,
    store: storeA,
    selfMemberId: MEMBER_A,
    selfDeviceId: kpA.id,
    selfRole: 'human',
    selfEncPrivateKey: encA.privateKey,
    selfEncVersion: 1,
    sign: kpA.sign,
    deviceSealKey: sealA,
    isHost: true,
    now,
  });
  const engineB = await VfsRoomEngine.open({
    roomId: ROOM_ID,
    store: storeB,
    selfMemberId: MEMBER_B,
    selfDeviceId: kpB.id,
    selfRole: 'human',
    selfEncPrivateKey: encB.privateKey,
    selfEncVersion: 1,
    sign: kpB.sign,
    deviceSealKey: sealB,
    isHost: false,
    now,
  });

  // Bootstrap Epoch 1 on host A and deliver key epoch + wrap to peer B.
  const boot = await engineA.bootstrapEpoch1(roster);
  for (const pkt of boot.packets) {
    if (pkt.kind === 'vfs-key-epoch') await engineB.acceptKeyEpoch(pkt, { roster });
    else await engineB.acceptKeyWrap(pkt, { roster });
  }
  expect(engineA.activeEpoch).toBe(1);
  expect(engineB.activeEpoch).toBe(1);

  const nodes: TestPeerNode[] = [];

  const makeNode = (
    id: string,
    memberId: string,
    publicKey: string,
    name: string,
    eng: VfsRoomEngine,
    roomStore: typeof storeA,
    deviceSealKey: Uint8Array<ArrayBuffer>,
    signFn: typeof kpA.sign,
  ): TestPeerNode => {
    let hook: CanvasPeerHook | undefined;
    const capable = new Set<string>();
    const runtime: BrowserVfsRuntime = { engine: eng, roomStore, deviceSealKey, sign: signFn };
    const vfs = {
      activate: async () => undefined,
      getRuntime: () => runtime,
    } as unknown as BrowserVfsController;

    const node: TestPeerNode = {
      id,
      memberId,
      publicKey,
      name,
      engine: eng,
      vfs,
      getHook: () => hook,
      deliverHelloFrom: async (remote, packet) => {
        if (!hook) return;
        await hook.onHello(remote.id, packet, {
          fromRelay: false,
          publicKey: remote.publicKey,
        });
      },
      deliverPacketFrom: async (remote, packet) => {
        if (!hook) return;
        await hook.onPacket(remote.id, remote.memberId, packet, false);
      },
      deliverLiveFrameFrom: (remote, frame) => {
        if (!hook) return;
        const copy = new ArrayBuffer(frame.byteLength);
        new Uint8Array(copy).set(frame);
        hook.onLiveFrame?.(remote.id, remote.memberId, copy);
      },
      peers: {
        setCanvasPeerHook(next) {
          hook = next;
          if (!next) {
            capable.clear();
          } else if (connected) {
            for (const other of nodes) {
              if (other.id !== id) next.onPeerConnected?.(other.id);
            }
          }
        },
        sendCanvasPacket(packet, targetIds) {
          if (!connected) return false;
          const targets = targetIds ? new Set(targetIds) : undefined;
          let sent = false;
          for (const other of nodes) {
            if (other.id === id) continue;
            if (targets && !targets.has(other.id)) continue;
            sent = true;
            if (packet.kind === 'canvas-live-hello') {
              void other.deliverHelloFrom(node, packet);
            } else {
              void other.deliverPacketFrom(node, packet);
            }
          }
          return sent;
        },
        sendCanvasLiveFrame(frame, targetIds) {
          if (!connected) return false;
          const targets = targetIds ? new Set(targetIds) : undefined;
          let sent = false;
          for (const other of nodes) {
            if (other.id === id) continue;
            if (targets && !targets.has(other.id)) continue;
            sent = true;
            other.deliverLiveFrameFrom(node, frame);
          }
          return sent;
        },
        canvasSignerLookup: () => signerLookup,
        markCanvasPeer(peerId, next) {
          if (next.drop) capable.delete(peerId);
          else if (next.capable) capable.add(peerId);
          return true;
        },
        canvasRoomMeta: () => ({
          status: {
            roomId: ROOM_ID,
            title: 'Room',
            epoch: 'e1',
            hostOnline: true,
            deviceId: id,
            memberId,
            ownerId: MEMBER_A,
            members: [
              { id: MEMBER_A, name: 'Alice' },
              { id: MEMBER_B, name: 'Bob' },
              { id: AGENT_C, name: 'HelperBot', operatorId: MEMBER_A },
            ],
            devices: [
              { id: kpA.id, publicKey: kpA.publicKey, label: 'A', admittedAt: 1, session: `sess-${kpA.id}`, memberId: MEMBER_A },
              { id: kpB.id, publicKey: kpB.publicKey, label: 'B', admittedAt: 1, session: `sess-${kpB.id}`, memberId: MEMBER_B },
            ],
          },
          open: connected ? nodes.filter(o => o.id !== id).map(o => ({ id: o.id, session: `sess-${o.id}` })) : [],
        }),
        peerSupportsCanvas: peerId => capable.has(peerId),
      },
    };
    nodes.push(node);
    return node;
  };

  const nodeA = makeNode(kpA.id, MEMBER_A, kpA.publicKey, 'Alice', engineA, storeA, sealA, kpA.sign);
  const nodeB = makeNode(kpB.id, MEMBER_B, kpB.publicKey, 'Bob', engineB, storeB, sealB, kpB.sign);

  const handshake = async () => {
    nodeA.getHook()?.onPeerConnected?.(nodeB.id);
    nodeB.getHook()?.onPeerConnected?.(nodeA.id);
    await flushMicrotasks(8);
  };

  return {
    nodeA,
    nodeB,
    agentC: { id: kpC.id, memberId: AGENT_C, publicKey: kpC.publicKey },
    now,
    handshake,
    async rotateHostAfterRemovingB(hostEngine: VfsRoomEngine) {
      const prevHash = await hashRosterBody(roster.body);
      const nextRoster = await signRoster(
        {
          v: 1,
          room: ROOM_ID,
          version: 2,
          prev: prevHash,
          host: kpA.id,
          at: now(),
          devices: rosterDevices.filter(d => d.id !== kpB.id),
          removed: [{ id: kpB.id, at: now(), revoked: true }],
        },
        kpA.sign,
      );
      return hostEngine.rotateEpoch(nextRoster);
    },
    async openFreshHostVfsEngine() {
      return VfsRoomEngine.open({
        roomId: ROOM_ID,
        store: storeA,
        selfMemberId: MEMBER_A,
        selfDeviceId: kpA.id,
        selfRole: 'human',
        selfEncPrivateKey: encA.privateKey,
        selfEncVersion: 1,
        sign: kpA.sign,
        deviceSealKey: sealA,
        isHost: true,
        now,
      });
    },
    signHost: kpA.sign,
    sealHost: sealA,
    storeHost: storeA,
    setConnected(v: boolean) {
      connected = v;
    },
  };
}

describe('createBrowserCanvasSession P2P Canvas wiring', () => {
  test('syncs canvas creation, creator-bound notes/shapes/frames/connectors, updates, deletes, and undo/redo between two peers', async () => {
    const mesh = await createPeerMesh({ connected: true });
    const sessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: mesh.nodeA.vfs, now: mesh.now });
    const sessionB = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeB.peers, vfs: mesh.nodeB.vfs, now: mesh.now });

    // Initialize both engines and run hello handshake.
    expect(await sessionA.listCanvases()).toEqual([]);
    expect(await sessionB.listCanvases()).toEqual([]);
    await mesh.handshake();

    // Peer A creates a canvas; ID must be creator-bound UUIDv5.
    const created = await sessionA.createCanvas('Architecture');
    expect(verifyCreatorBoundCanvasId(created.id, MEMBER_B, 'wrong-salt')).toBe(false);
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const observedB: CanvasSnapshotLike[] = [];
    const unsubB = sessionB.subscribe(created.id, snap => observedB.push(snap));

    // Peer A adds frame + note + shape + connector in a batch.
    const afterCreate = await sessionA.applyBatch(created.id, [
      {
        op: 'create',
        object: {
          id: 'tmp-frame',
          kind: 'frame',
          x: 0,
          y: 0,
          w: 600,
          h: 400,
          z: 0,
          color: 'slate',
          textSize: 'm',
          text: '',
          title: 'Core',
          updatedAt: mesh.now(),
        },
      },
      {
        op: 'create',
        object: {
          id: 'tmp-note',
          kind: 'note',
          x: 40,
          y: 80,
          w: 220,
          h: 140,
          z: 1,
          color: 'amber',
          textSize: 'm',
          text: 'Hello P2P',
          updatedAt: mesh.now(),
        },
      },
      {
        op: 'create',
        object: {
          id: 'tmp-shape',
          kind: 'shape',
          shape: 'diamond',
          x: 340,
          y: 90,
          w: 160,
          h: 120,
          z: 2,
          color: 'blue',
          textSize: 'm',
          text: 'Gateway',
          updatedAt: mesh.now(),
        },
      },
      {
        op: 'create',
        object: {
          id: 'tmp-con',
          kind: 'connector',
          fromId: 'tmp-note',
          toId: 'tmp-shape',
          route: 'elbow',
          startHead: 'none',
          endHead: 'arrow',
          label: 'flows to',
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          z: 3,
          color: 'slate',
          textSize: 's',
          text: 'flows to',
          updatedAt: mesh.now(),
        },
      },
    ]);

    expect(afterCreate.objects).toHaveLength(4);
    const note = afterCreate.objects.find(o => o.kind === 'note')!;
    const shape = afterCreate.objects.find(o => o.kind === 'shape')!;
    const connector = afterCreate.objects.find(o => o.kind === 'connector')!;
    // All object IDs are creator-bound UUIDv5 (not temporary client IDs).
    for (const obj of afterCreate.objects) {
      expect(obj.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    // Connector endpoints were automatically remapped from tmp IDs to creator-bound IDs!
    expect(connector.fromId).toBe(note.id);
    expect(connector.toId).toBe(shape.id);
    // Spot-check verifyCreatorBoundObjectId helper doesn't accept a wrong creator.
    expect(verifyCreatorBoundObjectId(note.id, MEMBER_B, 'wrong')).toBe(false);

    await flushMicrotasks();

    // Peer B must see the canvas with its real hydrated title and all 4 objects converged identically.
    const canvasesB = await sessionB.listCanvases();
    expect(canvasesB.map(c => ({ id: c.id, title: c.title }))).toEqual([{ id: created.id, title: 'Architecture' }]);
    const snapB = await sessionB.loadCanvas(created.id);
    expect(snapB.objects).toHaveLength(4);
    expect(snapB.objects.find(o => o.id === note.id)?.text).toBe('Hello P2P');
    expect(snapB.objects.find(o => o.id === connector.id)?.fromId).toBe(note.id);
    expect(observedB.length).toBeGreaterThan(0);

    // Peer A updates note text, position, colour, and size; Peer B converges (B2).
    await sessionA.applyBatch(created.id, [
      { op: 'update', id: note.id, patch: { x: 100, y: 120, color: 'green', w: 260, h: 160, text: 'Alpha edited' } },
    ]);
    await flushMicrotasks();
    const afterUpdateB = await sessionB.loadCanvas(created.id);
    expect(afterUpdateB.objects.find(o => o.id === note.id)).toMatchObject({
      x: 100,
      y: 120,
      color: 'green',
      w: 260,
      h: 160,
      text: 'Alpha edited',
    });

    // Peer A undoes the update; Peer B reverts to original text, position, colour, and size.
    expect(sessionA.canUndo(created.id)).toBe(true);
    await sessionA.undo(created.id);
    await flushMicrotasks();
    const afterUndoB = await sessionB.loadCanvas(created.id);
    expect(afterUndoB.objects.find(o => o.id === note.id)).toMatchObject({
      x: 40,
      y: 80,
      color: 'amber',
      w: 220,
      h: 140,
      text: 'Hello P2P',
    });

    // Peer A redoes the update; Peer B sees updated values again.
    expect(sessionA.canRedo(created.id)).toBe(true);
    await sessionA.redo(created.id);
    await flushMicrotasks();
    const afterRedoB = await sessionB.loadCanvas(created.id);
    expect(afterRedoB.objects.find(o => o.id === note.id)).toMatchObject({
      x: 100,
      y: 120,
      color: 'green',
      w: 260,
      h: 160,
      text: 'Alpha edited',
    });

    // Peer A deletes shape (cascading its attached connector); Peer B converges to 2 objects.
    await sessionA.applyBatch(created.id, [{ op: 'delete', id: shape.id }]);
    await flushMicrotasks();
    const afterDeleteB = await sessionB.loadCanvas(created.id);
    expect(afterDeleteB.objects).toHaveLength(2);
    expect(afterDeleteB.objects.some(o => o.id === shape.id || o.id === connector.id)).toBe(false);

    unsubB();
    await sessionA.close();
    await sessionB.close();
  });

  test('catches up offline edits on reconnect via canvas-live-hello -> canvas-have -> canvas-ops', async () => {
    const mesh = await createPeerMesh({ connected: false });
    const sessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: mesh.nodeA.vfs, now: mesh.now });
    const sessionB = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeB.peers, vfs: mesh.nodeB.vfs, now: mesh.now });

    await sessionA.listCanvases();
    await sessionB.listCanvases();

    // Peer A edits while disconnected.
    const cv = await sessionA.createCanvas('Offline Board');
    await sessionA.applyBatch(cv.id, [
      {
        op: 'create',
        object: {
          id: 'tmp-1',
          kind: 'note',
          x: 10,
          y: 20,
          w: 220,
          h: 140,
          z: 0,
          color: 'green',
          textSize: 'm',
          text: 'Created offline',
          updatedAt: mesh.now(),
        },
      },
    ]);
    expect(await sessionB.listCanvases()).toEqual([]);

    // Reconnect and exchange canvas-live-hello -> anti-entropy syncs everything.
    mesh.setConnected(true);
    await mesh.handshake();

    const canvasesB = await sessionB.listCanvases();
    expect(canvasesB.map(c => c.id)).toEqual([cv.id]);
    const snapB = await sessionB.loadCanvas(cv.id);
    expect(snapB.objects).toHaveLength(1);
    expect(snapB.objects[0]?.text).toBe('Created offline');

    await sessionA.close();
    await sessionB.close();
  });

  test('forwards encrypted live cursor frames, agent hands, and disconnect clear-peer without touching scene state', async () => {
    const mesh = await createPeerMesh({ connected: true });
    const sessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: mesh.nodeA.vfs, now: mesh.now });
    const sessionB = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeB.peers, vfs: mesh.nodeB.vfs, now: mesh.now });

    const cv = await sessionA.createCanvas('Live Board');
    await sessionB.listCanvases();
    await mesh.handshake();

    const liveMessages: CanvasLivePortMessageLike[] = [];
    const unsubLive = sessionB.subscribeLive(cv.id, msg => liveMessages.push(msg));

    // Peer A broadcasts an encrypted live cursor frame over the unreliable live channel.
    sessionA.sendLiveCursor?.(cv.id, { x: 64, y: 96 });
    await flushMicrotasks(15);
    sessionA.sendLiveCursor?.(cv.id, { x: 128, y: 256 });
    await flushMicrotasks(15);

    const cursorMsg = liveMessages.find(m => m.kind === 'cursors');
    expect(cursorMsg).toBeDefined();
    if (cursorMsg?.kind === 'cursors') {
      expect(cursorMsg.cursors[0]).toMatchObject({
        sessionId: mesh.nodeA.id,
        memberId: MEMBER_A,
        name: 'Alice',
        x: 128,
        y: 256,
      });
    }

    // Agent C emits a canvas-hand presence packet -> Peer B receives labelled agent hand.
    const handPacket: CanvasHandPacket = {
      kind: 'canvas-hand',
      roomId: ROOM_ID,
      at: mesh.now(),
      canvasId: cv.id,
      gesture: 'g-1',
      intent: 'editing',
      target: { x: 40, y: 60, w: 220, h: 140 },
    };
    await mesh.nodeB.getHook()?.onPacket(mesh.agentC.id, AGENT_C, handPacket, false);
    const handMsg = liveMessages.find(m => m.kind === 'hands');
    expect(handMsg).toBeDefined();
    if (handMsg?.kind === 'hands') {
      expect(handMsg.hands[0]).toMatchObject({
        agentId: mesh.agentC.id,
        name: 'HelperBot',
        operatorName: 'Alice',
        intent: 'editing',
        x: 40,
        y: 60,
        gesture: 'g-1',
      });
    }

    // Peer A disconnects -> Peer B emits clear-peer immediately.
    mesh.nodeB.getHook()?.onPeerDisconnected?.(mesh.nodeA.id);
    expect(liveMessages.some(m => m.kind === 'clear-peer' && m.sessionId === mesh.nodeA.id)).toBe(true);

    unsubLive();
    await sessionA.close();
    await sessionB.close();
  });

  test('activateFromPeer wakes host engine cleanly without auto-creating Canvas 1', async () => {
    const mesh = await createPeerMesh({ connected: false });
    const sessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: mesh.nodeA.vfs, now: mesh.now });

    await sessionA.activateFromPeer();
    expect(sessionA.getState()).toBe('ready');
    expect(await sessionA.listCanvases()).toEqual([]);

    await sessionA.close();
  });

  test('guest reports host-needs-update when connected host ignores hello, and recovers if hello later arrives', async () => {
    const mesh = await createPeerMesh({ connected: true });
    // Session B connects while Host A has no Canvas hook attached (simulating a pre-Canvas host).
    const sessionB = createBrowserCanvasSession({
      roomId: ROOM_ID,
      peers: mesh.nodeB.peers,
      vfs: mesh.nodeB.vfs,
      now: mesh.now,
      hostProbeTimeoutMs: 60,
    });
    const statuses: string[] = [];
    const unsubState = sessionB.subscribeState(s => statuses.push(s));

    const listWhileOldHost = await sessionB.listCanvases();
    expect(listWhileOldHost).toEqual([]);
    expect(sessionB.getState()).toBe('host-needs-update');
    expect(statuses).toContain('host-needs-update');

    // Now Host A upgrades / wakes Canvas and completes handshake -> Guest B recovers cleanly to ready.
    const sessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: mesh.nodeA.vfs, now: mesh.now });
    await sessionA.activateFromPeer();
    await mesh.handshake();
    await flushMicrotasks(10);

    expect(sessionB.getState()).toBe('ready');

    unsubState();
    await sessionA.close();
    await sessionB.close();
  });

  test('R5-S2: host wakeup via activateFromPeer after reload populates canvasRevocationCutoffs before rotateEpoch', async () => {
    const mesh = await createPeerMesh({ connected: true });
    const sessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: mesh.nodeA.vfs, now: mesh.now });
    const sessionB = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeB.peers, vfs: mesh.nodeB.vfs, now: mesh.now });

    const cv = await sessionA.createCanvas('Revocation Canvas');
    await sessionB.listCanvases();
    await mesh.handshake();
    await sessionB.applyBatch(cv.id, [
      {
        op: 'create',
        object: {
          id: 'b-note-1',
          kind: 'note',
          x: 20,
          y: 20,
          w: 200,
          h: 120,
          z: 0,
          color: 'blue',
          textSize: 'm',
          text: 'From B before removal',
          updatedAt: mesh.now(),
        },
      },
    ]);
    await flushMicrotasks(10);
    await sessionA.close();
    await sessionB.close();

    // Simulate host reload with panel NOT opened: open a fresh VfsRoomEngine and wake Canvas via activateFromPeer().
    const freshEngineA = await mesh.openFreshHostVfsEngine();
    const freshVfsA = {
      activate: async () => undefined,
      getRuntime: () => ({
        engine: freshEngineA,
        roomStore: mesh.storeHost,
        deviceSealKey: mesh.sealHost,
        sign: mesh.signHost,
      }),
    } as unknown as BrowserVfsController;
    const freshSessionA = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeA.peers, vfs: freshVfsA, now: mesh.now });
    await freshSessionA.activateFromPeer({ skipInitialSync: true });

    const rot = await mesh.rotateHostAfterRemovingB(freshEngineA);
    const epochPkt = rot.packets.find(p => p.kind === 'vfs-key-epoch');
    expect(epochPkt).toBeDefined();
    expect(epochPkt?.kind === 'vfs-key-epoch' ? epochPkt.header.body.canvasRevocationCutoffs?.[mesh.nodeB.id] : undefined).toBeDefined();
    expect(epochPkt?.kind === 'vfs-key-epoch' ? epochPkt.header.body.canvasRevocationCutoffs?.[mesh.nodeB.id]?.seq : 0).toBeGreaterThanOrEqual(1);

    await freshSessionA.close();
  });

  test('revocation skipInitialSync returns immediately without waiting for 900 ms initial sync timeout', async () => {
    const mesh = await createPeerMesh({ connected: true });
    // Empty canvas store + open connected peer normally arms the 900 ms initial sync timer in startInitialSyncWindow().
    // Passing { skipInitialSync: true } (used by onCanvasRevocationHint) must resolve as soon as the engine is opened.
    const hostSession = createBrowserCanvasSession({
      roomId: ROOM_ID,
      peers: mesh.nodeA.peers,
      vfs: mesh.nodeA.vfs,
      now: mesh.now,
    });
    const started = Date.now();
    await hostSession.activateFromPeer({ skipInitialSync: true });
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(400);

    const rot = await mesh.rotateHostAfterRemovingB(mesh.nodeA.vfs.getRuntime()!.engine);
    expect(rot.packets.some(p => p.kind === 'vfs-key-epoch')).toBe(true);
    await hostSession.close();
  });

  test('S-1 & S-2: transitions hung VFS open to unavailable after timeout and tracks unsupported connected peers', async () => {
    const mesh = await createPeerMesh({ connected: true });
    // S-1: VFS activate that never settles transitions cleanly to unavailable instead of spinning at loading.
    const hungVfs = {
      activate: () => new Promise<void>(() => undefined),
      getRuntime: () => undefined,
      state: () => ({ status: 'loading' as const }),
    } as unknown as BrowserVfsController;
    const hungSession = createBrowserCanvasSession({
      roomId: ROOM_ID,
      peers: mesh.nodeA.peers,
      vfs: hungVfs,
      now: mesh.now,
      storageTimeoutMs: 50,
    });
    const list = await hungSession.listCanvases();
    expect(list).toEqual([]);
    expect(hungSession.getState()).toBe('unavailable');
    await hungSession.close();

    // S-2: Host sees unsupportedPeerCount increment to 1 after grace window if guest never sends hello, then drop to 0 on hello.
    const sessionA = createBrowserCanvasSession({
      roomId: ROOM_ID,
      peers: mesh.nodeA.peers,
      vfs: mesh.nodeA.vfs,
      now: mesh.now,
      hostProbeTimeoutMs: 50,
    });
    const counts: number[] = [];
    const unsubUnsupported = sessionA.subscribeUnsupportedCount?.(c => counts.push(c));
    await sessionA.listCanvases();
    await new Promise(resolve => setTimeout(resolve, 90));
    expect(sessionA.getUnsupportedCount?.()).toBe(1);
    expect(counts).toContain(1);

    const sessionB = createBrowserCanvasSession({ roomId: ROOM_ID, peers: mesh.nodeB.peers, vfs: mesh.nodeB.vfs, now: mesh.now });
    await sessionB.listCanvases();
    await mesh.handshake();
    await flushMicrotasks(10);
    expect(sessionA.getUnsupportedCount?.()).toBe(0);

    unsubUnsupported?.();
    await sessionA.close();
    await sessionB.close();
  });
});
