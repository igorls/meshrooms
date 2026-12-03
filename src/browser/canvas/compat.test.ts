/**
 * CV0 Backwards-Compatibility, VFS Log Isolation, Unknown Packet Drop,
 * Data-Channel Label Routing, Capability Gating & Quota Isolation Tests (`src/browser/canvas/compat.test.ts`).
 */

import { describe, expect, test } from 'bun:test';
import {
  CANVAS_LIVE_CHANNEL_LABEL,
  FILE_CHANNEL_LABEL,
  PRIMARY_CHANNEL_LABEL,
  isUnknownOuterPacketKind,
} from '../pacer';
import { base64, deviceId as deriveDeviceId, encode } from '../protocol';
import { ReceiveQuota } from '../quota';
import { exportRawPublicKey, signEncBinding, signRoster, generateEncKeyPair } from '../relay-crypto';

async function generateKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', kp.publicKey));
  const id = await deriveDeviceId(publicKey);
  const signFn = async (v: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, encode(v)));
  return { id, publicKey, privateKey: kp.privateKey, sign: signFn };
}
import {
  MemoryVfsStore,
  VfsObjKind,
  VfsRoomEngine,
  isVfsPacketKind,
  isVfsRecordPacket,
} from '../vfs/index';
import {
  CANVAS_PROTOCOL_VERSION,
  CANVAS_SCHEMA_VERSION,
  createCanvasEngineFromVfs,
  isCanvasPacketKind,
  signCanvasLiveHello,
  verifyCanvasLiveHello,
} from './index';

const ROOM_ID = '66666666-6666-4666-8666-666666666666';
const MEMBER_H = '77777777-7777-4777-8777-777777777777';
const CANVAS_ID = '88888888-8888-4888-8888-888888888888';

function makeRuntimeKey(seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) out[i] = ((seed * 29 + i * 13 + 3) & 0xff) >>> 0;
  return out;
}

describe('Pre-canvas VFS log & frontier isolation (01 §6.2)', () => {
  test('isVfsRecordPacket rejects 0x07 CanvasRecord and 0x08 CanvasSnapshot; VfsRoomEngine vectors & frontierHash stay untouched with canvas traffic on the same store', async () => {
    const store = new MemoryVfsStore();
    const roomStore = await store.openRoom(ROOM_ID);
    const kp = await generateKeyPair();
    const encKp = await generateEncKeyPair(false);
    const encPub = await exportRawPublicKey(encKp.publicKey);
    const encSig = await signEncBinding(kp.sign, { room: ROOM_ID, deviceId: kp.id, enc: encPub, encVersion: 1 });
    const roster = await signRoster(
      {
        v: 1, room: ROOM_ID, version: 1, prev: '', host: kp.id, at: 1_700_000_000_000,
        devices: [{ id: kp.id, memberId: MEMBER_H, role: 'human', sign: kp.publicKey, enc: encPub, encVersion: 1, encSig }],
        removed: [],
      },
      kp.sign,
    );
    const sealKey = makeRuntimeKey(5);

    const vfs = await VfsRoomEngine.open({
      roomId: ROOM_ID,
      store: roomStore,
      selfMemberId: MEMBER_H,
      selfDeviceId: kp.id,
      selfRole: 'human',
      selfEncPrivateKey: encKp.privateKey,
      selfEncVersion: 1,
      sign: kp.sign,
      deviceSealKey: sealKey,
      isHost: true,
    });
    await vfs.bootstrapEpoch1(roster);

    // Create a VFS doc and capture baseline frontierHash & heads.
    const doc = await vfs.createDoc({ path: 'plan.md', content: 'Hello VFS\n', requestId: crypto.randomUUID() });
    const haveBefore = await vfs.buildHave();

    // Open CanvasRoomEngine on the EXACT SAME VfsRoomStore and write canvas ops!
    const canvas = await createCanvasEngineFromVfs({
      vfsEngine: vfs,
      store: roomStore,
      sign: kp.sign,
      deviceSealKey: sealKey,
    });
    const createdCanvas = await canvas.createCanvas({ canvasId: CANVAS_ID, title: 'Planning', requestId: crypto.randomUUID() });
    const addedNote = await canvas.addObject({
      canvasId: createdCanvas.canvasId,
      kind: 'note',
      text: 'Canvas note 1',
      requestId: crypto.randomUUID(),
    });
    expect(createdCanvas.outbound.length).toBeGreaterThan(0);
    expect(addedNote.outbound.length).toBeGreaterThan(0);

    // Every emitted canvas-record carries objKind 0x07 and MUST be rejected by VFS doc-log validator!
    for (const pkt of [...createdCanvas.outbound, ...addedNote.outbound]) {
      expect(pkt.objKind).toBe(VfsObjKind.CanvasRecord);
      expect(isVfsRecordPacket(pkt, ROOM_ID)).toBe(false);
      // Even if a buggy peer relabeled `kind: 'vfs-record'` with `objKind: 0x07`, VFS MUST reject it!
      expect(isVfsRecordPacket({ ...pkt, kind: 'vfs-record', nodeId: pkt.canvasId }, ROOM_ID)).toBe(false);
      expect(isVfsRecordPacket({ ...pkt, kind: 'vfs-record', objKind: VfsObjKind.CanvasSnapshot, nodeId: pkt.canvasId }, ROOM_ID)).toBe(false);
    }

    // Re-check VfsRoomEngine: its heads, frontierHash, and doc content are 100% identical!
    const haveAfter = await vfs.buildHave();
    expect(haveAfter.frontierHash).toBe(haveBefore.frontierHash);
    expect(haveAfter.heads).toEqual(haveBefore.heads);
    expect(vfs.readDoc(doc.nodeId).text).toBe('Hello VFS\n');

    // Re-opening a fresh VfsRoomEngine on the same store ignores all `cvop:` / `cvidx:` / `canvas:` keys!
    const vfsReopened = await VfsRoomEngine.open({
      roomId: ROOM_ID,
      store: roomStore,
      selfMemberId: MEMBER_H,
      selfDeviceId: kp.id,
      selfRole: 'human',
      selfEncPrivateKey: encKp.privateKey,
      selfEncVersion: 1,
      sign: kp.sign,
      deviceSealKey: sealKey,
      isHost: true,
    });
    const haveReopened = await vfsReopened.buildHave();
    expect(haveReopened.frontierHash).toBe(haveBefore.frontierHash);
    expect(vfsReopened.readDoc(doc.nodeId).text).toBe('Hello VFS\n');
    await vfsReopened.close();
  });
});

describe('CV0 packet gating, label constants & receive quota isolation (01 §6.2, 02 §4.1)', () => {
  test('pre-canvas peers treat ALL canvas-* kinds as unknown outer kinds (dropped before IncomingGate)', () => {
    const canvasKinds = [
      'canvas-record', 'canvas-have', 'canvas-ops',
      'canvas-block-want', 'canvas-block-chunk', 'canvas-block-have',
      'canvas-live-hello', 'canvas-view', 'canvas-follow', 'canvas-hand', 'canvas-live',
    ];
    for (const k of canvasKinds) {
      expect(isCanvasPacketKind(k)).toBe(true);
      expect(isVfsPacketKind(k)).toBe(false);
      // Pre-canvas peer (canvasActive = false): dropped early!
      expect(isUnknownOuterPacketKind(k, true, isVfsPacketKind, false, isCanvasPacketKind)).toBe(true);
      expect(isUnknownOuterPacketKind(k, true, isVfsPacketKind)).toBe(true);
      // Canvas-enabled peer (canvasActive = true): accepted!
      expect(isUnknownOuterPacketKind(k, true, isVfsPacketKind, true, isCanvasPacketKind)).toBe(false);
    }
    // Channel labels are strictly distinct so `meshrooms-canvas-live-v1` never matches primary or files.
    expect(CANVAS_LIVE_CHANNEL_LABEL).toBe('meshrooms-canvas-live-v1');
    expect(CANVAS_LIVE_CHANNEL_LABEL).not.toBe(PRIMARY_CHANNEL_LABEL);
    expect(CANVAS_LIVE_CHANNEL_LABEL).not.toBe(FILE_CHANNEL_LABEL);
  });

  test('canvas and canvas-sync receive quotas are isolated from message and vfs quotas', () => {
    const now = 1_000_000;
    const quota = new ReceiveQuota(() => now);
    // Exhaust canvas burst (60)
    for (let i = 0; i < 60; i++) expect(quota.take(MEMBER_H, 'canvas')).toBe(true);
    expect(quota.take(MEMBER_H, 'canvas')).toBe(false);
    // Message and VFS buckets remain completely untouched!
    expect(quota.take(MEMBER_H, 'message')).toBe(true);
    expect(quota.take(MEMBER_H, 'vfs')).toBe(true);
    // canvas-sync burst is 512 entries
    expect(quota.take(MEMBER_H, 'canvas-sync', 512)).toBe(true);
    expect(quota.take(MEMBER_H, 'canvas-sync', 1)).toBe(false);
  });

  test('canvas-live-hello capability advertisement gates canvas packet delivery', async () => {
    const kpA = await generateKeyPair();
    const kpB = await generateKeyPair();
    const helloA = await signCanvasLiveHello({
      v: CANVAS_PROTOCOL_VERSION,
      roomId: ROOM_ID,
      deviceId: kpA.id,
      peer: kpB.id,
      epoch: 1,
      schema: CANVAS_SCHEMA_VERSION,
      caps: ['live-v1'],
      at: 1_700_000_000_000,
    }, kpA.sign);

    const verified = await verifyCanvasLiveHello({
      packet: helloA,
      roomId: ROOM_ID,
      expectedSenderDeviceId: kpA.id,
      senderPublicKey: kpA.publicKey,
      selfDeviceId: kpB.id,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.supportsCanvas).toBe(true);
      expect(verified.supportsLive).toBe(true);
    }
  });
});
