/**
 * Headless Bridge Canvas Agent Workflow, MESHROOMS_CANVAS=1 Gate,
 * P2P Canvas Sync, Shared Snapshot Verification & Floor Gate Tests (`src/browser/canvas/bridge.test.ts`).
 */

import { describe, expect, test } from 'bun:test';
import { base64, deviceId as deriveDeviceId, encode } from '../protocol';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster } from '../relay-crypto';
import { signDeviceCapability } from '../roster-crypto';
import { MemoryVfsStore, VfsRoomEngine, type VfsRevocationCutoffRecord, type VfsSignerLookup } from '../vfs/index';

async function generateKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', kp.publicKey));
  const id = await deriveDeviceId(publicKey);
  const signFn = async (v: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, encode(v)));
  return { id, publicKey, privateKey: kp.privateKey, sign: signFn };
}
import {
  CANVAS_ROOT_PARENT_ID,
  computeCanvasStateHash,
  createCanvasEngineFromVfs,
  rectsOverlap,
  objectDimensions,
  type CanvasHandPacket,
  type CanvasRecordPacket,
} from './index';
import { openBridgeVfsRuntime } from '../../../server/vfs-runtime';
import { parseCanvasEnv, resolveCanvasEnabled, runBridge, BrowserAgent } from '../../../server/browser-agent';

const ROOM_ID = '99999999-9999-4999-8999-999999999999';
const HUMAN_MEMBER = '10101010-1010-4010-8010-101010101010';
const AGENT_MEMBER = '20202020-2020-4020-8020-202020202020';

function makeRuntimeSealKey(seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) out[i] = ((seed * 41 + i * 7 + 5) & 0xff) >>> 0;
  return out;
}

describe('Bridge Canvas default-on, MESHROOMS_CANVAS=0 off-switch & VFS-disabled refusal (README §5.5)', () => {
  test('enables Canvas by default, fails closed on unrecognised MESHROOMS_CANVAS, honours vfs-config.json, writes runner proof canvas boolean, and refuses explicit Canvas when VFS is disabled', async () => {
    const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { RUNNER_ALIVE, readRunnerCanvasEnabled, writeCanvasConfig, writeVfsConfig } = await import('../../../server/browser-agent');

    expect(parseCanvasEnv({ MESHROOMS_CANVAS: '1' })).toBe(true);
    expect(parseCanvasEnv({ MESHROOMS_CANVAS: '0' })).toBe(false);
    expect(parseCanvasEnv({ MESHROOMS_CANVAS: 'false' })).toBe(false);
    expect(parseCanvasEnv({ MESHROOMS_CANVAS: 'off' })).toBe(false);
    expect(parseCanvasEnv({})).toBeUndefined();
    expect(parseCanvasEnv({ MESHROOMS_CANVAS: '   ' })).toBeUndefined();
    // S3: unrecognised non-empty values fail closed and log once.
    const warnLogs: string[] = [];
    for (const bad of ['2', 'enabled', 'disabled', 'disable', 'n', 'none', '-1']) {
      expect(parseCanvasEnv({ MESHROOMS_CANVAS: bad }, m => warnLogs.push(m))).toBe(false);
      expect(resolveCanvasEnabled({ env: { MESHROOMS_CANVAS: bad }, log: () => {} })).toBe(false);
    }
    expect(warnLogs.length).toBeGreaterThan(0);

    // ON by default when unset; MESHROOMS_CANVAS=0|false|off acts as operator off-switch.
    expect(resolveCanvasEnabled({ env: {} })).toBe(true);
    expect(resolveCanvasEnabled({ env: { MESHROOMS_CANVAS: '1' } })).toBe(true);
    expect(resolveCanvasEnabled({ env: { MESHROOMS_CANVAS: '0' } })).toBe(false);
    expect(resolveCanvasEnabled({ env: { MESHROOMS_CANVAS: 'false' } })).toBe(false);
    expect(resolveCanvasEnabled({ env: { MESHROOMS_CANVAS: 'off' } })).toBe(false);

    // S2 + S1: Durable `canvasEnabled` in `vfs-config.json` (room & home) + strict `readRunnerCanvasEnabled`.
    const tmpHome = mkdtempSync(join(tmpdir(), 'mr-cv-cfg-'));
    try {
      const roomDir = join(tmpHome, 'browser-agents', ROOM_ID);
      mkdirSync(roomDir, { recursive: true });
      writeCanvasConfig(tmpHome, false);
      expect(resolveCanvasEnabled({ env: {}, roomDir, agentHome: tmpHome })).toBe(false);
      writeVfsConfig(tmpHome, true); // Preserves existing `canvasEnabled: false`!
      expect(resolveCanvasEnabled({ env: {}, roomDir, agentHome: tmpHome })).toBe(false);
      writeCanvasConfig(roomDir, true); // Room overrides agent home.
      expect(resolveCanvasEnabled({ env: {}, roomDir, agentHome: tmpHome })).toBe(true);

      // S1: Fresh `runner-alive.json` without `canvas: true` (or with `canvas: false`) resolves false.
      writeFileSync(join(roomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: true, vfs: true }));
      expect(readRunnerCanvasEnabled(roomDir)).toBe(false);
      writeFileSync(join(roomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: true, vfs: true, canvas: false }));
      expect(readRunnerCanvasEnabled(roomDir)).toBe(false);
      writeFileSync(join(roomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: true, vfs: true, canvas: true }));
      expect(readRunnerCanvasEnabled(roomDir)).toBe(true);

      // Refuses cleanly with log line when canvasEnabled=true and vfsEnabled=false (`README.md` §5.5).
      const logs: string[] = [];
      const realishAgent = new BrowserAgent(tmpHome, 'http://127.0.0.1:1', ROOM_ID);

      await expect(
        runBridge(realishAgent, msg => logs.push(msg), {
          vfsEnabled: false,
          canvasEnabled: true,
        }),
      ).rejects.toMatchObject({ code: 'CANVAS_REQUIRES_VFS' });
      expect(logs.some(line => line.includes('MESHROOMS_CANVAS=1 requires Room VFS'))).toBe(true);

      // N7: When VFS is disabled and MESHROOMS_CANVAS is unset, `runBridge` starts cleanly, skips VFS refusal,
      // and writes `canvas: false` to `runner-alive.json` instead of failing earlier with ERR_INVALID_ARG_TYPE.
      const savedCanvasEnv = process.env.MESHROOMS_CANVAS;
      delete process.env.MESHROOMS_CANVAS;
      const ac = new AbortController();
      ac.abort();
      try {
        await runBridge(realishAgent, () => {}, {
          vfsEnabled: false,
          signal: ac.signal,
        });
        const proof = JSON.parse(readFileSync(join(roomDir, RUNNER_ALIVE), 'utf8')) as { vfsEnabled?: unknown; canvas?: unknown };
        expect(proof.vfsEnabled).toBe(false);
        expect(proof.canvas).toBe(false);
      } finally {
        if (savedCanvasEnv !== undefined) process.env.MESHROOMS_CANVAS = savedCanvasEnv;
      }

      // N5: openBridgeVfsRuntime honours `MESHROOMS_CANVAS=0` and durable `vfs-config.json` when `canvasEnabled` is omitted.
      const kpRt = await generateKeyPair();
      const encRt = await generateEncKeyPair(false);
      const savedRtCanvas = process.env.MESHROOMS_CANVAS;
      process.env.MESHROOMS_CANVAS = '0';
      try {
        const rtEnvOff = await openBridgeVfsRuntime({
          roomId: ROOM_ID,
          selfMemberId: HUMAN_MEMBER,
          selfDeviceId: kpRt.id,
          selfRole: 'human',
          selfEncPrivateKey: encRt.privateKey,
          selfEncVersion: 1,
          sign: kpRt.sign,
          deviceSealKey: makeRuntimeSealKey(111),
          isHost: true,
          useMemoryOnly: true,
        });
        expect(rtEnvOff.canvasEngine).toBeUndefined();
        await rtEnvOff.close();
      } finally {
        if (savedRtCanvas === undefined) delete process.env.MESHROOMS_CANVAS;
        else process.env.MESHROOMS_CANVAS = savedRtCanvas;
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('Headless bridge canvas agent workflow (MESHROOMS_CANVAS=1)', () => {
  test('agent creates, reads (untrusted), adds with non-overlapping auto-placement, updates with baseRev conflict check, connects, groups, lays out, annotates, and deletes while emitting canvas-hand first', async () => {
    const signKp = await generateKeyPair();
    const encKp = await generateEncKeyPair(false);
    const encPub = await exportRawPublicKey(encKp.publicKey);
    const encSig = await signEncBinding(signKp.sign, { room: ROOM_ID, deviceId: signKp.id, enc: encPub, encVersion: 1 });
    const cap = await signDeviceCapability(signKp.sign, { room: ROOM_ID, deviceId: signKp.id, enc: encPub, encVersion: 1, at: 1 });
    const roster = await signRoster(
      {
        v: 1, room: ROOM_ID, version: 1, prev: '', host: signKp.id, at: 1_700_000_000_000,
        devices: [{ id: signKp.id, memberId: AGENT_MEMBER, role: 'agent', sign: signKp.publicKey, enc: encPub, encVersion: 1, encSig, cap }],
        removed: [],
      },
      signKp.sign,
    );

    let clock = 1_700_000_100_000;
    const rt = await openBridgeVfsRuntime({
      roomId: ROOM_ID,
      selfMemberId: AGENT_MEMBER,
      selfDeviceId: signKp.id,
      selfRole: 'agent',
      selfEncPrivateKey: encKp.privateKey,
      sign: signKp.sign,
      deviceSealKey: makeRuntimeSealKey(9),
      isHost: true,
      useMemoryOnly: true,
      canvasEnabled: true,
      now: () => clock,
    });
    await rt.engine.bootstrapEpoch1(roster);

    const timeline: Array<{ kind: 'hand' | 'record'; gesture?: string; opCount?: number }> = [];
    const broadcastedRecords: CanvasRecordPacket[] = [];
    const emittedHands: CanvasHandPacket[] = [];

    const makeCtx = (canWrite = true) => ({
      canWrite,
      broadcast: () => {},
      broadcastCanvas: (packets: readonly CanvasRecordPacket[]) => {
        broadcastedRecords.push(...packets);
        timeline.push({ kind: 'record', opCount: packets.length });
      },
      sendCanvasHand: (hand: CanvasHandPacket) => {
        emittedHands.push(hand);
        timeline.push({ kind: 'hand', gesture: hand.gesture });
      },
    });

    // 1. Create canvas
    const createReqId = crypto.randomUUID();
    const created = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: createReqId, op: 'canvas-create', title: 'Architecture' },
      makeCtx(true),
    );
    expect(created.ok).toBe(true);
    const canvasId = (created as { ok: true; data: { canvasId: string } }).data.canvasId;

    // 2. Floor gate blocks writes when canWrite=false, but reads are ALWAYS allowed (`03` §9.4)!
    const blocked = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-add', canvasId, kind: 'note', text: 'Should fail' },
      makeCtx(false),
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('VFS_FLOOR_BLOCKED');

    const listed = await rt.handleRpcRequest(
      { type: 'vfs-query', id: crypto.randomUUID(), op: 'canvas-list' },
      makeCtx(false),
    );
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const data = listed.data as { untrusted: boolean; canvases: Array<{ canvasId: string; title: string }> };
      expect(data.untrusted).toBe(true);
      expect(data.canvases.length).toBe(1);
      expect(data.canvases[0]!.title).toBe('Architecture');
    }

    // 3. Add 3 notes WITHOUT `--at` coordinates -> automatic non-overlapping placement!
    timeline.length = 0;
    const addReq1 = crypto.randomUUID();
    const add1 = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: addReq1, op: 'canvas-add', canvasId, kind: 'note', text: 'Gateway service', color: 'blue' },
      makeCtx(true),
    );
    expect(add1.ok).toBe(true);
    // Hand MUST be emitted BEFORE canvas-record (`02` §4.5)!
    expect(timeline[0]?.kind).toBe('hand');
    expect(timeline[1]?.kind).toBe('record');
    const id1 = (add1 as { ok: true; data: { createdIds: string[] } }).data.createdIds[0]!;

    // Idempotent retry with SAME requestId returns the exact same createdId without duplicating!
    const retry1 = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: addReq1, op: 'canvas-add', canvasId, kind: 'note', text: 'Gateway service', color: 'blue' },
      makeCtx(true),
    );
    expect(retry1.ok).toBe(true);
    expect((retry1 as { ok: true; data: { createdIds: string[] } }).data.createdIds[0]).toBe(id1);

    const add2 = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-add', canvasId, kind: 'note', text: 'Worker pool', near: id1, side: 'right' },
      makeCtx(true),
    );
    const id2 = (add2 as { ok: true; data: { createdIds: string[] } }).data.createdIds[0]!;

    const add3 = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-add', canvasId, kind: 'note', text: 'Storage engine', near: id1, side: 'below' },
      makeCtx(true),
    );
    const id3 = (add3 as { ok: true; data: { createdIds: string[] } }).data.createdIds[0]!;

    // Verify zero overlap among the 3 auto-placed notes!
    const stateAfterAdd = await rt.canvasEngine!.getCanvasState(canvasId);
    const placed = [id1, id2, id3].map(id => {
      const o = stateAfterAdd.objects.get(id)!;
      const d = objectDimensions(o);
      return { x: o.x, y: o.y, w: d.w, h: d.h };
    });
    expect(rectsOverlap(placed[0]!, placed[1]!, 0)).toBe(false);
    expect(rectsOverlap(placed[0]!, placed[2]!, 0)).toBe(false);
    expect(rectsOverlap(placed[1]!, placed[2]!, 0)).toBe(false);

    // 4. Connect id1 -> id2 and id2 -> id3
    const conn1 = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-connect', canvasId, fromId: id1, toId: id2, label: 'dispatches' },
      makeCtx(true),
    );
    expect(conn1.ok).toBe(true);
    const conn2 = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-connect', canvasId, fromId: id2, toId: id3, route: 'elbow' },
      makeCtx(true),
    );
    expect(conn2.ok).toBe(true);

    // 5. Read semantic graph (marked untrusted: true) & check `--base-rev` conflict!
    const readRes = await rt.handleRpcRequest(
      { type: 'vfs-query', id: crypto.randomUUID(), op: 'canvas-read', canvasId },
      makeCtx(true),
    );
    expect(readRes.ok).toBe(true);
    const graph = (readRes as { ok: true; data: { untrusted: boolean; objects: Array<{ id: string; rev: string }>; edges: unknown[] } }).data;
    expect(graph.untrusted).toBe(true);
    expect(graph.objects.length).toBe(3);
    expect(graph.edges.length).toBe(2);

    const obj1Rev = graph.objects.find(o => o.id === id1)!.rev;
    const staleUpdate = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-update', canvasId, objectId: id1, baseRev: 'r:999.00000000.1.00000000', text: 'Nope' },
      makeCtx(true),
    );
    expect(staleUpdate.ok).toBe(false);
    if (!staleUpdate.ok) {
      expect(staleUpdate.status).toBe(409);
      expect(staleUpdate.code).toBe('CANVAS_CONFLICT');
    }

    const goodUpdate = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-update', canvasId, objectId: id1, baseRev: obj1Rev, text: 'API Gateway' },
      makeCtx(true),
    );
    expect(goodUpdate.ok).toBe(true);

    // 6. Group into a frame + layered layout!
    const groupRes = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-group', canvasId, objectIds: [id1, id2, id3], frameTitle: 'Core Pipeline' },
      makeCtx(true),
    );
    expect(groupRes.ok).toBe(true);
    const frameId = (groupRes as { ok: true; data: { createdIds: string[] } }).data.createdIds[0]!;

    const layoutRes = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-layout', canvasId, frameId, algorithm: 'layered', direction: 'right' },
      makeCtx(true),
    );
    expect(layoutRes.ok).toBe(true);
    const stateAfterLayout = await rt.canvasEngine!.getCanvasState(canvasId);
    // In layered right direction with id1 -> id2 -> id3: x1 < x2 < x3!
    expect(stateAfterLayout.objects.get(id1)!.x).toBeLessThan(stateAfterLayout.objects.get(id2)!.x);
    expect(stateAfterLayout.objects.get(id2)!.x).toBeLessThan(stateAfterLayout.objects.get(id3)!.x);

    // 7. Annotate id3 + delete id3 (agent created it, so allowed)
    const annotateRes = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-annotate', canvasId, objectId: id3, text: 'Check disk quota' },
      makeCtx(true),
    );
    expect(annotateRes.ok).toBe(true);

    const delRes = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-delete', canvasId, objectIds: [id3] },
      makeCtx(true),
    );
    expect(delRes.ok).toBe(true);
    expect((await rt.canvasEngine!.getCanvasState(canvasId)).objects.get(id3)!.deleted).toBe(true);

    // 8. History lists commits
    const histRes = await rt.handleRpcRequest(
      { type: 'vfs-query', id: crypto.randomUUID(), op: 'canvas-history', canvasId },
      makeCtx(true),
    );
    expect(histRes.ok).toBe(true);
    expect((histRes as { ok: true; data: { entries: unknown[] } }).data.entries.length).toBeGreaterThanOrEqual(5);

    await rt.close();
  });

  test('two peers (human + agent) sync via canvas-have / canvas-ops and verify/reject shared 0x08 snapshots', async () => {
    const storeA = new MemoryVfsStore();
    const storeB = new MemoryVfsStore();
    const roomStoreA = await storeA.openRoom(ROOM_ID);
    const roomStoreB = await storeB.openRoom(ROOM_ID);

    const kpHuman = await generateKeyPair();
    const encHuman = await generateEncKeyPair(false);
    const encPubHuman = await exportRawPublicKey(encHuman.publicKey);
    const kpAgent = await generateKeyPair();
    const encAgent = await generateEncKeyPair(false);
    const encPubAgent = await exportRawPublicKey(encAgent.publicKey);

    const sigHuman = await signEncBinding(kpHuman.sign, { room: ROOM_ID, deviceId: kpHuman.id, enc: encPubHuman, encVersion: 1 });
    const capHuman = await signDeviceCapability(kpHuman.sign, { room: ROOM_ID, deviceId: kpHuman.id, enc: encPubHuman, encVersion: 1, at: 1 });
    const sigAgent = await signEncBinding(kpAgent.sign, { room: ROOM_ID, deviceId: kpAgent.id, enc: encPubAgent, encVersion: 1 });
    const capAgent = await signDeviceCapability(kpAgent.sign, { room: ROOM_ID, deviceId: kpAgent.id, enc: encPubAgent, encVersion: 1, at: 1 });
    const roster = await signRoster(
      {
        v: 1, room: ROOM_ID, version: 1, prev: '', host: kpHuman.id, at: 1_700_000_000_000,
        devices: [
          { id: kpHuman.id, memberId: HUMAN_MEMBER, role: 'human', sign: kpHuman.publicKey, enc: encPubHuman, encVersion: 1, encSig: sigHuman, cap: capHuman },
          { id: kpAgent.id, memberId: AGENT_MEMBER, role: 'agent', sign: kpAgent.publicKey, enc: encPubAgent, encVersion: 1, encSig: sigAgent, cap: capAgent },
        ],
        removed: [],
      },
      kpHuman.sign,
    );

    const vfsHuman = await VfsRoomEngine.open({
      roomId: ROOM_ID, store: roomStoreA, selfMemberId: HUMAN_MEMBER, selfDeviceId: kpHuman.id, selfRole: 'human',
      selfEncPrivateKey: encHuman.privateKey, selfEncVersion: 1, sign: kpHuman.sign,
      deviceSealKey: makeRuntimeSealKey(1), isHost: true,
    });
    const vfsAgent = await VfsRoomEngine.open({
      roomId: ROOM_ID, store: roomStoreB, selfMemberId: AGENT_MEMBER, selfDeviceId: kpAgent.id, selfRole: 'agent',
      selfEncPrivateKey: encAgent.privateKey, selfEncVersion: 1, sign: kpAgent.sign,
      deviceSealKey: makeRuntimeSealKey(2), isHost: false,
    });

    const epochBoot = await vfsHuman.bootstrapEpoch1(roster);
    for (const pkt of epochBoot.packets) {
      if (pkt.kind === 'vfs-key-epoch') await vfsAgent.acceptKeyEpoch(pkt, { roster });
      else await vfsAgent.acceptKeyWrap(pkt, { roster });
    }

    const cvHuman = await createCanvasEngineFromVfs({
      vfsEngine: vfsHuman, store: roomStoreA, sign: kpHuman.sign, deviceSealKey: makeRuntimeSealKey(1),
    });
    const cvAgent = await createCanvasEngineFromVfs({
      vfsEngine: vfsAgent, store: roomStoreB, sign: kpAgent.sign, deviceSealKey: makeRuntimeSealKey(2),
    });

    const signerLookup: VfsSignerLookup = (deviceId) => {
      if (deviceId === kpHuman.id) return { deviceId, memberId: HUMAN_MEMBER, signPublicKey: kpHuman.publicKey, role: 'human' };
      if (deviceId === kpAgent.id) return { deviceId, memberId: AGENT_MEMBER, signPublicKey: kpAgent.publicKey, role: 'agent' };
      return undefined;
    };

    const createdCanvas = await cvHuman.createCanvas({ title: 'Shared Map', requestId: crypto.randomUUID() });
    const canvasId = createdCanvas.canvasId;
    await cvHuman.addObject({ canvasId, kind: 'note', text: 'Human idea', requestId: crypto.randomUUID() });

    // Anti-entropy sync: agent sends canvas-have -> human answers canvas-ops -> agent applies!
    const agentHave = await cvAgent.buildHave({ canvasId });
    const opsPage = await cvHuman.handleHave(agentHave);
    expect(opsPage).not.toBeNull();
    const accepted = await cvAgent.acceptOps(opsPage!, signerLookup);
    expect(accepted.applied).toBeGreaterThan(0);

    // Now both peers converge to identical state hash!
    const hState = await cvHuman.getCanvasState(canvasId);
    const aState = await cvAgent.getCanvasState(canvasId);
    expect(computeCanvasStateHash(hState)).toBe(computeCanvasStateHash(aState));

    // Second canvas-have matches O(1) frontierHash -> returns null!
    expect(await cvHuman.handleHave(await cvAgent.buildHave({ canvasId }))).toBeNull();

    // Shared snapshot (`0x08`): human produces valid snapshot -> agent verifies silently; agent cannot produce one!
    await expect(cvAgent.createSharedSnapshot(canvasId)).rejects.toMatchObject({ code: 'CANVAS_FORBIDDEN' });
    const snap = await cvHuman.createSharedSnapshot(canvasId);
    const snapAccept = await cvAgent.acceptSharedSnapshot({
      canvasId,
      manifestBytes: snap.manifestBytes,
      signerDeviceId: kpHuman.id,
      signerLookup,
    });
    expect(snapAccept.accepted).toBe(true);
    expect(snapAccept.matchedByCount).toBe(2);

    // Tampered snapshot (human signs a bogus stateHash for the same frontier) -> mismatch tamper warning!
    const { sealCanvasSnapshotManifest } = await import('./index');
    const fakeSnap = await sealCanvasSnapshotManifest({
      manifest: { ...snap.manifest, stateHash: '0'.repeat(64) },
      sealEnvelope: (params) => vfsHuman.sealCanvasEnvelope(params),
      sign: kpHuman.sign,
    });
    const fakeRes = await cvAgent.acceptSharedSnapshot({
      canvasId,
      manifestBytes: fakeSnap.bytes,
      signerDeviceId: kpHuman.id,
      signerLookup,
    });
    expect(fakeRes.accepted).toBe(false);
    expect(fakeRes.mismatchTamper).toBe(true);
    expect(cvAgent.tamperWarnings.length).toBeGreaterThanOrEqual(1);

    await vfsHuman.close();
    await vfsAgent.close();
  });

  test('B2, B3, S2, S3, S5, S6, N1, N4: engine storage cap, restart rebuild, pending buffer, revoked pre-cutoff sync, serve budget, priority paging, and hand-after-validation', async () => {
    const {
      CanvasRoomEngine,
      CANVAS_ROOT_PARENT_ID,
      deriveCreatorBoundObjectId,
      isCanvasHavePacket,
      sealCanvasRecord,
      verifyCanvasLiveHello,
      signCanvasLiveHello,
    } = await import('./index');
    const { vfsObjKey, VfsObjKind } = await import('../vfs/constants');
    const { canvasIdxPrefix } = await import('./constants');
    const { openBridgeVfsRuntime } = await import('../../../server/vfs-runtime');
    const { buildBridgeProcessSpec, agentCli } = await import('../../../server/agent-cli');

    const rk = crypto.getRandomValues(new Uint8Array(32));
    const makeSealKey = (seed: number) => {
      const out = new Uint8Array(new ArrayBuffer(32));
      for (let i = 0; i < 32; i++) out[i] = (seed * 31 + i * 7) & 0xff;
      return out;
    };
    const kpHuman = await generateKeyPair();
    const kpAgent = await generateKeyPair();
    const kpNewcomer = await generateKeyPair();
    const humanMember = '55555555-5555-4555-8555-555555555555';
    const agentMember = '66666666-6666-4666-8666-666666666666';
    const newcomerMember = '77777777-7777-4777-8777-777777777777';
    const lookup: VfsSignerLookup = (devId) => {
      if (devId === kpHuman.id) return { deviceId: devId, memberId: humanMember, signPublicKey: kpHuman.publicKey, role: 'human' };
      if (devId === kpAgent.id) return { deviceId: devId, memberId: agentMember, signPublicKey: kpAgent.publicKey, role: 'agent' };
      if (devId === kpNewcomer.id) return { deviceId: devId, memberId: newcomerMember, signPublicKey: kpNewcomer.publicKey, role: 'agent' };
      return undefined;
    };
    const craft = async (kp: typeof kpHuman, member: string, canvasId: string, seq: number, lamport: number, subs: unknown[]) => {
      const body = {
        v: 1 as const, kind: 'canvas-op' as const, roomId: ROOM_ID, canvasId,
        opId: `op-${seq}-${crypto.randomUUID().slice(0, 8)}`, deviceId: kp.id, memberId: member,
        epoch: 1, seq, lamport, at: 1_700_000_000_000, subs: subs as never,
      };
      const sealed = await sealCanvasRecord({ body, roomKey: rk, sign: kp.sign });
      return { kind: 'canvas-record' as const, v: 1 as const, roomId: ROOM_ID, epoch: 1, objKind: 0x07 as const, canvasId, deviceId: kp.id, seq, opId: body.opId, cid: sealed.cid, env: sealed.envB64 };
    };

    // B3 single-canvas byte cap: fill canvas share on a 512 KiB hot-KV store -> CANVAS_FULL while VFS doc kvPut still succeeds!
    const smallStore = new MemoryVfsStore();
    const smallRoom = await smallStore.openRoom(ROOM_ID, { hotKvMaxBytes: 512 * 1024 });
    const quotaEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: smallRoom, selfMemberId: humanMember, selfDeviceId: kpHuman.id, selfRole: 'human',
      sign: kpHuman.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(41), now: () => 1_700_000_000_000,
    });
    const singleCid = crypto.randomUUID().toLowerCase();
    let hitCapCode = '';
    for (let seq = 1; seq <= 100; seq++) {
      const rec = await craft(kpAgent, agentMember, singleCid, seq, seq, [
        { t: 'new', id: crypto.randomUUID().toLowerCase(), type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0, set: { junk: 'a'.repeat(7_500) } },
      ]);
      try {
        await quotaEng.acceptRecord(rec, lookup);
      } catch (err) {
        hitCapCode = (err as { code?: string }).code ?? '';
        break;
      }
    }
    expect(hitCapCode).toBe('CANVAS_FULL');
    await expect(smallRoom.kvPut(vfsObjKey(ROOM_ID, 'f'.repeat(64)), new Uint8Array(9_300))).resolves.toBeUndefined();

    // B2 + S2 + S3 + S5 + S6 + N1
    const store = new MemoryVfsStore();
    const rStore = await store.openRoom(ROOM_ID);
    let hasKey = false;
    const eng1 = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: rStore, selfMemberId: agentMember, selfDeviceId: kpAgent.id, selfRole: 'agent',
      sign: kpAgent.sign, getRoomKey: (e) => (hasKey && e === 1 ? rk : undefined), getActiveEpoch: () => (hasKey ? 1 : 0),
      deviceSealKey: makeSealKey(42), now: () => 1_700_000_000_000,
    });
    const c1 = crypto.randomUUID().toLowerCase();
    const noteSalt = 's3-note';
    const noteId = deriveCreatorBoundObjectId(humanMember, noteSalt);
    // S6: record arrives before room key -> held pending -> drained on buildHave once key lands.
    const r1 = await craft(kpHuman, humanMember, c1, 1, 1, [
      { t: 'new', id: noteId, salt: noteSalt, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 },
    ]);
    const preKeyRes = await eng1.acceptRecord(r1, lookup);
    expect(preKeyRes.pending).toBe(true);
    hasKey = true;
    expect((await eng1.buildHave()).heads[kpHuman.id]).toBe(1);
    await eng1.acceptRecord(await craft(kpHuman, humanMember, c1, 2, 9_000, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }]), lookup);

    // S2: restart rebuilds heads, handleHave serving, and lamport.
    const engRestarted = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: rStore, selfMemberId: agentMember, selfDeviceId: kpAgent.id, selfRole: 'agent',
      sign: kpAgent.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(42), now: () => 1_700_000_000_000,
    });
    const afterHave = await engRestarted.buildHave();
    expect(afterHave.heads[kpHuman.id]).toBe(2);
    const served = await engRestarted.handleHave({ ...afterHave, deviceId: kpNewcomer.id, heads: {}, frontierHash: '0'.repeat(64) });
    expect(served?.records.length).toBe(2);
    const preRevokeCutoffs = await engRestarted.computeRevocationCutoffs([kpHuman.id]);
    const postCutoffRec = await craft(kpHuman, humanMember, c1, 3, 16_000, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }]);
    await expect(engRestarted.acceptRecord(postCutoffRec, lookup)).resolves.toMatchObject({ accepted: true });

    // S3 + R2-B3: newcomer accepts pre-cutoff historical record from revoked author ONLY with host-signed CID cutoff,
    // and rejects both un-cut-off revoked records and back-dated epoch-1 records outside the cutoff allowlist!
    const newcomerStore = await new MemoryVfsStore().openRoom(ROOM_ID);
    const newcomerEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: newcomerStore, selfMemberId: newcomerMember, selfDeviceId: kpNewcomer.id, selfRole: 'agent',
      sign: kpNewcomer.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 2,
      getRevocationCutoff: (devId) => (devId === kpHuman.id && preRevokeCutoffs[kpHuman.id] ? { ...preRevokeCutoffs[kpHuman.id]!, epoch: 2 } : undefined),
      deviceSealKey: makeSealKey(43), now: () => 1_700_000_000_000,
    });
    const revokedLookup: VfsSignerLookup = (devId) =>
      devId === kpHuman.id ? { deviceId: devId, memberId: humanMember, signPublicKey: kpHuman.publicKey, role: 'human', revoked: true } : lookup(devId);
    const syncRes = await newcomerEng.acceptOps(served!, revokedLookup);
    expect(syncRes.applied).toBe(2);
    expect((await newcomerEng.getCanvasState(c1, revokedLookup)).objects.has(noteId)).toBe(true);
    // Back-dated epoch-1 record forged AFTER revocation (not in host cutoff CID list) MUST be rejected (R2-B3)!
    await expect(newcomerEng.acceptRecord(postCutoffRec, revokedLookup)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNAUTHORIZED' });
    // Revoked signer with NO host cutoff MUST also be rejected (R2-B3)!
    const noCutoffEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID), selfMemberId: newcomerMember, selfDeviceId: kpNewcomer.id, selfRole: 'agent',
      sign: kpNewcomer.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(43), now: () => 1_700_000_000_000,
    });
    await expect(noCutoffEng.acceptRecord(r1, revokedLookup)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNAUTHORIZED' });

    // B2: 129 equivocations at same cvseq stay valid in buildHave (conflictIds capped at 128).
    const eqStore = await new MemoryVfsStore().openRoom(ROOM_ID);
    const eqEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: eqStore, selfMemberId: agentMember, selfDeviceId: kpAgent.id, selfRole: 'agent',
      sign: kpAgent.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(44), now: () => 1_700_000_000_000,
    });
    for (let i = 0; i < 129; i++) {
      await eqEng.acceptRecord(await craft(kpHuman, humanMember, c1, 1, 1, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }]), lookup);
    }
    const eqHave = await eqEng.buildHave();
    expect(eqHave.conflictIds?.length).toBe(128);
    expect(isCanvasHavePacket(eqHave, ROOM_ID)).toBe(true);

    // N4: refused agent mutation (editing a human note) does NOT broadcast canvas-hand!
    const rtStore = await new MemoryVfsStore().openRoom(ROOM_ID);
    const encKp = await generateEncKeyPair(false);
    const rt = await openBridgeVfsRuntime({
      roomId: ROOM_ID, selfMemberId: agentMember, selfDeviceId: kpAgent.id, selfRole: 'agent',
      selfEncPrivateKey: encKp.privateKey, sign: kpAgent.sign, deviceSealKey: makeSealKey(45),
      isHost: true, useMemoryOnly: true, canvasEnabled: true,
    });
    try {
      const encPub = await exportRawPublicKey(encKp.publicKey);
      const { signEncBinding, signRoster } = await import('../relay-crypto');
      const { signDeviceCapability } = await import('../roster-crypto');
      const encSig = await signEncBinding(kpAgent.sign, { room: ROOM_ID, deviceId: kpAgent.id, enc: encPub, encVersion: 1 });
      const cap = await signDeviceCapability(kpAgent.sign, { room: ROOM_ID, deviceId: kpAgent.id, enc: encPub, encVersion: 1, at: 1 });
      const roster = await signRoster({
        v: 1, room: ROOM_ID, version: 1, prev: '', host: kpAgent.id, at: Date.now(),
        devices: [{ id: kpAgent.id, memberId: agentMember, role: 'agent', sign: kpAgent.publicKey, enc: encPub, encVersion: 1, encSig, cap }],
        removed: [],
      }, kpAgent.sign);
      await rt.engine.bootstrapEpoch1(roster);
      const hands: unknown[] = [];
      const reply = await rt.handleRpcRequest(
        { type: 'vfs-mutation', id: crypto.randomUUID(), op: 'canvas-update', canvasId: c1, objectId: noteId, color: 'red' } as never,
        { canWrite: true, broadcast: () => {}, sendCanvasHand: (h: unknown) => { hands.push(h); } } as never,
      );
      expect(reply.ok).toBe(false);
      expect(hands.length).toBe(0);
    } finally {
      await rt.close();
      await rtStore.close();
    }

    // Launch #2 + S1/S2: help shows canvas-* by default when MESHROOMS_CANVAS is unset, hides them when MESHROOMS_CANVAS=0,
    // --no-canvas, vfs-config.json (canvasEnabled: false), or fresh runner-alive.json without canvas:true;
    // buildBridgeProcessSpec forwards MESHROOMS_CANVAS=1 by default and honours vfs-config.json across daemon launches.
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { writeCanvasConfig, RUNNER_ALIVE } = await import('../../../server/browser-agent');
    const savedCanvas = process.env.MESHROOMS_CANVAS;
    const savedAgentHome = process.env.MESHROOMS_AGENT_HOME;
    const cliHome = mkdtempSync(join(tmpdir(), 'meshrooms-canvas-cli-test-'));
    const cliRoomDir = join(cliHome, 'browser-agents', ROOM_ID);
    mkdirSync(cliRoomDir, { recursive: true });
    process.env.MESHROOMS_AGENT_HOME = cliHome;
    delete process.env.MESHROOMS_CANVAS;
    try {
      const helpDefault = await agentCli(['help']) as { usage: string[] };
      expect(helpDefault.usage.filter(u => u.startsWith('canvas-')).length).toBeGreaterThan(0);
      const helpNoCanvasFlag = await agentCli(['help', '--no-canvas']) as { usage: string[] };
      expect(helpNoCanvasFlag.usage.filter(u => u.startsWith('canvas-')).length).toBe(0);
      process.env.MESHROOMS_CANVAS = '0';
      const helpOptOut = await agentCli(['help']) as { usage: string[] };
      expect(helpOptOut.usage.filter(u => u.startsWith('canvas-')).length).toBe(0);
      delete process.env.MESHROOMS_CANVAS;
      const specDefault = buildBridgeProcessSpec(
        { roomId: ROOM_ID, dir: cliRoomDir, person: false } as never,
        { script: '/tmp/agent-cli.ts' } as never,
        'run',
        { MESHROOMS_VFS: '1' },
      );
      expect(specDefault.env.MESHROOMS_CANVAS).toBe('1');
      const specOptOut = buildBridgeProcessSpec(
        { roomId: ROOM_ID, dir: cliRoomDir, person: false } as never,
        { script: '/tmp/agent-cli.ts' } as never,
        'run',
        { MESHROOMS_VFS: '1', MESHROOMS_CANVAS: '0' },
      );
      expect(specOptOut.env.MESHROOMS_CANVAS).toBe('0');

      // S2 durable off switch survives stripped env in buildBridgeProcessSpec & agentCli help --room
      writeCanvasConfig(cliRoomDir, false);
      const specPersistedOff = buildBridgeProcessSpec(
        { roomId: ROOM_ID, dir: cliRoomDir, person: false } as never,
        { script: '/tmp/agent-cli.ts' } as never,
        'run',
        { MESHROOMS_VFS: '1' },
      );
      expect(specPersistedOff.env.MESHROOMS_CANVAS).toBe('0');
      const helpPersistedOff = await agentCli(['help', '--room', ROOM_ID]) as { usage: string[] };
      expect(helpPersistedOff.usage.filter(u => u.startsWith('canvas-')).length).toBe(0);

      // Re-enable durable config; S1 fresh runner-alive.json without canvas:true hides canvas-* in help --room
      writeCanvasConfig(cliRoomDir, true);
      writeFileSync(join(cliRoomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfs: true }));
      const helpLegacyProof = await agentCli(['help', '--room', ROOM_ID]) as { usage: string[] };
      expect(helpLegacyProof.usage.filter(u => u.startsWith('canvas-')).length).toBe(0);
      writeFileSync(join(cliRoomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfs: true, canvas: true }));
      const helpCanvasProof = await agentCli(['help', '--room', ROOM_ID]) as { usage: string[] };
      expect(helpCanvasProof.usage.filter(u => u.startsWith('canvas-')).length).toBeGreaterThan(0);
    } finally {
      rmSync(cliHome, { recursive: true, force: true });
      if (savedAgentHome !== undefined) process.env.MESHROOMS_AGENT_HOME = savedAgentHome;
      else delete process.env.MESHROOMS_AGENT_HOME;
      if (savedCanvas !== undefined) process.env.MESHROOMS_CANVAS = savedCanvas;
      else delete process.env.MESHROOMS_CANVAS;
    }

    // R2-B2: 32 canvases + archive 1 + create 33rd converges across peers; 32 rogue canvases never block honest canvas!
    const kpHuman2 = await generateKeyPair();
    const b2Lookup: VfsSignerLookup = (devId) =>
      devId === kpHuman2.id ? { deviceId: devId, memberId: humanMember, signPublicKey: kpHuman2.publicKey, role: 'human' } : lookup(devId);
    const b2Host = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID), selfMemberId: humanMember, selfDeviceId: kpHuman.id, selfRole: 'human',
      sign: kpHuman.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(46), now: () => 1_700_000_000_000,
    });
    const b2Recv = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID), selfMemberId: newcomerMember, selfDeviceId: kpNewcomer.id, selfRole: 'agent',
      sign: kpNewcomer.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(47), now: () => 1_700_000_000_000,
    });
    const b2Packets: CanvasRecordPacket[] = [];
    let firstCanvasId = '';
    for (let i = 0; i < 32; i++) {
      const created = await b2Host.createCanvas({ title: `C${i}`, requestId: `r2-b2-c-${i}` });
      if (i === 0) firstCanvasId = created.canvasId;
      b2Packets.push(...created.outbound);
    }
    const archRec = await craft(kpHuman2, humanMember, firstCanvasId, 1, 100, [{ t: 'canvas', set: { archived: true } }]);
    await b2Host.acceptRecord(archRec, b2Lookup);
    await b2Host.getCanvasState(firstCanvasId, b2Lookup);
    b2Packets.push(archRec);
    const created33 = await b2Host.createCanvas({ title: 'C33', requestId: 'r2-b2-c-33' });
    b2Packets.push(...created33.outbound);
    for (const pkt of b2Packets) {
      await b2Recv.acceptRecord(pkt, b2Lookup);
    }
    expect((await b2Recv.buildHave()).heads[kpHuman.id]).toBe((await b2Host.buildHave()).heads[kpHuman.id]);
    const honestCanvas = await craft(kpAgent, agentMember, crypto.randomUUID().toLowerCase(), 1, 1, [{ t: 'canvas', set: { title: 'Honest 34' } }]);
    await expect(b2Recv.acceptRecord(honestCanvas, b2Lookup)).resolves.toMatchObject({ accepted: true });

    // R2-S7: per-member canvas byte share — rogue hits CANVAS_FULL while honest peer's record & VFS doc still succeed!
    const s7Store = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 512 * 1024 });
    const s7Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: s7Store, selfMemberId: newcomerMember, selfDeviceId: kpNewcomer.id, selfRole: 'human',
      sign: kpNewcomer.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(48), now: () => 1_700_000_000_000,
    });
    let rogueFull = false;
    for (let seq = 1; seq <= 40; seq++) {
      const rec = await craft(kpAgent, agentMember, c1, seq, seq, [
        { t: 'new', id: crypto.randomUUID().toLowerCase(), type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0, set: { junk: 'x'.repeat(7_500) } },
      ]);
      try {
        await s7Eng.acceptRecord(rec, lookup);
      } catch (err) {
        if ((err as { code?: string }).code === 'CANVAS_FULL') {
          rogueFull = true;
          break;
        }
        throw err;
      }
    }
    expect(rogueFull).toBe(true);
    await expect(
      s7Eng.acceptRecord(await craft(kpHuman, humanMember, c1, 1, 1, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }]), lookup),
    ).resolves.toMatchObject({ accepted: true });
    await expect(s7Store.kvPut(vfsObjKey(ROOM_ID, 'e'.repeat(64)), new Uint8Array(4096))).resolves.toBeUndefined();

    // R2-S3: crash between cvop: and cvidx: writes recovers cleanly on reopen!
    const crashStore = await new MemoryVfsStore().openRoom(ROOM_ID);
    const crashEng1 = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: crashStore, selfMemberId: humanMember, selfDeviceId: kpHuman.id, selfRole: 'human',
      sign: kpHuman.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(49), now: () => 1_700_000_000_000,
    });
    const crashCreated = await crashEng1.createCanvas({ title: 'Crash', requestId: 'r2-s3-1' });
    await crashEng1.addObject({ canvasId: crashCreated.canvasId, kind: 'note', text: 'n2', requestId: 'r2-s3-2' });
    await crashEng1.addObject({ canvasId: crashCreated.canvasId, kind: 'note', text: 'n3', requestId: 'r2-s3-3' });
    const headBeforeCrash = (await crashEng1.buildHave()).heads[kpHuman.id]!;
    const allIdxRows = await crashStore.kvScanPrefix(canvasIdxPrefix(ROOM_ID, crashCreated.canvasId));
    const lastIdxRow = allIdxRows[allIdxRows.length - 1];
    expect(lastIdxRow).toBeTruthy();
    await crashStore.kvDelete(lastIdxRow!.key);
    const crashEng2 = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: crashStore, selfMemberId: humanMember, selfDeviceId: kpHuman.id, selfRole: 'human',
      sign: kpHuman.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(49), now: () => 1_700_000_000_000,
    });
    expect((await crashEng2.buildHave()).heads[kpHuman.id]).toBe(headBeforeCrash);
    await crashEng2.addObject({ canvasId: crashCreated.canvasId, kind: 'note', text: 'n4', requestId: 'r2-s3-4' });
    expect((await crashEng2.buildHave()).heads[kpHuman.id]).toBe(headBeforeCrash + 1);

    // R2-S4: pending record with unreachable lamport expires after 5-min TTL even while honest traffic arrives!
    let fakeNow = 1_700_000_000_000;
    const pendEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID), selfMemberId: newcomerMember, selfDeviceId: kpNewcomer.id, selfRole: 'agent',
      sign: kpNewcomer.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeSealKey(50), now: () => fakeNow,
    });
    const stuckPend = await craft(kpAgent, agentMember, c1, 1, 1_000_000, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }]);
    expect((await pendEng.acceptRecord(stuckPend, lookup)).pending).toBe(true);
    const pendMap = (pendEng as unknown as { pendingRecords: Map<string, unknown> }).pendingRecords;
    expect(pendMap.size).toBe(1);
    for (let i = 1; i <= 5; i++) {
      fakeNow += 120_000; // +2 min each step -> 10 min total > 5 min TTL
      await pendEng.acceptRecord(await craft(kpHuman, humanMember, c1, i, i, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }]), lookup);
    }
    expect(pendMap.size).toBe(0);

    // R2-N2: VfsRoomEngine.sealCanvasEnvelope / openCanvasEnvelope reject non-canvas VfsObjKind at runtime!
    const vfsRoom = await VfsRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: humanMember, selfDeviceId: kpHuman.id, selfRole: 'human',
      selfEncPrivateKey: encKp.privateKey, sign: kpHuman.sign, deviceSealKey: makeSealKey(51), isHost: true,
    });
    try {
      const encPub = await exportRawPublicKey(encKp.publicKey);
      const { signEncBinding, signRoster } = await import('../relay-crypto');
      const encSig = await signEncBinding(kpHuman.sign, { room: ROOM_ID, deviceId: kpHuman.id, enc: encPub, encVersion: 1 });
      const cap = await signDeviceCapability(kpHuman.sign, { room: ROOM_ID, deviceId: kpHuman.id, enc: encPub, encVersion: 1, at: 1 });
      const roster = await signRoster({
        v: 1, room: ROOM_ID, version: 1, prev: '', host: kpHuman.id, at: Date.now(),
        devices: [{ id: kpHuman.id, memberId: humanMember, role: 'human', sign: kpHuman.publicKey, enc: encPub, encVersion: 1, encSig, cap }],
        removed: [],
      }, kpHuman.sign);
      await vfsRoom.bootstrapEpoch1(roster);
      await expect(vfsRoom.sealCanvasEnvelope({ epoch: 1, objKind: VfsObjKind.DocOp as never, plaintext: new Uint8Array([1, 2, 3]), bindingKey: 'test' })).rejects.toThrow(/Invalid canvas objKind/);
      await expect(vfsRoom.openCanvasEnvelope({ epoch: 1, objKind: VfsObjKind.DocOp as never, bytes: new Uint8Array([1, 2, 3]), bindingKey: 'test' })).rejects.toThrow(/Invalid canvas objKind/);
    } finally {
      await vfsRoom.close();
    }

    // R2-N3: verifyCanvasLiveHello rejects stale hello timestamp when nowMs is provided!
    const oldHello = await signCanvasLiveHello(
      { v: 1, roomId: ROOM_ID, deviceId: kpHuman.id, epoch: 1, schema: 1, at: 1_700_000_000_000, caps: ['canvas-v1', 'canvas-live-v1'] },
      kpHuman.sign,
    );
    const staleRes = await verifyCanvasLiveHello({
      packet: oldHello, roomId: ROOM_ID, expectedSenderDeviceId: kpHuman.id,
      senderPublicKey: kpHuman.publicKey, nowMs: 1_700_000_600_000, maxAgeMs: 120_000,
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) {
      expect(staleRes.reason).toBe('stale-hello');
    }
    // R3-N3: Default hello freshness window accepts 6-minute clock skew cleanly.
    const skewedHello = await signCanvasLiveHello(
      { v: 1, roomId: ROOM_ID, deviceId: kpHuman.id, epoch: 1, schema: 1, at: 1_700_000_000_000 - 6 * 60_000, caps: [] },
      kpHuman.sign,
    );
    const skewedRes = await verifyCanvasLiveHello({
      packet: skewedHello, roomId: ROOM_ID, expectedSenderDeviceId: kpHuman.id,
      senderPublicKey: kpHuman.publicKey, nowMs: 1_700_000_000_000,
    });
    expect(skewedRes.ok).toBe(true);
  });

  test('R3-B1, R3-S1, R3-S2, R3-N1..R3-N5: dedicated host-signed canvas revocation cutoffs, reconciliation, fair share, pagination, and pending isolation', async () => {
    const {
      CanvasRoomEngine,
      CANVAS_MAX_PER_ROOM,
      CANVAS_ROOT_PARENT_ID,
      canvasHeadPrefix,
      canvasIdxPrefix,
      deriveCreatorBoundCanvasId,
      deriveCreatorBoundObjectId,
      sealCanvasRecord,
    } = await import('./index');

    // --- R3-B1 end-to-end: Host signs dedicated `canvasRevocationCutoffs` on rotateEpoch; newcomer accepts
    // pre-removal canvas ops while rejecting post-removal back-dated ops; lagging peer reconciles & purges! ---
    const kpHost = await generateKeyPair();
    const kpDeparted = await generateKeyPair();
    const kpLagging = await generateKeyPair();
    const kpNewcomer = await generateKeyPair();
    const encHost = await generateEncKeyPair(false);
    const encDeparted = await generateEncKeyPair(false);
    const encLagging = await generateEncKeyPair(false);
    const encNewcomer = await generateEncKeyPair(false);
    const hostPub = await exportRawPublicKey(encHost.publicKey);
    const depPub = await exportRawPublicKey(encDeparted.publicKey);
    const lagPub = await exportRawPublicKey(encLagging.publicKey);
    const newPub = await exportRawPublicKey(encNewcomer.publicKey);

    const HOST_M = '11111111-1111-4111-8111-111111111111';
    const DEP_M = '22222222-2222-4222-8222-222222222222';
    const LAG_M = '33333333-3333-4333-8333-333333333333';
    const NEW_M = '44444444-4444-4444-8444-444444444444';

    const hostDev = {
      id: kpHost.id, memberId: HOST_M, role: 'human' as const, sign: kpHost.publicKey, enc: hostPub, encVersion: 1,
      encSig: await signEncBinding(kpHost.sign, { room: ROOM_ID, deviceId: kpHost.id, enc: hostPub, encVersion: 1 }), cap: await signDeviceCapability(kpHost.sign, { room: ROOM_ID, deviceId: kpHost.id, enc: hostPub, encVersion: 1, at: 1 }),
    };
    const depDev = {
      id: kpDeparted.id, memberId: DEP_M, role: 'human' as const, sign: kpDeparted.publicKey, enc: depPub, encVersion: 1,
      encSig: await signEncBinding(kpDeparted.sign, { room: ROOM_ID, deviceId: kpDeparted.id, enc: depPub, encVersion: 1 }), cap: await signDeviceCapability(kpDeparted.sign, { room: ROOM_ID, deviceId: kpDeparted.id, enc: depPub, encVersion: 1, at: 1 }),
    };
    const lagDev = {
      id: kpLagging.id, memberId: LAG_M, role: 'agent' as const, sign: kpLagging.publicKey, enc: lagPub, encVersion: 1,
      encSig: await signEncBinding(kpLagging.sign, { room: ROOM_ID, deviceId: kpLagging.id, enc: lagPub, encVersion: 1 }), cap: await signDeviceCapability(kpLagging.sign, { room: ROOM_ID, deviceId: kpLagging.id, enc: lagPub, encVersion: 1, at: 1 }),
    };
    const newDev = {
      id: kpNewcomer.id, memberId: NEW_M, role: 'agent' as const, sign: kpNewcomer.publicKey, enc: newPub, encVersion: 1,
      encSig: await signEncBinding(kpNewcomer.sign, { room: ROOM_ID, deviceId: kpNewcomer.id, enc: newPub, encVersion: 1 }), cap: await signDeviceCapability(kpNewcomer.sign, { room: ROOM_ID, deviceId: kpNewcomer.id, enc: newPub, encVersion: 1, at: 1 }),
    };

    const roster1 = await signRoster({
      v: 1, room: ROOM_ID, version: 1, prev: '', host: kpHost.id, at: 1_700_000_000_000,
      devices: [hostDev, depDev, lagDev], removed: [],
    }, kpHost.sign);
    const roster2 = await signRoster({
      v: 1, room: ROOM_ID, version: 2, prev: '', host: kpHost.id, at: 1_700_000_010_000,
      devices: [hostDev, lagDev, newDev],
      removed: [{ id: kpDeparted.id, revoked: true, at: 1_700_000_010_000 }],
    }, kpHost.sign);

    const openPair = async (kp: typeof kpHost, enc: CryptoKeyPair, member: string, role: 'human' | 'agent', isHost: boolean, seed: number) => {
      const store = await new MemoryVfsStore().openRoom(ROOM_ID);
      const vfs = await VfsRoomEngine.open({
        roomId: ROOM_ID, store, selfMemberId: member, selfDeviceId: kp.id, selfRole: role,
        selfEncPrivateKey: enc.privateKey, sign: kp.sign, deviceSealKey: makeRuntimeSealKey(seed), isHost,
      });
      const cv = await createCanvasEngineFromVfs({ vfsEngine: vfs, store, sign: kp.sign, deviceSealKey: makeRuntimeSealKey(seed) });
      return { vfs, cv };
    };

    const host = await openPair(kpHost, encHost, HOST_M, 'human', true, 61);
    const departed = await openPair(kpDeparted, encDeparted, DEP_M, 'human', false, 62);
    const lagging = await openPair(kpLagging, encLagging, LAG_M, 'agent', false, 63);
    const newcomer = await openPair(kpNewcomer, encNewcomer, NEW_M, 'agent', false, 64);

    try {
      const e1 = await host.vfs.bootstrapEpoch1(roster1);
      for (const peer of [departed, lagging]) {
        for (const pkt of e1.packets) {
          if (pkt.kind === 'vfs-key-epoch') await peer.vfs.acceptKeyEpoch(pkt, { roster: roster1 });
          else await peer.vfs.acceptKeyWrap(pkt, { roster: roster1 });
        }
      }

      const lookupBefore: VfsSignerLookup = (devId) => {
        const d = roster1.body.devices.find(x => x.id === devId);
        return d ? { deviceId: d.id, memberId: d.memberId, signPublicKey: d.sign, role: d.role } : undefined;
      };
      const lookupAfter: VfsSignerLookup = (devId) => {
        if (devId === kpDeparted.id) return { deviceId: devId, memberId: DEP_M, signPublicKey: kpDeparted.publicKey, role: 'human', revoked: true };
        const d = roster2.body.devices.find(x => x.id === devId);
        return d ? { deviceId: d.id, memberId: d.memberId, signPublicKey: d.sign, role: d.role } : undefined;
      };

      // Departed member writes a genuine pre-removal canvas + note and syncs to host & lagging peer.
      const created = await departed.cv.createCanvas({ title: 'Shared Plan', requestId: crypto.randomUUID() });
      const added = await departed.cv.addObject({ canvasId: created.canvasId, kind: 'note', text: 'Pre-removal', requestId: crypto.randomUUID() });
      for (const pkt of [...created.outbound, ...(created.commit ? [created.commit] : []), ...added.outbound]) {
        await host.cv.acceptRecord(pkt, lookupBefore);
        await lagging.cv.acceptRecord(pkt, lookupBefore);
      }

      // Host rotates epoch on revocation -> header carries dedicated `canvasRevocationCutoffs`!
      const e2 = await host.vfs.rotateEpoch(roster2);
      const e2Header = e2.packets.find(p => p.kind === 'vfs-key-epoch');
      expect(e2Header && e2Header.kind === 'vfs-key-epoch' && e2Header.header.body.canvasRevocationCutoffs?.[kpDeparted.id]).toBeTruthy();

      // Departed device (still holding RK_1) writes a post-removal back-dated note on the SAME canvas!
      const forgedAfterRemoval = await departed.cv.addObject({ canvasId: created.canvasId, kind: 'note', text: 'FORGED POST-REMOVAL', requestId: crypto.randomUUID() });
      // Lagging peer hasn't received roster2/epoch2 yet and accepts the forged record.
      for (const pkt of forgedAfterRemoval.outbound) {
        await lagging.cv.acceptRecord(pkt, lookupBefore);
      }
      expect((await lagging.cv.getCanvasState(created.canvasId, lookupBefore)).objects.size).toBe(2);

      // Now lagging peer receives epoch 2 (which reconciles canvas records automatically!) and newcomer gets key grant!
      for (const pkt of e2.packets) {
        if (pkt.kind === 'vfs-key-epoch') await lagging.vfs.acceptKeyEpoch(pkt, { roster: roster2 });
        else await lagging.vfs.acceptKeyWrap(pkt, { roster: roster2 });
      }
      const grantPackets = await host.vfs.createKeyGrantPackets(newDev, roster2);
      for (const g of grantPackets) await newcomer.vfs.acceptKeyGrant(g, { roster: roster2 });

      // Newcomer syncs genuine pre-removal records from Host -> MUST accept them (`title === 'Shared Plan'`, 1 note)!
      const page = await host.cv.handleHave(await newcomer.cv.buildHave());
      expect(page).not.toBeNull();
      const syncNew = await newcomer.cv.acceptOps(page!, lookupAfter);
      expect(syncNew.applied).toBeGreaterThan(0);
      expect(syncNew.rejected.length).toBe(0);
      const newState = await newcomer.cv.getCanvasState(created.canvasId, lookupAfter);
      const lagState = await lagging.cv.getCanvasState(created.canvasId, lookupAfter);
      const hostState = await host.cv.getCanvasState(created.canvasId, lookupAfter);
      expect(newState.title).toBe('Shared Plan');
      expect(newState.objects.size).toBe(1);
      expect(lagState.objects.size).toBe(1); // Reconciled & purged!
      expect(computeCanvasStateHash(newState)).toBe(computeCanvasStateHash(hostState));
      expect(computeCanvasStateHash(lagState)).toBe(computeCanvasStateHash(hostState));

      // Newcomer MUST reject the forged post-removal epoch-1 record!
      await expect(newcomer.cv.acceptRecord(forgedAfterRemoval.outbound[0]!, lookupAfter)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNAUTHORIZED' });
    } finally {
      await host.vfs.close();
      await departed.vfs.close();
      await lagging.vfs.close();
      await newcomer.vfs.close();
    }

    // --- R3-S1, R3-S2, R3-N1, R3-N4, R3-N5 ---
    const rk = crypto.getRandomValues(new Uint8Array(32));
    const kpR1 = await generateKeyPair();
    const kpR2 = await generateKeyPair();
    const kpH = await generateKeyPair();
    const R1_M = '51515151-5151-4515-8515-515151515151';
    const R2_M = '52525252-5252-4525-8525-525252525252';
    const H_M = '53535353-5353-4535-8535-535353535353';
    const lookup: VfsSignerLookup = (id) => {
      if (id === kpR1.id) return { deviceId: id, memberId: R1_M, signPublicKey: kpR1.publicKey, role: 'agent' };
      if (id === kpR2.id) return { deviceId: id, memberId: R2_M, signPublicKey: kpR2.publicKey, role: 'agent' };
      if (id === kpH.id) return { deviceId: id, memberId: H_M, signPublicKey: kpH.publicKey, role: 'human' };
      return undefined;
    };
    const craft = async (kp: typeof kpH, member: string, canvasId: string, seq: number, lamport: number, subs: unknown[], epoch = 1) => {
      const body = {
        v: 1 as const, kind: 'canvas-op' as const, roomId: ROOM_ID, canvasId,
        opId: `r3-${seq}-${crypto.randomUUID().slice(0, 8)}`, deviceId: kp.id, memberId: member,
        epoch, seq, lamport, at: 1_700_000_000_000, subs: subs as never,
      };
      const sealed = await sealCanvasRecord({ body, roomKey: rk, sign: kp.sign });
      return { kind: 'canvas-record' as const, v: 1 as const, roomId: ROOM_ID, epoch, objKind: 0x07 as const, canvasId, deviceId: kp.id, seq, opId: body.opId, cid: sealed.cid, env: sealed.envB64 };
    };

    // R3-S1: 32 rogue canvases don't block human authoring; archive frees slot without hydrating; listCanvasesPage paginates!
    const s1Store = await new MemoryVfsStore().openRoom(ROOM_ID);
    const s1Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: s1Store, selfMemberId: H_M, selfDeviceId: kpH.id, selfRole: 'human',
      sign: kpH.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(71), now: () => 1_700_000_000_000,
    });
    const rogueIds: string[] = [];
    for (let i = 1; i <= CANVAS_MAX_PER_ROOM; i++) {
      const cid = deriveCreatorBoundCanvasId(R1_M, `rc-${i}`);
      rogueIds.push(cid);
      await s1Eng.acceptRecord(await craft(kpR1, R1_M, cid, i, i, [{ t: 'canvas', salt: `rc-${i}`, set: { title: `R${i}`, archived: false } }]), lookup);
    }
    const mine = await s1Eng.createCanvas({ canvasId: crypto.randomUUID(), title: 'Explicit Bound', requestId: crypto.randomUUID() });
    expect((await s1Eng.getCanvasState(mine.canvasId)).title).toBe('Explicit Bound'); // R3-N1
    await s1Eng.acceptRecord(await craft(kpH, H_M, rogueIds[0]!, 99, 99, [{ t: 'canvas', set: { archived: true } }]), lookup);
    expect(s1Eng.listCanvases().length).toBe(CANVAS_MAX_PER_ROOM); // 31 rogue + 1 mine
    const p1 = s1Eng.listCanvasesPage({ limit: 10 });
    expect(p1.canvases.length).toBe(10);
    expect(p1.total).toBe(CANVAS_MAX_PER_ROOM);
    expect(p1.nextCursor).toBe('10');
    const p2 = s1Eng.listCanvasesPage({ limit: 10, cursor: p1.nextCursor });
    expect(p2.canvases.length).toBe(10);

    // R3-S2: Two rogues filling their shares leave 25% reserved headroom for a third honest member!
    const s2Store = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 2 * 1024 * 1024 });
    const s2Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: s2Store, selfMemberId: H_M, selfDeviceId: kpH.id, selfRole: 'human',
      sign: kpH.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(72), now: () => 1_700_000_000_000,
    });
    const sharedCid = deriveCreatorBoundCanvasId(R1_M, 's2-shared');
    for (const [kp, mem] of [[kpR1, R1_M], [kpR2, R2_M]] as const) {
      for (let seq = 1; seq <= 200; seq++) {
        const noteId = deriveCreatorBoundObjectId(mem, `n-${seq}`);
        try {
          await s2Eng.acceptRecord(await craft(kp, mem, sharedCid, seq, seq, [
            { t: 'new', id: noteId, salt: `n-${seq}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: seq, y: 0, set: { junk: 'x'.repeat(7_000) } },
          ]), lookup);
        } catch { break; }
      }
    }
    for (let s = 1; s <= 5; s++) {
      const noteId = deriveCreatorBoundObjectId(H_M, `honest-${s}`);
      await expect(s2Eng.acceptRecord(await craft(kpH, H_M, sharedCid, s, s, [
        { t: 'new', id: noteId, salt: `honest-${s}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: s, y: 0 },
      ]), lookup)).resolves.toMatchObject({ accepted: true });
    }

    // R3-N4: Dropping BOTH :cvidx: AND :head rebuilds both head & listCanvases() on reopen!
    const n4Store = new MemoryVfsStore();
    const n4Room = await n4Store.openRoom(ROOM_ID);
    const n4Eng1 = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: n4Room, selfMemberId: H_M, selfDeviceId: kpH.id, selfRole: 'human',
      sign: kpH.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(73), now: () => 1_700_000_000_000,
    });
    const n4Created = await n4Eng1.createCanvas({ title: 'RecoverHead', requestId: crypto.randomUUID() });
    for (const row of await n4Room.kvScanPrefix(canvasIdxPrefix(ROOM_ID, n4Created.canvasId))) await n4Room.kvDelete(row.key);
    for (const row of await n4Room.kvScanPrefix(canvasHeadPrefix(ROOM_ID))) await n4Room.kvDelete(row.key);
    const n4Eng2 = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: n4Room, selfMemberId: H_M, selfDeviceId: kpH.id, selfRole: 'human',
      sign: kpH.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(73), now: () => 1_700_000_000_000,
    });
    expect(n4Eng2.listCanvases().length).toBe(1);

    // R3-N5: Forged missing-key packets claiming honest deviceId cannot evict verified lamport-gap pending records!
    const n5Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID), selfMemberId: R2_M, selfDeviceId: kpR2.id, selfRole: 'agent',
      sign: kpR2.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(74), now: () => 1_700_000_000_000,
    });
    const verifiedGap = await craft(kpH, H_M, sharedCid, 1, 50_000, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }], 1);
    expect((await n5Eng.acceptRecord(verifiedGap, lookup)).pending).toBe(true);
    const forgedTemplate = await craft(kpH, H_M, sharedCid, 11, 11, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }], 2);
    for (let i = 1; i <= 80; i++) {
      const forgedFuture: CanvasRecordPacket = {
        ...forgedTemplate,
        seq: i + 10,
        opId: `forge-${i}`,
        cid: i.toString(16).padStart(64, 'a'),
      };
      await n5Eng.acceptRecord(forgedFuture, lookup);
    }
    const verifiedMap = (n5Eng as unknown as { pendingRecords: Map<string, unknown> }).pendingRecords;
    expect(verifiedMap.has(verifiedGap.cid)).toBe(true);
    const farFuture = await craft(kpH, H_M, sharedCid, 99, 99, [{ t: 'del', id: crypto.randomUUID().toLowerCase() }], 999);
    await expect(n5Eng.acceptRecord(farFuture, lookup)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNKNOWN' });
  });

  test('R4-S1..R4-S4: key-grant 1,536 B headroom with canvas cutoffs, digest quarantine TTL, flag-off host preservation, and 3-agent combined cap', async () => {
    const {
      CanvasRoomEngine,
      CANVAS_ROOT_PARENT_ID,
      deriveCreatorBoundCanvasId,
      deriveCreatorBoundObjectId,
      sealCanvasRecord,
    } = await import('./index');
    const { VFS_KEY_PACKET_MAX_BYTES } = await import('../vfs/constants');

    // R4-S1: Revoking a device with 128 VFS CIDs + 120 canvas CIDs splits across sequential epochs so
    // `createKeyGrantPackets` NEVER exceeds 18,000 B!
    const kpHost = await generateKeyPair();
    const kpDep = await generateKeyPair();
    const kpNew = await generateKeyPair();
    const encHost = await generateEncKeyPair(false);
    const encDep = await generateEncKeyPair(false);
    const encNew = await generateEncKeyPair(false);
    const hostPub = await exportRawPublicKey(encHost.publicKey);
    const depPub = await exportRawPublicKey(encDep.publicKey);
    const newPub = await exportRawPublicKey(encNew.publicKey);
    const HOST_M = '61616161-6161-4616-8616-616161616161';
    const DEP_M = '62626262-6262-4626-8626-626262626262';
    const NEW_M = '63636363-6363-4636-8636-636363636363';
    const hostDev = {
      id: kpHost.id, memberId: HOST_M, role: 'human' as const, sign: kpHost.publicKey, enc: hostPub, encVersion: 1,
      encSig: await signEncBinding(kpHost.sign, { room: ROOM_ID, deviceId: kpHost.id, enc: hostPub, encVersion: 1 }), cap: await signDeviceCapability(kpHost.sign, { room: ROOM_ID, deviceId: kpHost.id, enc: hostPub, encVersion: 1, at: 1 }),
    };
    const depDev = {
      id: kpDep.id, memberId: DEP_M, role: 'human' as const, sign: kpDep.publicKey, enc: depPub, encVersion: 1,
      encSig: await signEncBinding(kpDep.sign, { room: ROOM_ID, deviceId: kpDep.id, enc: depPub, encVersion: 1 }), cap: await signDeviceCapability(kpDep.sign, { room: ROOM_ID, deviceId: kpDep.id, enc: depPub, encVersion: 1, at: 1 }),
    };
    const newDev = {
      id: kpNew.id, memberId: NEW_M, role: 'agent' as const, sign: kpNew.publicKey, enc: newPub, encVersion: 1,
      encSig: await signEncBinding(kpNew.sign, { room: ROOM_ID, deviceId: kpNew.id, enc: newPub, encVersion: 1 }), cap: await signDeviceCapability(kpNew.sign, { room: ROOM_ID, deviceId: kpNew.id, enc: newPub, encVersion: 1, at: 1 }),
    };
    const roster1 = await signRoster({
      v: 1, room: ROOM_ID, version: 1, prev: '', host: kpHost.id, at: 1_700_000_000_000,
      devices: [hostDev, depDev], removed: [],
    }, kpHost.sign);
    const roster2 = await signRoster({
      v: 1, room: ROOM_ID, version: 2, prev: '', host: kpHost.id, at: 1_700_000_010_000,
      devices: [hostDev, newDev], removed: [{ id: kpDep.id, revoked: true, at: 1_700_000_010_000 }],
    }, kpHost.sign);
    const vfsHost = await VfsRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: HOST_M, selfDeviceId: kpHost.id, selfRole: 'human',
      selfEncPrivateKey: encHost.privateKey, sign: kpHost.sign, deviceSealKey: makeRuntimeSealKey(81), isHost: true,
    });
    const vfsNew = await VfsRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: NEW_M, selfDeviceId: kpNew.id, selfRole: 'agent',
      selfEncPrivateKey: encNew.privateKey, sign: kpNew.sign, deviceSealKey: makeRuntimeSealKey(82), isHost: false,
    });
    try {
      await vfsHost.bootstrapEpoch1(roster1);
      const vfsCids = Array.from({ length: 128 }, (_, i) => `1${i.toString(16).padStart(63, '0')}`);
      const cvCids = Array.from({ length: 128 }, (_, i) => `2${i.toString(16).padStart(63, '0')}`);
      const rot = await vfsHost.rotateEpoch(roster2, {
        revocationCutoffs: { [kpDep.id]: { seq: 128, lamport: 128, exactCids: vfsCids } },
        canvasRevocationCutoffs: { [kpDep.id]: { seq: 128, lamport: 128, exactCids: cvCids } },
      });
      expect(rot.epoch).toBe(3); // Split across epoch 2 (VFS) + epoch 3 (canvas) cleanly!
      const grants = await vfsHost.createKeyGrantPackets(newDev, roster2, { epochs: [1, 2, 3] });
      expect(grants.length).toBeGreaterThanOrEqual(2);
      for (const g of grants) {
        expect(new TextEncoder().encode(JSON.stringify(g)).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
        await vfsNew.acceptKeyGrant(g, { roster: roster2 });
      }
      expect(vfsNew.getRevocationCutoff(kpDep.id)?.exactCids?.length).toBe(128);
      expect(vfsNew.getCanvasRevocationCutoff(kpDep.id)?.exactCids?.length).toBe(128);
    } finally {
      await vfsHost.close();
      await vfsNew.close();
    }

    // R4-S2 (digest quarantine TTL) + R4-S3 (keep held pre-removal notes when host has no canvas cutoff)
    // + R4-S4 (3 colluding agents cannot crowd out a 4th human member)!
    const rk = crypto.getRandomValues(new Uint8Array(32));
    const kpA1 = await generateKeyPair();
    const kpA2 = await generateKeyPair();
    const kpA3 = await generateKeyPair();
    const kpH = await generateKeyPair();
    const A1_M = '71717171-7171-4717-8717-717171717171';
    const A2_M = '72727272-7272-4727-8727-727272727272';
    const A3_M = '73737373-7373-4737-8737-737373737373';
    const H_M = '74747474-7474-4747-8747-747474747474';
    const lookupBefore: VfsSignerLookup = (id) => {
      if (id === kpA1.id) return { deviceId: id, memberId: A1_M, signPublicKey: kpA1.publicKey, role: 'agent' };
      if (id === kpA2.id) return { deviceId: id, memberId: A2_M, signPublicKey: kpA2.publicKey, role: 'agent' };
      if (id === kpA3.id) return { deviceId: id, memberId: A3_M, signPublicKey: kpA3.publicKey, role: 'agent' };
      if (id === kpH.id) return { deviceId: id, memberId: H_M, signPublicKey: kpH.publicKey, role: 'human' };
      return undefined;
    };
    const lookupRevokedH: VfsSignerLookup = (id) =>
      id === kpH.id ? { deviceId: id, memberId: H_M, signPublicKey: kpH.publicKey, role: 'human', revoked: true } : lookupBefore(id);
    const craft = async (kp: typeof kpH, member: string, canvasId: string, seq: number, lamport: number, subs: unknown[]) => {
      const body = {
        v: 1 as const, kind: 'canvas-op' as const, roomId: ROOM_ID, canvasId,
        opId: `r4-${seq}-${crypto.randomUUID().slice(0, 8)}`, deviceId: kp.id, memberId: member,
        epoch: 1, seq, lamport, at: 1_700_000_000_000, subs: subs as never,
      };
      const sealed = await sealCanvasRecord({ body, roomKey: rk, sign: kp.sign });
      return { kind: 'canvas-record' as const, v: 1 as const, roomId: ROOM_ID, epoch: 1, objKind: 0x07 as const, canvasId, deviceId: kp.id, seq, opId: body.opId, cid: sealed.cid, env: sealed.envB64 };
    };

    // R4-S2: incomplete digest-mode quarantine expires cleanly after TTL
    let clock = 1_700_000_000_000;
    const qCid = deriveCreatorBoundCanvasId(H_M, 'q-cv');
    const qEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: A1_M, selfDeviceId: kpA1.id, selfRole: 'agent',
      sign: kpA1.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 2,
      getRevocationCutoff: (devId) => (devId === kpH.id ? { epoch: 2, seq: 5, lamport: 5, contiguousCidDigest: 'f'.repeat(64) } : undefined),
      deviceSealKey: makeRuntimeSealKey(83), now: () => clock,
    });
    for (let s = 1; s <= 4; s++) {
      const nId = deriveCreatorBoundObjectId(H_M, `q-${s}`);
      const r = await qEng.acceptRecord(await craft(kpH, H_M, qCid, s, s, [
        { t: 'new', id: nId, salt: `q-${s}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: s, y: 0 },
      ]), lookupRevokedH);
      expect(r.pending).toBe(true);
    }
    clock += 10 * 60_000; // > 5 min quarantine TTL
    await qEng.buildHave();
    const stagedMap = (qEng as unknown as { stagedRevocationPrefixes: Map<string, Map<number, unknown>> }).stagedRevocationPrefixes;
    expect(stagedMap.get(kpH.id)?.size ?? 0).toBe(0);

    // R4-S3: flag-off host removal (no canvas cutoff) preserves already-held pre-removal notes while still rejecting new inbound ones!
    const s3Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: A1_M, selfDeviceId: kpA1.id, selfRole: 'agent',
      sign: kpA1.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 2,
      deviceSealKey: makeRuntimeSealKey(84), now: () => 1_700_000_000_000,
    });
    for (let s = 1; s <= 3; s++) {
      const nId = deriveCreatorBoundObjectId(H_M, `keep-${s}`);
      await s3Eng.acceptRecord(await craft(kpH, H_M, qCid, s, s, [
        { t: 'new', id: nId, salt: `keep-${s}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: s, y: 0 },
      ]), lookupBefore);
    }
    expect((await s3Eng.getCanvasState(qCid, lookupBefore)).objects.size).toBe(3);
    expect((await s3Eng.getCanvasState(qCid, lookupRevokedH)).objects.size).toBe(3);
    const lateRec = await craft(kpH, H_M, qCid, 4, 4, [
      { t: 'new', id: deriveCreatorBoundObjectId(H_M, 'late-4'), salt: 'late-4', type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 4, y: 0 },
    ]);
    await expect(s3Eng.acceptRecord(lateRec, lookupRevokedH)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNAUTHORIZED' });

    // R4-S4: 3 colluding agents filling their shares stop at the 50% combined agent cap -> 4th human stores 5/5!
    const s4Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID, store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 2 * 1024 * 1024 }),
      selfMemberId: A1_M, selfDeviceId: kpA1.id, selfRole: 'agent',
      sign: kpA1.sign, getRoomKey: (e) => (e === 1 ? rk : undefined), getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(85), now: () => 1_700_000_000_000,
    });
    const bigCid = deriveCreatorBoundCanvasId(A1_M, 'r4-s4-big');
    for (const [kp, mem] of [[kpA1, A1_M], [kpA2, A2_M], [kpA3, A3_M]] as const) {
      let seq = 1;
      for (const pad of [7_000, 1_000, 10]) {
        for (; seq <= 300; seq++) {
          const nId = deriveCreatorBoundObjectId(mem, `a-${seq}`);
          try {
            await s4Eng.acceptRecord(await craft(kp, mem, bigCid, seq, seq, [
              { t: 'new', id: nId, salt: `a-${seq}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: seq, y: 0, set: { junk: 'x'.repeat(pad) } },
            ]), lookupBefore);
          } catch { seq++; break; }
        }
      }
    }
    for (let s = 1; s <= 5; s++) {
      const nId = deriveCreatorBoundObjectId(H_M, `h4-${s}`);
      await expect(s4Eng.acceptRecord(await craft(kpH, H_M, bigCid, s, s, [
        { t: 'new', id: nId, salt: `h4-${s}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: s, y: 0 },
      ]), lookupBefore)).resolves.toMatchObject({ accepted: true });
    }
  });

  test('R5-S1 & R5-S3: disk-backed unfolded quarantine (>1 MiB, >15 min slow sync, restart) and per-agent pool fair share', async () => {
    const {
      CanvasRoomEngine,
      canvasQuarantinePrefix,
      deriveCreatorBoundCanvasId,
      deriveCreatorBoundObjectId,
      sealCanvasRecord,
      CANVAS_PROTOCOL_VERSION,
      CANVAS_REVOCATION_QUARANTINE_TTL_MS,
    } = await import('./index');
    const {
      VfsObjKind,
      computeRevocationPrefixCidDigest,
    } = await import('../vfs/index');

    const [kpH, kpNew, kpA1, kpA2] = await Promise.all([
      generateKeyPair(),
      generateKeyPair(),
      generateKeyPair(),
      generateKeyPair(),
    ]);
    const H_M = '51000000-0000-4000-8000-000000000001';
    const N_M = '51000000-0000-4000-8000-000000000002';
    const A1_M = '51000000-0000-4000-8000-000000000003';
    const A2_M = '51000000-0000-4000-8000-000000000004';
    const rk = makeRuntimeSealKey(91);

    const lookupBefore: VfsSignerLookup = async (devId) => {
      if (devId === kpH.id) return { deviceId: kpH.id, memberId: H_M, role: 'human', signPublicKey: kpH.publicKey };
      if (devId === kpNew.id) return { deviceId: kpNew.id, memberId: N_M, role: 'human', signPublicKey: kpNew.publicKey };
      if (devId === kpA1.id) return { deviceId: kpA1.id, memberId: A1_M, role: 'agent', signPublicKey: kpA1.publicKey };
      if (devId === kpA2.id) return { deviceId: kpA2.id, memberId: A2_M, role: 'agent', signPublicKey: kpA2.publicKey };
      return undefined;
    };
    const lookupRevokedH: VfsSignerLookup = async (devId) => {
      if (devId === kpH.id) return { deviceId: kpH.id, memberId: H_M, role: 'human', signPublicKey: kpH.publicKey, revoked: true };
      return lookupBefore(devId);
    };

    const craftNote = async (
      kp: typeof kpH,
      mem: string,
      cidCanvas: string,
      seq: number,
      salt: string,
      textLen: number,
    ): Promise<CanvasRecordPacket> => {
      const nId = deriveCreatorBoundObjectId(mem, salt);
      const opId = `${String(seq).padStart(8, '0')}-0000-4000-8000-000000000051`;
      const sealed = await sealCanvasRecord({
        roomKey: rk,
        body: {
          kind: 'canvas-op',
          v: CANVAS_PROTOCOL_VERSION,
          roomId: ROOM_ID,
          epoch: 1,
          canvasId: cidCanvas,
          opId,
          deviceId: kp.id,
          memberId: mem,
          seq,
          lamport: seq,
          at: 1_700_000_000_000 + seq,
          gesture: opId,
          subs: [
            {
              t: 'new',
              id: nId,
              salt,
              type: 'note',
              parent: CANVAS_ROOT_PARENT_ID,
              z: 'V',
              x: seq * 10,
              y: 0,
              ...(textLen > 0 ? { set: { text: 'a'.repeat(textLen) } } : {}),
            },
          ],
        },
        sign: kp.sign,
      });
      return {
        kind: 'canvas-record',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: ROOM_ID,
        epoch: 1,
        objKind: VfsObjKind.CanvasRecord,
        canvasId: cidCanvas,
        deviceId: kp.id,
        seq,
        opId,
        cid: sealed.cid,
        env: base64(sealed.bytes.slice().buffer),
      };
    };

    // R5-S1 (a) + (c): >1 MiB digest prefix (140 x 6,000-char notes) verifies & folds 140/140 across a mid-quarantine restart,
    // leaving ZERO leftover `cvq:` quarantine keys in KV after promotion.
    const bigCanvasId = deriveCreatorBoundCanvasId(H_M, 'r5-s1-big');
    const bigRecords: CanvasRecordPacket[] = [];
    for (let s = 1; s <= 140; s++) {
      bigRecords.push(await craftNote(kpH, H_M, bigCanvasId, s, `r5-big-${s}`, 6_000));
    }
    const bigDigest = await computeRevocationPrefixCidDigest(bigRecords.map((r) => r.cid));
    const bigCutoff: VfsRevocationCutoffRecord = {
      epoch: 2,
      seq: 140,
      lamport: 140,
      contiguousCidDigest: bigDigest,
    };

    const bigStore = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 64 * 1024 * 1024 });
    const sealKeyBig = makeRuntimeSealKey(92);
    let nowBig = 1_700_000_000_000;
    const engPhase1 = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: bigStore,
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 2,
      getRevocationCutoff: (d) => (d === kpH.id ? bigCutoff : undefined),
      deviceSealKey: sealKeyBig,
      now: () => nowBig,
    });
    // Deliver first 100 records (> 800 KB) into disk-backed `cvq:` quarantine, then reopen engine.
    for (let i = 0; i < 100; i++) {
      nowBig += 1_000;
      const res = await engPhase1.acceptRecord(bigRecords[i]!, lookupRevokedH);
      expect(res.pending).toBe(true);
    }
    expect((await bigStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 200 })).length).toBe(100);

    const engPhase2 = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: bigStore,
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 2,
      getRevocationCutoff: (d) => (d === kpH.id ? bigCutoff : undefined),
      deviceSealKey: sealKeyBig,
      now: () => nowBig,
    });
    for (let i = 100; i < 140; i++) {
      nowBig += 1_000;
      const res = await engPhase2.acceptRecord(bigRecords[i]!, lookupRevokedH);
      if (i < 139) expect(res.pending).toBe(true);
      else expect(res.accepted).toBe(true);
    }
    expect((await engPhase2.getCanvasState(bigCanvasId, lookupRevokedH)).objects.size).toBe(140);
    expect((await bigStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 200 })).length).toBe(0);

    // R5-S1 (b): Slow-relay prefix spanning >16 min (200 records at 1 record / 5 s = 1,000 s > 15 min) verifies 200/200
    // because TTL is idle-only (5 s < 5 min), while an idle stall > 5 min clears `cvq:` cleanly.
    const slowCanvasId = deriveCreatorBoundCanvasId(H_M, 'r5-s1-slow');
    const slowRecords: CanvasRecordPacket[] = [];
    for (let s = 1; s <= 200; s++) {
      slowRecords.push(await craftNote(kpH, H_M, slowCanvasId, s, `r5-slow-${s}`, 0));
    }
    const slowDigest = await computeRevocationPrefixCidDigest(slowRecords.map((r) => r.cid));
    const slowCutoff: VfsRevocationCutoffRecord = {
      epoch: 2,
      seq: 200,
      lamport: 200,
      contiguousCidDigest: slowDigest,
    };
    let nowSlow = 1_700_000_000_000;
    const slowStore = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 16 * 1024 * 1024 });
    const slowEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: slowStore,
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 2,
      getRevocationCutoff: (d) => (d === kpH.id ? slowCutoff : undefined),
      deviceSealKey: makeRuntimeSealKey(93),
      now: () => nowSlow,
    });
    // First stage 20 records then stall past the 5-min idle TTL -> `cvq:` must be pruned on next activity.
    for (let i = 0; i < 20; i++) {
      await slowEng.acceptRecord(slowRecords[i]!, lookupRevokedH);
    }
    expect((await slowStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 50 })).length).toBe(20);
    nowSlow += CANVAS_REVOCATION_QUARANTINE_TTL_MS + 1_000;
    // Now deliver all 200 records at 5 s per record (total 1,000 s = 16.7 min > 15 min) -> must verify & fold 200/200!
    for (let i = 0; i < 200; i++) {
      nowSlow += 5_000;
      const res = await slowEng.acceptRecord(slowRecords[i]!, lookupRevokedH);
      if (i < 199) expect(res.pending).toBe(true);
      else expect(res.accepted).toBe(true);
    }
    expect((await slowEng.getCanvasState(slowCanvasId, lookupRevokedH)).objects.size).toBe(200);
    expect((await slowStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 50 })).length).toBe(0);

    // R5-S3: Fair per-agent share inside the 50% combined agent pool on a 2 MiB store (1 MiB canvas share):
    // 1) A rogue agent hitting its cap leaves an honest second agent >= floor(roomShare / 6) - 16 KiB AND humans keep full 50% headroom.
    // 2) A lone honest agent on a fresh device still stores 40/40 x 6,000-char notes cleanly.
    const hotKvMaxBytes = 2 * 1024 * 1024;
    const roomShare = Math.floor(hotKvMaxBytes * 0.5);
    const fairStore = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes });
    const fairEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: fairStore,
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(94),
      now: () => 1_700_000_000_000,
    });
    const fairCanvasId = deriveCreatorBoundCanvasId(A1_M, 'r5-s3-fair');
    let rogueCount = 0;
    for (let s = 1; s <= 80; s++) {
      try {
        await fairEng.acceptRecord(await craftNote(kpA1, A1_M, fairCanvasId, s, `rogue-${s}`, 6_000), lookupBefore);
        rogueCount++;
      } catch {
        break;
      }
    }
    let honestCount = 0;
    let honestBytes = 0;
    for (let s = 1; s <= 80; s++) {
      try {
        const rec = await craftNote(kpA2, A2_M, fairCanvasId, s, `honest-${s}`, 6_000);
        await fairEng.acceptRecord(rec, lookupBefore);
        honestCount++;
        honestBytes += rec.env.length;
      } catch {
        break;
      }
    }
    expect(rogueCount).toBeGreaterThan(0);
    expect(honestCount).toBeGreaterThanOrEqual(20);
    expect(honestBytes).toBeGreaterThanOrEqual(Math.floor(roomShare / 6) - 16 * 1024);
    for (let s = 1; s <= 20; s++) {
      await expect(
        fairEng.acceptRecord(await craftNote(kpH, H_M, fairCanvasId, s, `human-${s}`, 6_000), lookupBefore),
      ).resolves.toMatchObject({ accepted: true });
    }

    // Lone honest agent in a 1-agent room (`getAdmittedAgentCount: () => 1`) on a fresh 2 MiB store stores 40/40 x 6,000-char notes cleanly.
    const soloEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes }),
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 1,
      getAdmittedAgentCount: () => 1,
      deviceSealKey: makeRuntimeSealKey(95),
      now: () => 1_700_000_000_000,
    });
    for (let s = 1; s <= 40; s++) {
      await expect(
        soloEng.acceptRecord(await craftNote(kpA1, A1_M, fairCanvasId, s, `solo-${s}`, 6_000), lookupBefore),
      ).resolves.toMatchObject({ accepted: true });
    }

    // PR #315 S2: Two rogue agents filling to cap still leave a 3rd honest agent its full 1/3 share of the 50% agent pool.
    const kpA3 = await generateKeyPair();
    const A3_M = '51000000-0000-4000-8000-000000000005';
    const lookup3Agents: VfsSignerLookup = async (devId) => {
      if (devId === kpA3.id) return { deviceId: kpA3.id, memberId: A3_M, role: 'agent', signPublicKey: kpA3.publicKey };
      return lookupBefore(devId);
    };
    const squeezeEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes }),
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(98),
      now: () => 1_700_000_000_000,
    });
    const agentPool = Math.floor(roomShare * 0.5);
    const fillAgent = async (kp: typeof kpA1, mem: string, tag: string) => {
      let bytes = 0;
      for (let s = 1; s <= 80; s++) {
        try {
          const rec = await craftNote(kp, mem, fairCanvasId, s, `${tag}-${s}`, 6_000);
          await squeezeEng.acceptRecord(rec, lookup3Agents);
          bytes += rec.env.length;
        } catch {
          break;
        }
      }
      return bytes;
    };
    await fillAgent(kpA1, A1_M, 's2-r1');
    await fillAgent(kpA2, A2_M, 's2-r2');
    const a3Bytes = await fillAgent(kpA3, A3_M, 's2-honest3');
    expect(a3Bytes).toBeGreaterThanOrEqual(Math.floor(agentPool / 3) - 16 * 1024);

    // PR #315 Nit 1 & Nit 2: Corrupt `cvq:` row is deleted on open (0 orphaned bytes), and persisted `stagedAt`
    // honors the 5-min idle TTL across restarts (4 min + restart + 4 min = expired!).
    const nitStore = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 16 * 1024 * 1024 });
    const corruptQKey = `${canvasQuarantinePrefix(ROOM_ID, kpH.id)}000000000001:deadbeef`;
    await nitStore.kvPut(corruptQKey, new Uint8Array([1, 2, 3, 4, 5]));
    let nitClock = 1_700_000_000_000;
    const nitSealKey = makeRuntimeSealKey(99);
    const nitEng1 = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: nitStore,
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 2,
      getRevocationCutoff: (d) => (d === kpH.id ? slowCutoff : undefined),
      deviceSealKey: nitSealKey,
      now: () => nitClock,
    });
    expect(await nitStore.kvGet(corruptQKey)).toBeUndefined();
    expect((nitEng1 as unknown as { canvasKvBytes: number }).canvasKvBytes).toBe(0);
    for (let i = 0; i < 10; i++) {
      await nitEng1.acceptRecord(slowRecords[i]!, lookupRevokedH);
    }
    expect((await nitStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 50 })).length).toBe(10);
    nitClock += 4 * 60_000;
    const nitEng2 = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: nitStore,
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 2,
      getRevocationCutoff: (d) => (d === kpH.id ? slowCutoff : undefined),
      deviceSealKey: nitSealKey,
      now: () => nitClock,
    });
    // Still within 5 min idle right after restart at 4 min:
    expect((await nitStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 50 })).length).toBe(10);
    // 2 more min (6 min total idle > 5 min TTL): must expire without being reset by restart!
    nitClock += 2 * 60_000;
    await nitEng2.buildHave();
    expect((await nitStore.kvScanPrefix(canvasQuarantinePrefix(ROOM_ID, kpH.id), { limit: 50 })).length).toBe(0);

    // End-to-end P2P CanvasRoomEngine.updateObject({ text }) on non-empty note/text/shape/connector (fold.ts causal parents fix).
    const peerA = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: H_M,
      selfDeviceId: kpH.id,
      selfRole: 'human',
      sign: kpH.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(96),
      now: () => 1_700_000_000_000,
    });
    const peerB = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: N_M,
      selfDeviceId: kpNew.id,
      selfRole: 'human',
      sign: kpNew.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(97),
      now: () => 1_700_000_000_000,
    });
    const created = await peerA.createCanvas({ title: 'Text Edit Test', requestId: 'req-text-edit-create' });
    const noteRes = await peerA.addObject({
      canvasId: created.canvasId,
      requestId: 'req-text-edit-add-1',
      kind: 'note',
      text: 'Original note text',
      at: [10, 10],
    });
    const shapeRes = await peerA.addObject({
      canvasId: created.canvasId,
      requestId: 'req-text-edit-add-2',
      kind: 'shape',
      shape: 'rect',
      text: 'Original shape label',
      at: [260, 10],
    });
    const noteId = noteRes.createdIds[0]!;
    const shapeId = shapeRes.createdIds[0]!;
    const conn = await peerA.connectObjects({
      canvasId: created.canvasId,
      fromId: noteId,
      toId: shapeId,
      label: 'Initial edge',
      requestId: 'req-text-edit-conn',
    });
    const connId = conn.createdIds[0]!;

    await peerA.updateObject({ canvasId: created.canvasId, objectId: noteId, text: 'Edited note text', requestId: 'req-edit-1' });
    await peerA.updateObject({ canvasId: created.canvasId, objectId: noteId, text: 'Edited note text v2', requestId: 'req-edit-2' });
    await peerA.updateObject({ canvasId: created.canvasId, objectId: shapeId, text: 'Edited shape label', requestId: 'req-edit-3' });
    await peerA.updateObject({ canvasId: created.canvasId, objectId: connId, text: 'Edited edge', requestId: 'req-edit-4' });

    const stateA = await peerA.getCanvasState(created.canvasId, lookupBefore);
    expect(stateA.objects.get(noteId)!.text).toBe('Edited note text v2');
    expect(stateA.objects.get(shapeId)!.text).toBe('Edited shape label');
    expect(stateA.objects.get(connId)!.text).toBe('Edited edge');
    expect(stateA.skippedSubOps).toHaveLength(0);

    // Sync to Peer B via canvas-have / canvas-ops and verify byte-identical convergence!
    const haveB = await peerB.buildHave({ canvasId: created.canvasId });
    const pageA = await peerA.handleHave(haveB);
    expect(pageA).not.toBeNull();
    await peerB.acceptOps(pageA!, lookupBefore);
    const stateB = await peerB.getCanvasState(created.canvasId, lookupBefore);
    expect(stateB.objects.get(noteId)!.text).toBe('Edited note text v2');
    expect(stateB.objects.get(shapeId)!.text).toBe('Edited shape label');
    expect(stateB.objects.get(connId)!.text).toBe('Edited edge');
    expect(computeCanvasStateHash(stateB)).toBe(computeCanvasStateHash(stateA));

    // PR #315 S1: Cross-canvas +10,000 Lamport jump must NEVER cause the next honest text edit or new note on an idle canvas to be skipped!
    const roomLamportBefore = (peerA as unknown as { lamport: number }).lamport;
    const otherCanvasId = deriveCreatorBoundCanvasId(A1_M, 's1-jump-other');
    const bumpObjId = deriveCreatorBoundObjectId(A1_M, 's1-jump-node');
    const bumpOpId = '00000099-0000-4000-8000-000000000051';
    const bumpSealed = await sealCanvasRecord({
      roomKey: rk,
      body: {
        kind: 'canvas-op',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: ROOM_ID,
        epoch: 1,
        canvasId: otherCanvasId,
        opId: bumpOpId,
        deviceId: kpA1.id,
        memberId: A1_M,
        seq: 1,
        lamport: roomLamportBefore + 10_000,
        at: 1_700_000_000_999,
        gesture: bumpOpId,
        subs: [{ t: 'new', id: bumpObjId, salt: 's1-jump-node', type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 }],
      },
      sign: kpA1.sign,
    });
    await expect(
      peerA.acceptRecord(
        {
          kind: 'canvas-record',
          v: CANVAS_PROTOCOL_VERSION,
          roomId: ROOM_ID,
          epoch: 1,
          objKind: VfsObjKind.CanvasRecord,
          canvasId: otherCanvasId,
          deviceId: kpA1.id,
          seq: 1,
          opId: bumpOpId,
          cid: bumpSealed.cid,
          env: base64(bumpSealed.bytes.slice().buffer),
        },
        lookupBefore,
      ),
    ).resolves.toMatchObject({ accepted: true });
    await peerA.updateObject({ canvasId: created.canvasId, objectId: noteId, text: 'Edited after +10k jump', requestId: 'req-after-jump-1' });
    const postJumpAdded = await peerA.addObject({
      canvasId: created.canvasId,
      requestId: 'req-after-jump-2',
      kind: 'note',
      text: 'Added after +10k jump',
      at: [400, 10],
    });
    const stateAfterJump = await peerA.getCanvasState(created.canvasId, lookupBefore);
    expect(stateAfterJump.skippedSubOps).toHaveLength(0);
    expect(stateAfterJump.objects.get(noteId)!.text).toBe('Edited after +10k jump');
    expect(stateAfterJump.objects.get(postJumpAdded.createdIds[0]!)!.text).toBe('Added after +10k jump');
  });

  test('PR #318 follow-ups: openBridgeVfsRuntime wires getAdmittedAgentCount (4-agent fairness) and addObject/updateObject surface text-limit & text-invalid errors cleanly', async () => {
    const {
      CanvasRoomEngine,
      CANVAS_MAX_NOTE_TEXT_BYTES,
      CANVAS_MAX_TEXT_BYTES_PER_CANVAS,
      CANVAS_PROTOCOL_VERSION,
      deriveCreatorBoundCanvasId,
      deriveCreatorBoundObjectId,
      sealCanvasRecord,
    } = await import('./index');
    const { VfsObjKind } = await import('../vfs/index');

    // 1. Bridge runtime wires `getAdmittedAgentCount` into `CanvasRoomEngine` so 4 admitted agents
    //    each get 1/4 of the 50% agent pool (3 colluders cannot squeeze a 4th honest agent!).
    const [kpHost, kp1, kp2, kp3, kp4] = await Promise.all([
      generateKeyPair(),
      generateKeyPair(),
      generateKeyPair(),
      generateKeyPair(),
      generateKeyPair(),
    ]);
    const encHost = await generateEncKeyPair(false);
    const encHostPub = await exportRawPublicKey(encHost.publicKey);
    const encHostSig = await signEncBinding(kpHost.sign, { room: ROOM_ID, deviceId: kpHost.id, enc: encHostPub, encVersion: 1 });
    const mkAgentDev = async (kp: typeof kp1, memberId: string) => {
      const enc = await generateEncKeyPair(false);
      const encPub = await exportRawPublicKey(enc.publicKey);
      const encSig = await signEncBinding(kp.sign, { room: ROOM_ID, deviceId: kp.id, enc: encPub, encVersion: 1 });
      const cap = await signDeviceCapability(kp.sign, { room: ROOM_ID, deviceId: kp.id, enc: encPub, encVersion: 1, at: 1 });
      return { id: kp.id, memberId, role: 'agent' as const, sign: kp.publicKey, enc: encPub, encVersion: 1, encSig, cap };
    };
    const M_H = '61000000-0000-4000-8000-000000000000';
    const M_1 = '61000000-0000-4000-8000-000000000001';
    const M_2 = '61000000-0000-4000-8000-000000000002';
    const M_3 = '61000000-0000-4000-8000-000000000003';
    const M_4 = '61000000-0000-4000-8000-000000000004';
    const agentDevs = await Promise.all([
      mkAgentDev(kp1, M_1),
      mkAgentDev(kp2, M_2),
      mkAgentDev(kp3, M_3),
      mkAgentDev(kp4, M_4),
    ]);

    const hotKvMaxBytes = 2 * 1024 * 1024;
    let admittedCount = 4;
    const rt = await openBridgeVfsRuntime({
      roomId: ROOM_ID,
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      selfEncPrivateKey: encHost.privateKey,
      selfEncVersion: 1,
      sign: kpHost.sign,
      deviceSealKey: makeRuntimeSealKey(101),
      isHost: true,
      useMemoryOnly: true,
      quotas: { hotKvMaxBytes, coldCasMaxBytes: 8 * 1024 * 1024 },
      canvasEnabled: true,
      getAdmittedAgentCount: () => admittedCount,
    });
    try {
      const roster = await signRoster(
        {
          v: 1,
          room: ROOM_ID,
          version: 1,
          prev: '',
          host: kpHost.id,
          at: 1_700_000_000_000,
          devices: [
            { id: kpHost.id, memberId: M_H, role: 'human', sign: kpHost.publicKey, enc: encHostPub, encVersion: 1, encSig: encHostSig },
            ...agentDevs,
          ],
          removed: [],
        },
        kpHost.sign,
      );
      await rt.engine.bootstrapEpoch1(roster);
      expect(rt.canvasEngine).toBeDefined();
      const canvasEng = rt.canvasEngine!;
      const pool = Math.floor(Math.floor(hotKvMaxBytes * 0.5) * 0.5); // 524,288 B
      // With 4 admitted agents and 0 active yet, effective slots = min(4, 1 + 2) = 3 (not pre-fragmenting on idle agents).
      expect((canvasEng as unknown as { canvasPerAgentMaxBytes: number }).canvasPerAgentMaxBytes).toBe(Math.floor(pool / 3));

      const lookup4: VfsSignerLookup = (id) => {
        if (id === kpHost.id) return { deviceId: id, memberId: M_H, role: 'human', signPublicKey: kpHost.publicKey };
        if (id === kp1.id) return { deviceId: id, memberId: M_1, role: 'agent', signPublicKey: kp1.publicKey };
        if (id === kp2.id) return { deviceId: id, memberId: M_2, role: 'agent', signPublicKey: kp2.publicKey };
        if (id === kp3.id) return { deviceId: id, memberId: M_3, role: 'agent', signPublicKey: kp3.publicKey };
        if (id === kp4.id) return { deviceId: id, memberId: M_4, role: 'agent', signPublicKey: kp4.publicKey };
        return undefined;
      };
      const cid4 = deriveCreatorBoundCanvasId(M_1, 'bridge-4-agents');
      const writeOneBridgeRecord = async (kp: typeof kp1, mem: string, tag: string, s: number) => {
        const nId = deriveCreatorBoundObjectId(mem, `${tag}-${s}`);
        const opId = `${String(s).padStart(8, '0')}-0000-4000-8000-000000000061`;
        const sealed = await sealCanvasRecord({
          body: {
            kind: 'canvas-op',
            v: CANVAS_PROTOCOL_VERSION,
            roomId: ROOM_ID,
            epoch: 1,
            canvasId: cid4,
            opId,
            deviceId: kp.id,
            memberId: mem,
            seq: s,
            lamport: s,
            at: 1_700_000_000_000 + s,
            gesture: opId,
            subs: [
              { t: 'new', id: nId, salt: `${tag}-${s}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: s, y: 0 },
              { t: 'text', id: nId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'y'.repeat(6_000) }] },
            ],
          },
          sign: kp.sign,
          sealEnvelope: (p) => rt.engine.sealCanvasEnvelope(p),
        });
        await canvasEng.acceptRecord(
          {
            kind: 'canvas-record',
            v: CANVAS_PROTOCOL_VERSION,
            roomId: ROOM_ID,
            epoch: 1,
            objKind: VfsObjKind.CanvasRecord,
            canvasId: cid4,
            deviceId: kp.id,
            seq: s,
            opId,
            cid: sealed.cid,
            env: sealed.envB64,
          },
          lookup4,
        );
      };
      // All 4 admitted agents active concurrently -> each gets an exact 1/4 share of the 50% agent pool!
      await writeOneBridgeRecord(kp1, M_1, 'a1', 1);
      await writeOneBridgeRecord(kp2, M_2, 'a2', 1);
      await writeOneBridgeRecord(kp3, M_3, 'a3', 1);
      await writeOneBridgeRecord(kp4, M_4, 'a4', 1);
      expect((canvasEng as unknown as { canvasPerAgentMaxBytes: number }).canvasPerAgentMaxBytes).toBe(Math.floor(pool / 4));
      for (const [kp, mem, tag] of [[kp1, M_1, 'a1'], [kp2, M_2, 'a2'], [kp3, M_3, 'a3'], [kp4, M_4, 'a4']] as const) {
        for (let s = 2; s <= 50; s++) {
          try { await writeOneBridgeRecord(kp, mem, tag, s); } catch { break; }
        }
      }
      const byAgent = (canvasEng as unknown as { canvasKvBytesByAgent: Map<string, number> }).canvasKvBytesByAgent;
      const a4KvBytes = byAgent.get(M_4) ?? 0;
      expect(a4KvBytes).toBeGreaterThanOrEqual(Math.floor(pool / 4) - 16 * 1024);

      // Dynamic count update reflects immediately on `canvasPerAgentMaxBytes`.
      admittedCount = 1;
      // With 4 already active agents writing, `activeAgents` still bounds slots (`max(4, ...)`), while on a fresh
      // 1-admitted-agent room `canvasPerAgentMaxBytes` unlocks the full 40% single-member cap.
      expect((canvasEng as unknown as { canvasPerAgentMaxBytes: number }).canvasPerAgentMaxBytes).toBe(Math.floor(pool / 4));
    } finally {
      await rt.close();
    }

    // Launch #5a: 2 active honest agents + 8 idle admitted agents (10 admitted total) are NOT frozen at 1/10 (15 notes);
    // and 8 concurrently active agents are fairly isolated at 1/8 each!
    const rk5a = makeRuntimeSealKey(104);
    const eightAgents = await Promise.all(Array.from({ length: 8 }, () => generateKeyPair()));
    const eightMembers = eightAgents.map((_, idx) => `62000000-0000-4000-8000-00000000000${idx + 1}`);
    const lookup8: VfsSignerLookup = (id) => {
      if (id === kpHost.id) return { deviceId: id, memberId: M_H, role: 'human', signPublicKey: kpHost.publicKey };
      const idx = eightAgents.findIndex(k => k.id === id);
      if (idx >= 0) return { deviceId: id, memberId: eightMembers[idx]!, role: 'agent', signPublicKey: eightAgents[idx]!.publicKey };
      return undefined;
    };
    const idleStore = await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 4 * 1024 * 1024 });
    const idleEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: idleStore,
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      sign: kpHost.sign,
      getRoomKey: (e) => (e === 1 ? rk5a : undefined),
      getActiveEpoch: () => 1,
      getAdmittedAgentCount: () => 10, // 2 active + 8 idle admitted agents!
      deviceSealKey: makeRuntimeSealKey(105),
      now: () => 1_700_000_000_000,
    });
    const cid5a = deriveCreatorBoundCanvasId(eightMembers[0]!, 'idle-admitted-test');
    const craft6k = async (kp: typeof kp1, mem: string, cidCanvas: string, s: number, tag: string) => {
      const nId = deriveCreatorBoundObjectId(mem, `${tag}-${s}`);
      const opId = `${String(s).padStart(8, '0')}-0000-4000-8000-000000000063`;
      const sealed = await sealCanvasRecord({
        roomKey: rk5a,
        body: {
          kind: 'canvas-op',
          v: CANVAS_PROTOCOL_VERSION,
          roomId: ROOM_ID,
          epoch: 1,
          canvasId: cidCanvas,
          opId,
          deviceId: kp.id,
          memberId: mem,
          seq: s,
          lamport: s,
          at: 1_700_000_000_000 + s,
          gesture: opId,
          subs: [
            { t: 'new', id: nId, salt: `${tag}-${s}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: s, y: 0 },
            { t: 'text', id: nId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'y'.repeat(6_000) }] },
          ],
        },
        sign: kp.sign,
      });
      return {
        kind: 'canvas-record' as const,
        v: CANVAS_PROTOCOL_VERSION,
        roomId: ROOM_ID,
        epoch: 1,
        objKind: VfsObjKind.CanvasRecord,
        canvasId: cidCanvas,
        deviceId: kp.id,
        seq: s,
        opId,
        cid: sealed.cid,
        env: sealed.envB64,
      };
    };
    let active1Notes = 0;
    for (let s = 1; s <= 60; s++) {
      try { await idleEng.acceptRecord(await craft6k(eightAgents[0]!, eightMembers[0]!, cid5a, s, 'act1'), lookup8); active1Notes++; } catch { break; }
    }
    let active2Notes = 0;
    for (let s = 1; s <= 60; s++) {
      try { await idleEng.acceptRecord(await craft6k(eightAgents[1]!, eightMembers[1]!, cid5a, s, 'act2'), lookup8); active2Notes++; } catch { break; }
    }
    // On a 4 MiB store (1 MiB agent pool), 1/10 would freeze each agent at ~13 notes; with active-agent slots (3 & 4),
    // the 2 active honest agents store >30 notes each instead of being starved by 8 idle admitted peers!
    expect(active1Notes).toBeGreaterThanOrEqual(35);
    expect(active2Notes).toBeGreaterThanOrEqual(28);

    // 8 concurrently active agents on a 4 MiB store (1 MiB agent pool -> 128 KiB each) stay fairly isolated at 1/8!
    const active8Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 4 * 1024 * 1024 }),
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      sign: kpHost.sign,
      getRoomKey: (e) => (e === 1 ? rk5a : undefined),
      getActiveEpoch: () => 1,
      getAdmittedAgentCount: () => 8,
      deviceSealKey: makeRuntimeSealKey(106),
      now: () => 1_700_000_000_000,
    });
    for (let i = 0; i < 8; i++) {
      await active8Eng.acceptRecord(await craft6k(eightAgents[i]!, eightMembers[i]!, cid5a, 1, `a8-${i}`), lookup8);
    }
    for (let i = 0; i < 8; i++) {
      for (let s = 2; s <= 30; s++) {
        try { await active8Eng.acceptRecord(await craft6k(eightAgents[i]!, eightMembers[i]!, cid5a, s, `a8-${i}`), lookup8); } catch { break; }
      }
    }
    const pool4m = Math.floor(Math.floor(4 * 1024 * 1024 * 0.5) * 0.5); // 1,048,576 B
    const byAgent8 = (active8Eng as unknown as { canvasKvBytesByAgent: Map<string, number> }).canvasKvBytesByAgent;
    for (let i = 0; i < 8; i++) {
      const b = byAgent8.get(eightMembers[i]!) ?? 0;
      expect(b).toBeLessThanOrEqual(Math.floor(pool4m / 8));
      expect(b).toBeGreaterThanOrEqual(Math.floor(pool4m / 8) - 16 * 1024);
    }

    // 2. Surfacing text-limit & text-invalid errors cleanly in addObject / updateObject (never silently creating empty notes!).
    const rk = makeRuntimeSealKey(102);
    const lookupHost: VfsSignerLookup = (id) =>
      id === kpHost.id ? { deviceId: id, memberId: M_H, role: 'human', signPublicKey: kpHost.publicKey } : undefined;
    const textEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 64 * 1024 * 1024 }),
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      sign: kpHost.sign,
      getRoomKey: (e) => (e === 1 ? rk : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(103),
      now: () => 1_700_000_000_000,
    });
    const { canvasId: capCanvas } = await textEng.createCanvas({ title: 'Text Budget Test', requestId: 'tb-create' });

    // Invalid scalar (NUL byte) rejected before write, creating 0 objects:
    await expect(
      textEng.addObject({ canvasId: capCanvas, kind: 'note', text: 'bad\0text', requestId: 'tb-nul' }),
    ).rejects.toMatchObject({ code: 'CANVAS_INVALID_REQUEST' });
    // Per-object > 8 KiB rejected before write, creating 0 objects:
    await expect(
      textEng.addObject({ canvasId: capCanvas, kind: 'note', text: 'z'.repeat(CANVAS_MAX_NOTE_TEXT_BYTES + 1), requestId: 'tb-per-obj' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    expect((await textEng.getCanvasState(capCanvas, lookupHost)).objects.size).toBe(0);

    // Fill right up to the 2 MiB per-canvas text budget (262 x 8,000 B = 2,096,000 B; 1,152 B headroom left)
    // by seeding signed records on a fresh unopened canvas so hydration folds once in O(N) instead of 262 refolds!
    const chunk8k = 't'.repeat(8_000);
    const fillCount = Math.floor(CANVAS_MAX_TEXT_BYTES_PER_CANVAS / 8_000);
    const capCanvas2 = deriveCreatorBoundCanvasId(M_H, 'tb-cap-2m');
    let lastNoteId = '';
    for (let i = 1; i <= fillCount; i++) {
      const nId = deriveCreatorBoundObjectId(M_H, `tb-seed-${i}`);
      lastNoteId = nId;
      const opId = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000062`;
      const seq = 10 + i;
      const sealed = await sealCanvasRecord({
        roomKey: rk,
        body: {
          kind: 'canvas-op',
          v: CANVAS_PROTOCOL_VERSION,
          roomId: ROOM_ID,
          epoch: 1,
          canvasId: capCanvas2,
          opId,
          deviceId: kpHost.id,
          memberId: M_H,
          seq,
          lamport: seq,
          at: 1_700_000_000_000 + seq,
          gesture: opId,
          subs: [
            { t: 'new', id: nId, salt: `tb-seed-${i}`, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: i * 10, y: 0 },
            { t: 'text', id: nId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: chunk8k }] },
          ],
        },
        sign: kpHost.sign,
      });
      await textEng.acceptRecord(
        {
          kind: 'canvas-record',
          v: CANVAS_PROTOCOL_VERSION,
          roomId: ROOM_ID,
          epoch: 1,
          objKind: VfsObjKind.CanvasRecord,
          canvasId: capCanvas2,
          deviceId: kpHost.id,
          seq,
          opId,
          cid: sealed.cid,
          env: sealed.envB64,
        },
        lookupHost,
      );
    }
    const countBeforeOverflow = (await textEng.getCanvasState(capCanvas2, lookupHost)).objects.size;
    expect(countBeforeOverflow).toBe(fillCount);

    // Adding an 8,000-char note past the 2 MiB budget MUST throw CANVAS_LIMIT_EXCEEDED and NOT create an empty note!
    await expect(
      textEng.addObject({ canvasId: capCanvas2, kind: 'note', text: chunk8k, at: [0, 500], requestId: 'tb-overflow-add' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    expect((await textEng.getCanvasState(capCanvas2, lookupHost)).objects.size).toBe(countBeforeOverflow);

    // Annotating with 8,000 chars past the 2 MiB budget MUST also throw CANVAS_LIMIT_EXCEEDED without creating orphan note/connector!
    await expect(
      textEng.annotateObject({ canvasId: capCanvas2, objectId: lastNoteId, text: chunk8k, requestId: 'tb-overflow-ann' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    expect((await textEng.getCanvasState(capCanvas2, lookupHost)).objects.size).toBe(countBeforeOverflow);

    // Shrinking an existing note's text while at 2 MiB MUST still succeed cleanly, and growing back past 2 MiB must fail cleanly!
    await textEng.updateObject({ canvasId: capCanvas2, objectId: lastNoteId, text: 'short', requestId: 'tb-shrink' });
    expect((await textEng.getCanvasState(capCanvas2, lookupHost)).objects.get(lastNoteId)!.text).toBe('short');
    // Now add a 6,000-char note (fits in the freed 7,995 B), leaving ~3,147 B headroom; trying to expand `lastNoteId` back to 8,000 B fails cleanly!
    await textEng.addObject({ canvasId: capCanvas2, kind: 'note', text: 'm'.repeat(6_000), at: [0, 600], requestId: 'tb-fit-6k' });
    await expect(
      textEng.updateObject({ canvasId: capCanvas2, objectId: lastNoteId, text: chunk8k, requestId: 'tb-overflow-upd' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    expect((await textEng.getCanvasState(capCanvas2, lookupHost)).objects.get(lastNoteId)!.text).toBe('short');

    // Launch #5b: Connector labels validated against connector limit (200 chars / 800 UTF-8 bytes), NOT 2 KiB shape limit!
    const nA = (await textEng.addObject({ canvasId: capCanvas, kind: 'note', text: 'Node A', at: [0, 0], requestId: 'conn-a' })).createdIds[0]!;
    const nB = (await textEng.addObject({ canvasId: capCanvas, kind: 'note', text: 'Node B', at: [300, 0], requestId: 'conn-b' })).createdIds[0]!;
    // 1,000-char and 201-char labels in connectObjects MUST reject with CANVAS_LIMIT_EXCEEDED and create 0 orphan connectors!
    await expect(
      textEng.connectObjects({ canvasId: capCanvas, fromId: nA, toId: nB, label: 'x'.repeat(1_000), requestId: 'conn-1000' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    await expect(
      textEng.connectObjects({ canvasId: capCanvas, fromId: nA, toId: nB, label: 'x'.repeat(201), requestId: 'conn-201' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    expect((await textEng.getCanvasState(capCanvas, lookupHost)).objects.size).toBe(2);

    // Valid 200-char label succeeds cleanly:
    const validLabel = 'c'.repeat(200);
    const connOk = await textEng.connectObjects({ canvasId: capCanvas, fromId: nA, toId: nB, label: validLabel, requestId: 'conn-200' });
    const connObjId = connOk.createdIds[0]!;
    expect((await textEng.getCanvasState(capCanvas, lookupHost)).objects.get(connObjId)!.text).toBe(validLabel);

    // Updating an existing connector to a 1,000-char or 201-char label MUST reject with CANVAS_LIMIT_EXCEEDED and preserve the existing label!
    await expect(
      textEng.updateObject({ canvasId: capCanvas, objectId: connObjId, text: 'y'.repeat(1_000), requestId: 'conn-upd-1000' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    await expect(
      textEng.updateObject({ canvasId: capCanvas, objectId: connObjId, text: 'y'.repeat(201), requestId: 'conn-upd-201' }),
    ).rejects.toMatchObject({ code: 'CANVAS_LIMIT_EXCEEDED' });
    expect((await textEng.getCanvasState(capCanvas, lookupHost)).objects.get(connObjId)!.text).toBe(validLabel);

    // PR #321 B1: 10 admitted agents writing sequentially MUST never lock out late-starting agents with 0 notes;
    // AND when admitted drops from 3 to 1 on a 1-active-agent room, live capacity unlocks to the full 40% cap (N7);
    // AND remote over-limit connector labels with emoji truncate cleanly without splitting UTF-16 surrogate pairs (N2).
    const tenAgents = await Promise.all(Array.from({ length: 10 }, () => generateKeyPair()));
    const tenMembers = tenAgents.map((_, idx) => `63000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`);
    const lookup10: VfsSignerLookup = (id) => {
      if (id === kpHost.id) return { deviceId: id, memberId: M_H, role: 'human', signPublicKey: kpHost.publicKey };
      const idx = tenAgents.findIndex(k => k.id === id);
      if (idx >= 0) return { deviceId: id, memberId: tenMembers[idx]!, role: 'agent', signPublicKey: tenAgents[idx]!.publicKey };
      return undefined;
    };
    const b1Eng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 2 * 1024 * 1024 }),
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      sign: kpHost.sign,
      getRoomKey: (e) => (e === 1 ? rk5a : undefined),
      getActiveEpoch: () => 1,
      getAdmittedAgentCount: () => 10,
      deviceSealKey: makeRuntimeSealKey(107),
      now: () => 1_700_000_000_000,
    });
    const b1Counts: number[] = [];
    for (let i = 0; i < 10; i++) {
      let n = 0;
      for (let s = 1; s <= 50; s++) {
        try {
          await b1Eng.acceptRecord(await craft6k(tenAgents[i]!, tenMembers[i]!, cid5a, s, `seq10-${i}`), lookup10);
          n++;
        } catch {
          break;
        }
      }
      b1Counts.push(n);
    }
    expect(b1Counts.every(n => n > 0)).toBe(true);

    // N7: Dynamic roster drop from 3 admitted -> 1 admitted on a 1-active-agent room unlocks the full 40% cap.
    let dynAdmitted = 3;
    const dynEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID, { hotKvMaxBytes: 2 * 1024 * 1024 }),
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      sign: kpHost.sign,
      getRoomKey: (e) => (e === 1 ? rk5a : undefined),
      getActiveEpoch: () => 1,
      getAdmittedAgentCount: () => dynAdmitted,
      deviceSealKey: makeRuntimeSealKey(108),
      now: () => 1_700_000_000_000,
    });
    let dynSeq = 1;
    while (dynSeq <= 60) {
      try {
        await dynEng.acceptRecord(await craft6k(tenAgents[0]!, tenMembers[0]!, cid5a, dynSeq, 'dyn'), lookup10);
        dynSeq++;
      } catch {
        break;
      }
    }
    const countAt3 = dynSeq - 1;
    dynAdmitted = 1;
    expect((dynEng as unknown as { canvasPerAgentMaxBytes: number }).canvasPerAgentMaxBytes).toBe(
      Math.floor(Math.floor(2 * 1024 * 1024 * 0.5) * 0.4),
    );
    while (dynSeq <= 60) {
      try {
        await dynEng.acceptRecord(await craft6k(tenAgents[0]!, tenMembers[0]!, cid5a, dynSeq, 'dyn'), lookup10);
        dynSeq++;
      } catch {
        break;
      }
    }
    expect(dynSeq - 1).toBeGreaterThan(countAt3);

    // N2: Remote connector label `a` + 150 emoji truncates at 199 UTF-16 code units (zero lone high surrogates!).
    const cRemoteId = deriveCreatorBoundObjectId(tenMembers[0]!, 'conn-surrogate');
    const cRemoteOpId = '00000100-0000-4000-8000-000000000064';
    const cRemoteSealed = await sealCanvasRecord({
      roomKey: rk5a,
      body: {
        kind: 'canvas-op',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: ROOM_ID,
        epoch: 1,
        canvasId: cid5a,
        opId: cRemoteOpId,
        deviceId: tenAgents[0]!.id,
        memberId: tenMembers[0]!,
        seq: 1,
        lamport: 1,
        at: 1_700_000_000_000,
        gesture: cRemoteOpId,
        subs: [
          { t: 'new', id: cRemoteId, salt: 'conn-surrogate', type: 'connector', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 },
          { t: 'text', id: cRemoteId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: `a${'😀'.repeat(150)}` }] },
        ],
      },
      sign: tenAgents[0]!.sign,
    });
    const surrEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: await new MemoryVfsStore().openRoom(ROOM_ID),
      selfMemberId: M_H,
      selfDeviceId: kpHost.id,
      selfRole: 'human',
      sign: kpHost.sign,
      getRoomKey: (e) => (e === 1 ? rk5a : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(109),
      now: () => 1_700_000_000_000,
    });
    await surrEng.acceptRecord(
      {
        kind: 'canvas-record',
        v: CANVAS_PROTOCOL_VERSION,
        roomId: ROOM_ID,
        epoch: 1,
        objKind: VfsObjKind.CanvasRecord,
        canvasId: cid5a,
        deviceId: tenAgents[0]!.id,
        seq: 1,
        opId: cRemoteOpId,
        cid: cRemoteSealed.cid,
        env: cRemoteSealed.envB64,
      },
      lookup10,
    );
    const truncLabel = (await surrEng.getCanvasState(cid5a, lookup10)).objects.get(cRemoteId)!.text;
    expect(truncLabel.length).toBe(199);
    const lastUnit = truncLabel.charCodeAt(truncLabel.length - 1);
    expect(lastUnit < 0xd800 || lastUnit > 0xdbff).toBe(true);
  });

  test('S4: acceptOps exposes CANVAS_FULL rejection code and getQuotaStateKey stays constant until quota inputs change', async () => {
    const { CanvasRoomEngine } = await import('./index');
    const rkS4 = crypto.getRandomValues(new Uint8Array(32));
    const kpHostS4 = await generateKeyPair();
    const kpRemoteS4 = await generateKeyPair();
    const mHost = '40404040-4040-4040-8040-404040404041';
    const mRemote = '40404040-4040-4040-8040-404040404042';
    const s4Lookup: VfsSignerLookup = (devId) => {
      if (devId === kpHostS4.id) return { deviceId: devId, memberId: mHost, signPublicKey: kpHostS4.publicKey, role: 'human' };
      if (devId === kpRemoteS4.id) return { deviceId: devId, memberId: mRemote, signPublicKey: kpRemoteS4.publicKey, role: 'human' };
      return undefined;
    };

    const s4FullStore = new MemoryVfsStore();
    const s4FullRoom = await s4FullStore.openRoom(ROOM_ID, { hotKvMaxBytes: 512 * 1024 });
    const s4FullEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: s4FullRoom,
      selfMemberId: mHost,
      selfDeviceId: kpHostS4.id,
      selfRole: 'human',
      sign: kpHostS4.sign,
      getRoomKey: (e) => (e === 1 ? rkS4 : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(120),
      now: () => 1_700_000_000_000,
    });

    const s4RemoteStore = new MemoryVfsStore();
    const s4RemoteRoom = await s4RemoteStore.openRoom(ROOM_ID, { hotKvMaxBytes: 4 * 1024 * 1024 });
    const s4RemoteEng = await CanvasRoomEngine.open({
      roomId: ROOM_ID,
      store: s4RemoteRoom,
      selfMemberId: mRemote,
      selfDeviceId: kpRemoteS4.id,
      selfRole: 'human',
      sign: kpRemoteS4.sign,
      getRoomKey: (e) => (e === 1 ? rkS4 : undefined),
      getActiveEpoch: () => 1,
      deviceSealKey: makeRuntimeSealKey(121),
      now: () => 1_700_000_000_000,
    });

    const createdS4 = await s4RemoteEng.createCanvas({ title: 'S4 Full', requestId: 's4-create' });
    const cidS4 = createdS4.canvasId;
    await s4FullEng.acceptOps(
      {
        kind: 'canvas-ops',
        v: 1,
        roomId: ROOM_ID,
        deviceId: kpRemoteS4.id,
        more: false,
        records: createdS4.outbound,
      },
      s4Lookup,
    );

    const overflowRecords: CanvasRecordPacket[] = [];
    for (let i = 0; i < 60; i++) {
      const added = await s4RemoteEng.addObject({
        canvasId: cidS4,
        kind: 'note',
        text: `S4-${i}-` + 'x'.repeat(2000),
        requestId: `s4-add-${i}`,
      });
      overflowRecords.push(...added.outbound);
    }

    // Apply page by page (1 record per canvas-ops packet) until full; then retry rejected page and verify CANVAS_FULL code & constant quota key.
    let rejectedFull: Array<{ cid: string; message: string; code?: string }> = [];
    for (const rec of overflowRecords) {
      const pageRes = await s4FullEng.acceptOps(
        {
          kind: 'canvas-ops',
          v: 1,
          roomId: ROOM_ID,
          deviceId: kpRemoteS4.id,
          more: false,
          records: [rec],
        },
        s4Lookup,
      );
      if (pageRes.rejected.some((r) => r.code === 'CANVAS_FULL')) {
        rejectedFull = pageRes.rejected;
        const keyBefore = s4FullEng.getQuotaStateKey();
        const retryRes = await s4FullEng.acceptOps(
          {
            kind: 'canvas-ops',
            v: 1,
            roomId: ROOM_ID,
            deviceId: kpRemoteS4.id,
            more: false,
            records: [rec],
          },
          s4Lookup,
        );
        expect(retryRes.applied).toBe(0);
        expect(retryRes.rejected.every((r) => r.code === 'CANVAS_FULL')).toBe(true);
        expect(s4FullEng.getQuotaStateKey()).toBe(keyBefore);
        break;
      }
    }
    expect(rejectedFull.length).toBeGreaterThan(0);
    expect(rejectedFull.every((r) => r.code === 'CANVAS_FULL')).toBe(true);
  });

  test('N6: periodic idle canvas-have retries when first hello have gets no reply, pauses once peer evidence matches, and resumes on frontier change', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { PRIMARY_CHANNEL_LABEL } = await import('../pacer');
    const { isCanvasHavePacket, signCanvasLiveHello } = await import('./index');
    const { utf8Bytes } = await import('../vfs/index');
    const { answerPeerHello, fakeFingerprint, fakeSdp } = await import('../test-peer-hello');

    const home = mkdtempSync(join(tmpdir(), 'meshrooms-n6-bridge-'));
    const roomId = crypto.randomUUID();
    const hostMemberId = crypto.randomUUID();
    const peerMemberId = crypto.randomUUID();
    let fakeNow = 1_700_000_000_000;
    const abort = new AbortController();
    let loopPromise: Promise<unknown> | undefined;
    let hostRt: Awaited<ReturnType<typeof openBridgeVfsRuntime>> | undefined;

    try {
      const a1 = new BrowserAgent(home, 'http://127.0.0.1:1', roomId, { person: { identityFile: join(home, 'id-1.json') } });
      const a2 = new BrowserAgent(home, 'http://127.0.0.1:1', roomId, { person: { identityFile: join(home, 'id-2.json') } });
      const id1 = await a1.ensureIdentity();
      const id2 = await a2.ensureIdentity();
      const [hostAgent, hostId, peerAgent, peerId] = id1.id < id2.id ? [a1, id1, a2, id2] : [a2, id2, a1, id1];

      const hostEnc = await hostAgent.encBinding();
      const peerEncPair = await generateEncKeyPair(true);
      const peerEncPub = await exportRawPublicKey(peerEncPair.publicKey);
      const peerSignKey = await crypto.subtle.importKey('jwk', peerId.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      const signAsPeer = async (val: unknown) => {
        const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, peerSignKey, utf8Bytes(JSON.stringify(val)));
        return Buffer.from(sig).toString('base64');
      };
      const peerEncSig = await signEncBinding(signAsPeer, { room: roomId, deviceId: peerId.id, enc: peerEncPub, encVersion: 1 });
      const peerCap = await signDeviceCapability(signAsPeer, { room: roomId, deviceId: peerId.id, enc: peerEncPub, encVersion: 1, at: 1 });

      const signedRoster = await signRoster(
        {
          v: 1,
          room: roomId,
          version: 1,
          prev: '',
          at: fakeNow,
          host: hostId.id,
          devices: [
            { id: hostId.id, memberId: hostMemberId, role: 'human', sign: hostId.publicKey, enc: hostEnc.enc, encVersion: hostEnc.encVersion, encSig: hostEnc.encSig, cap: hostEnc.cap },
            { id: peerId.id, memberId: peerMemberId, role: 'agent', sign: peerId.publicKey, enc: peerEncPub, encVersion: 1, encSig: peerEncSig, cap: peerCap },
          ],
          removed: [],
        },
        (v) => hostAgent.sign(v),
      );

      type Sub<T> = { handlers: ((v: T) => void)[]; subscribe(fn: (v: T) => void): void; fire(v: T): void };
      const sub = <T,>(): Sub<T> => ({
        handlers: [],
        subscribe(fn) { this.handlers.push(fn); },
        fire(v) { for (const fn of [...this.handlers]) fn(v); },
      });
      type MockCh = {
        label: string; readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number;
        sent: string[]; send(data: string): void; close(): void;
        stateChanged: Sub<string>; onMessage: Sub<string>; bufferedAmountLow: Sub<void>;
      };
      let primaryCh: MockCh | undefined;
      let lastPc: { localDescription?: { sdp: string }; remoteDescription?: { type: string; sdp: string } } | undefined;
      const sentHaves: Array<ReturnType<typeof JSON.parse>> = [];
      const createPeerConnection = () => {
        const pc = {
          connectionState: 'connected',
          iceConnectionState: 'connected',
          signalingState: 'stable',
          localDescription: undefined as { type: string; sdp: string } | undefined,
          remoteDescription: undefined as { type: string; sdp: string } | undefined,
          onDataChannel: sub<MockCh>(),
          connectionStateChange: sub<string>(),
          iceConnectionStateChange: sub<string>(),
          onIceCandidate: { subscribe() { return { unSubscribe() {} }; } },
          createDataChannel(label: string) {
            const ch: MockCh = {
              label,
              readyState: 'connecting',
              bufferedAmount: 0,
              bufferedAmountLowThreshold: 0,
              sent: [],
              send(data: string) {
                this.sent.push(data);
                if (label === PRIMARY_CHANNEL_LABEL) {
                  try {
                    const parsed = JSON.parse(data);
                    if (isCanvasHavePacket(parsed, roomId)) sentHaves.push(parsed);
                  } catch { /* ignore */ }
                }
              },
              close() { this.readyState = 'closed'; },
              stateChanged: sub<string>(),
              onMessage: sub<string>(),
              bufferedAmountLow: sub<void>(),
            };
            if (label === PRIMARY_CHANNEL_LABEL) primaryCh = ch;
            return ch;
          },
          async createOffer() { return { type: 'offer', sdp: fakeSdp('n6', 'AA') }; },
          async createAnswer() { return { type: 'answer', sdp: fakeSdp('n6ans', 'AA') }; },
          async setLocalDescription(d: { type: string; sdp: string }) { pc.localDescription = d; },
          async setRemoteDescription(d: { type: string; sdp: string }) { pc.remoteDescription = d; },
          setConfiguration() {},
          async close() { pc.connectionState = 'closed'; },
        };
        lastPc = pc;
        return pc as unknown as import('werift').RTCPeerConnection;
      };

      (hostAgent as unknown as { command: (action: string) => Promise<unknown> }).command = async (action) => {
        if (action === 'status') {
          return {
            roomId,
            memberId: hostMemberId,
            ownerId: hostMemberId,
            epoch: 'e1',
            members: [
              { id: hostMemberId, name: 'Alice', role: 'human' },
              { id: peerMemberId, name: 'Bot', role: 'agent' },
            ],
            devices: [
              { id: hostId.id, memberId: hostMemberId, publicKey: hostId.publicKey, label: 'Host', admittedAt: 1, session: 's-host' },
              { id: peerId.id, memberId: peerMemberId, publicKey: peerId.publicKey, label: 'Bot', admittedAt: 1, session: 's-peer' },
            ],
            roster: signedRoster,
            settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
          };
        }
        return {};
      };

      const waitFor = async (pred: () => boolean, timeoutMs = 5_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!pred()) {
          if (Date.now() >= deadline) throw new Error('Timed out waiting for N6 condition');
          await Bun.sleep(20);
        }
      };

      let bridgeCanvasEng: import('./index').CanvasRoomEngine | undefined;
      loopPromise = runBridge(hostAgent, () => {}, {
        signal: abort.signal,
        pause: () => Bun.sleep(20),
        idlePollEvery: 1,
        gatherMs: 0,
        gatherDeadlineMs: 100,
        now: () => fakeNow,
        vfsEnabled: true,
        canvasEnabled: true,
        vfsOptions: {
          useMemoryOnly: true,
        },
        openVfsRuntime: async (opts) => {
          const rt = await openBridgeVfsRuntime(opts);
          if (rt.engine.activeEpoch < 1) await rt.engine.bootstrapEpoch1(signedRoster);
          hostRt = rt;
          bridgeCanvasEng = rt.canvasEngine;
          return rt;
        },
        createPeerConnection,
      }).catch(() => undefined);

      await waitFor(() => primaryCh !== undefined && bridgeCanvasEng !== undefined && !!lastPc?.localDescription);
      // The peer's answer is in place, the channel opens, and both devices' hellos check out (peer-hello.ts).
      const peerSdp = fakeSdp('n6peer', 'BB');
      lastPc!.remoteDescription = { type: 'answer', sdp: peerSdp };
      primaryCh!.readyState = 'open';
      primaryCh!.stateChanged.fire('open');
      await waitFor(() => primaryCh!.sent.length > 0);
      await answerPeerHello({ helloText: primaryCh!.sent[0]!, room: roomId, self: { id: peerId.id, sign: signAsPeer }, selfSession: 's-peer',
        localSdp: peerSdp, remoteSdp: lastPc!.localDescription!.sdp, send: text => primaryCh!.onMessage.fire(text) });
      await waitFor(() => primaryCh!.sent.some(t => JSON.parse(t).kind === 'peer-ready') && primaryCh!.sent.length > 2);
      await Bun.sleep(30);

      // 1. Peer sends canvas-live-hello -> host sends initial empty canvas-have, which "drops" (peer never answers).
      const peerHello = await signCanvasLiveHello(
        {
          v: 1,
          roomId,
          deviceId: peerId.id,
          peer: hostId.id,
          epoch: 1,
          schema: 1,
          caps: ['canvas', 'canvas-sync'],
          // The connection's DTLS fingerprints as the peer sees them, which the bridge checks against its own.
          fp: { local: `sha-256 ${fakeFingerprint('BB')}`, remote: `sha-256 ${fakeFingerprint('AA')}` },
          at: fakeNow,
        },
        signAsPeer,
      );
      primaryCh!.onMessage.fire(JSON.stringify(peerHello));
      await waitFor(() => sentHaves.length === 1);
      const emptyFrontier = sentHaves[0]!.frontierHash as string;

      // 2. Advance past 15s VFS_RELAY_RETRY_MS without any peer canvas-have/ops reply -> periodic loop MUST retry!
      fakeNow += 16_000;
      await waitFor(() => sentHaves.length >= 2);
      const countAfterRetry = sentHaves.length;

      // 3. Peer finally answers with matching canvas-have (handleHave returns null) -> peer is now settled at emptyFrontier!
      primaryCh!.onMessage.fire(JSON.stringify({
        kind: 'canvas-have',
        v: 1,
        roomId,
        deviceId: peerId.id,
        frontierHash: emptyFrontier,
        latestEpoch: 1,
        heads: {},
      }));
      await Bun.sleep(50);

      // 4. Advance past 15s -> idle periodic canvas-have is SKIPPED while frontier stays at emptyFrontier!
      fakeNow += 16_000;
      await Bun.sleep(1_250);
      expect(sentHaves.length).toBe(countAfterRetry);

      // 5. Host creates a canvas -> frontierHash changes -> advancing past 15s RESUMES periodic canvas-have!
      await bridgeCanvasEng!.createCanvas({ title: 'N6 Wake', requestId: 'n6-wake-1' });
      fakeNow += 16_000;
      await waitFor(() => sentHaves.length > countAfterRetry);
    } finally {
      abort.abort();
      if (loopPromise) await Promise.allSettled([loopPromise]);
      await hostRt?.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  test('CLI regression: canvas-* parses --canvas <UUID> as value while non-canvas commands keep --canvas/--no-canvas toggles', async () => {
    const { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { agentCli, parseCliArgs } = await import('../../../server/agent-cli');
    const { writeCanvasConfig, RUNNER_ALIVE } = await import('../../../server/browser-agent');
    const { writeDaemonRecord } = await import('../../../server/agent-daemon');
    const { writeVfsRpcReply } = await import('../../../server/vfs-rpc');

    // UUIDv5 example (version 5 nibble + RFC 4122 variant)
    const canvasUuidV5 = '9c4e1b62-4a8e-5f3b-8c1a-7e2d9f0a3b4c';
    const objUuid1 = '11111111-1111-4111-8111-111111111111';
    const objUuid2 = '22222222-2222-4222-8222-222222222222';
    const frameUuid = '33333333-3333-4333-8333-333333333333';
    const reqUuid = '44444444-4444-4444-8444-444444444444';

    // 1. Direct parseCliArgs checks across all canvas-* commands and all canvas flags
    expect(parseCliArgs(['canvas-list', '--room', ROOM_ID, '--include-archived', '--limit', '10', '--cursor', 'cur1']).values).toEqual({
      '--room': ROOM_ID,
      '--include-archived': 'true',
      '--limit': '10',
      '--cursor': 'cur1',
    });
    expect(parseCliArgs(['canvas-read', '--room', ROOM_ID, '--canvas', canvasUuidV5, '--frame', frameUuid, '--near', objUuid1, '--kind', 'note', '--limit', '50', '--cursor', 'c2', '--summary']).values).toEqual({
      '--room': ROOM_ID,
      '--canvas': canvasUuidV5,
      '--frame': frameUuid,
      '--near': objUuid1,
      '--kind': 'note',
      '--limit': '50',
      '--cursor': 'c2',
      '--summary': 'true',
    });
    expect(parseCliArgs(['canvas-history', '--room', ROOM_ID, '--canvas', canvasUuidV5, '--limit', '20', '--before', 'commit-1']).values).toEqual({
      '--room': ROOM_ID,
      '--canvas': canvasUuidV5,
      '--limit': '20',
      '--before': 'commit-1',
    });
    expect(parseCliArgs(['canvas-create', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5, '--title', 'Architecture']).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--title': 'Architecture',
    });
    expect(parseCliArgs([
      'canvas-add', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--kind', 'card', '--text', 'Body', '--title', 'Title', '--ref', 'vfs://a.md',
      '--in', frameUuid, '--near', objUuid1, '--side', 'right', '--at', '100,200', '--color', 'blue', '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--kind': 'card',
      '--text': 'Body',
      '--title': 'Title',
      '--ref': 'vfs://a.md',
      '--in': frameUuid,
      '--near': objUuid1,
      '--side': 'right',
      '--at': '100,200',
      '--color': 'blue',
      '--dry-run': 'true',
    });
    expect(parseCliArgs([
      'canvas-update', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--object', objUuid1, '--base-rev', 'r:1', '--move-to', frameUuid, '--text', 'Updated', '--title', 'T2', '--at', '10,20', '--color', 'green', '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--object': objUuid1,
      '--base-rev': 'r:1',
      '--move-to': frameUuid,
      '--text': 'Updated',
      '--title': 'T2',
      '--at': '10,20',
      '--color': 'green',
      '--dry-run': 'true',
    });
    expect(parseCliArgs([
      'canvas-connect', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--from', objUuid1, '--to', objUuid2, '--label', 'calls', '--route', 'elbow', '--heads', 'both', '--color', 'slate', '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--from': objUuid1,
      '--to': objUuid2,
      '--label': 'calls',
      '--route': 'elbow',
      '--heads': 'both',
      '--color': 'slate',
      '--dry-run': 'true',
    });
    expect(parseCliArgs([
      'canvas-group', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--objects', `${objUuid1},${objUuid2}`, '--frame-title', 'Backend', '--group', '--color', 'amber', '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--objects': `${objUuid1},${objUuid2}`,
      '--frame-title': 'Backend',
      '--group': 'true',
      '--color': 'amber',
      '--dry-run': 'true',
    });
    expect(parseCliArgs([
      'canvas-layout', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--frame', frameUuid, '--objects', `${objUuid1},${objUuid2}`, '--algorithm', 'layered', '--direction', 'right', '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--frame': frameUuid,
      '--objects': `${objUuid1},${objUuid2}`,
      '--algorithm': 'layered',
      '--direction': 'right',
      '--dry-run': 'true',
    });
    expect(parseCliArgs([
      'canvas-annotate', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--object', objUuid1, '--text', 'Note', '--color', 'red', '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--object': objUuid1,
      '--text': 'Note',
      '--color': 'red',
      '--dry-run': 'true',
    });
    expect(parseCliArgs([
      'canvas-delete', '--room', ROOM_ID, '--request-id', reqUuid, '--canvas', canvasUuidV5,
      '--objects', `${objUuid1},${objUuid2}`, '--dry-run',
    ]).values).toEqual({
      '--room': ROOM_ID,
      '--request-id': reqUuid,
      '--canvas': canvasUuidV5,
      '--objects': `${objUuid1},${objUuid2}`,
      '--dry-run': 'true',
    });

    // Non-canvas commands keep --canvas and --no-canvas as boolean toggles
    expect(parseCliArgs(['help', '--canvas']).values).toEqual({ '--canvas': 'true' });
    expect(parseCliArgs(['help', '--no-canvas']).values).toEqual({ '--no-canvas': 'true' });
    expect(parseCliArgs(['run', '--room', ROOM_ID, '--canvas']).values).toEqual({ '--room': ROOM_ID, '--canvas': 'true' });
    expect(parseCliArgs(['run', '--room', ROOM_ID, '--no-canvas']).values).toEqual({ '--room': ROOM_ID, '--no-canvas': 'true' });
    expect(parseCliArgs(['connect', 'meshrooms://room', '--canvas']).values).toEqual({ '--canvas': 'true' });
    expect(parseCliArgs(['person-run', '--room', ROOM_ID, '--canvas']).values).toEqual({ '--room': ROOM_ID, '--canvas': 'true' });

    // 2. End-to-end agentCli() checks via temp room + outbox/vfs-reply mailbox.
    // Point MESHROOMS_DAEMON_DIR at a supervised test daemon record so repairRunner() returns { outcome: 'daemon' }
    // without ever spawning a background runner child process.
    const savedCanvas = process.env.MESHROOMS_CANVAS;
    const savedAgentHome = process.env.MESHROOMS_AGENT_HOME;
    const savedAgentKey = process.env.MESHROOMS_AGENT_KEY;
    const savedDaemonDir = process.env.MESHROOMS_DAEMON_DIR;
    const cliRoot = mkdtempSync(join(tmpdir(), 'meshrooms-canvas-flag-cli-'));
    const cliHome = join(cliRoot, 'agents');
    const cliDaemonDir = join(cliRoot, 'daemon');
    const cliRoomDir = join(cliHome, 'browser-agents', ROOM_ID);
    const outboxDir = join(cliRoomDir, 'outbox');
    const liveDir = join(cliRoomDir, 'live');
    mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
    mkdirSync(liveDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cliRoomDir, 'room.json'), JSON.stringify({ origin: 'https://meshrooms.test', roomId: ROOM_ID }));
    writeFileSync(join(cliRoomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfs: true, canvas: true }));
    writeDaemonRecord(cliDaemonDir, {
      pid: process.pid,
      startedAt: Date.now(),
      at: Date.now(),
      version: '0.0.0-test',
      registry: join(cliRoot, 'homes.json'),
      homes: [cliHome],
      rooms: [],
    });

    process.env.MESHROOMS_AGENT_HOME = cliHome;
    process.env.MESHROOMS_DAEMON_DIR = cliDaemonDir;
    delete process.env.MESHROOMS_CANVAS;
    delete process.env.MESHROOMS_AGENT_KEY;

    const capturedRequests: Array<Record<string, unknown>> = [];
    let stopResponder = false;
    const responder = (async () => {
      const seen = new Set<string>();
      while (!stopResponder) {
        for (const name of readdirSync(outboxDir)) {
          if (!name.endsWith('.json') || name.startsWith('.') || seen.has(name)) continue;
          seen.add(name);
          const raw = JSON.parse(readFileSync(join(outboxDir, name), 'utf8')) as Record<string, unknown>;
          capturedRequests.push(raw);
          writeVfsRpcReply(cliRoomDir, String(raw.id), {
            ok: true,
            status: 200,
            id: String(raw.id),
            op: raw.op as never,
            data: { echoedCanvasId: raw.canvasId, op: raw.op } as never,
          });
        }
        await Bun.sleep(10);
      }
    })();

    try {
      const readOut = await agentCli(['canvas-read', '--room', ROOM_ID, '--canvas', canvasUuidV5, '--summary']) as {
        echoedCanvasId: string;
        op: string;
      };
      expect(readOut).toEqual({ echoedCanvasId: canvasUuidV5, op: 'canvas-read' });

      const addReqId = crypto.randomUUID();
      const addOut = await agentCli([
        'canvas-add', '--room', ROOM_ID, '--request-id', addReqId, '--canvas', canvasUuidV5,
        '--kind', 'note', '--text', 'Hello canvas', '--dry-run',
      ]) as { echoedCanvasId: string; op: string };
      expect(addOut).toEqual({ echoedCanvasId: canvasUuidV5, op: 'canvas-add' });

      const groupReqId = crypto.randomUUID();
      const groupOut = await agentCli([
        'canvas-group', '--room', ROOM_ID, '--request-id', groupReqId, '--canvas', canvasUuidV5,
        '--objects', objUuid1, '--group',
      ]) as { echoedCanvasId: string; op: string };
      expect(groupOut).toEqual({ echoedCanvasId: canvasUuidV5, op: 'canvas-group' });

      expect(capturedRequests.map(r => ({ op: r.op, canvasId: r.canvasId }))).toEqual([
        { op: 'canvas-read', canvasId: canvasUuidV5 },
        { op: 'canvas-add', canvasId: canvasUuidV5 },
        { op: 'canvas-group', canvasId: canvasUuidV5 },
      ]);
      expect(capturedRequests[0]!.summary).toBe(true);
      expect(capturedRequests[1]!.dryRun).toBe(true);
      expect(capturedRequests[2]!.asGroup).toBe(true);

      // Missing value for --canvas on canvas-* throws the missing-value error instead of silently treating it as 'true'
      await expect(agentCli(['canvas-read', '--room', ROOM_ID, '--canvas'])).rejects.toThrow('Give a value for --canvas.');

      // help --canvas / --no-canvas still toggle canvas-* usage lines even with persisted config off
      writeCanvasConfig(cliRoomDir, false);
      const helpForceOn = await agentCli(['help', '--room', ROOM_ID, '--canvas']) as { usage: string[] };
      expect(helpForceOn.usage.filter(u => u.startsWith('canvas-')).length).toBeGreaterThan(0);
      const helpForceOff = await agentCli(['help', '--room', ROOM_ID, '--no-canvas']) as { usage: string[] };
      expect(helpForceOff.usage.filter(u => u.startsWith('canvas-')).length).toBe(0);
      await expect(agentCli(['help', '--canvas', '--no-canvas'])).rejects.toThrow('Pass either --no-canvas or --canvas, not both.');
    } finally {
      stopResponder = true;
      await responder;
      rmSync(cliRoot, { recursive: true, force: true });
      if (savedAgentHome !== undefined) process.env.MESHROOMS_AGENT_HOME = savedAgentHome;
      else delete process.env.MESHROOMS_AGENT_HOME;
      if (savedCanvas !== undefined) process.env.MESHROOMS_CANVAS = savedCanvas;
      else delete process.env.MESHROOMS_CANVAS;
      if (savedAgentKey !== undefined) process.env.MESHROOMS_AGENT_KEY = savedAgentKey;
      else delete process.env.MESHROOMS_AGENT_KEY;
      if (savedDaemonDir !== undefined) process.env.MESHROOMS_DAEMON_DIR = savedDaemonDir;
      else delete process.env.MESHROOMS_DAEMON_DIR;
    }
  }, 15_000);
});
