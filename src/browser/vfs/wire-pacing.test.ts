import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode } from '../protocol';
import {
  bytesToBase64,
  encryptRelayEnvelope,
  exportRawPublicKey,
  generateEncKeyPair,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from '../relay-crypto';
import {
  VFS_COALESCE_RELAY_MS,
  VFS_COALESCE_WEBRTC_MS,
  VFS_ENVELOPE_OVERHEAD_BYTES,
  VFS_KEY_PACKET_MAX_BYTES,
  VFS_MAX_SEQ,
  VFS_OP_MAX_PLAINTEXT_BYTES,
  VFS_RELAY_MAX_BLOCK_FRAMES_PER_MIN,
  VFS_RELAY_MAX_BYTES_PER_MIN,
  VFS_RELAY_MAX_FRAMES_PER_MIN,
  VFS_RELAY_MAX_OPS_FRAMES_PER_MIN,
  VfsError,
  VfsObjKind,
  type VfsErrorCode,
} from './constants';
import { generateVfsKey, opBindingKey, sealVfsEnvelope, utf8Bytes } from './envelope';
import { VfsKeyring } from './keyring';
import {
  VFS_COALESCE_MAX_BATCH_WINDOW_MS,
  VfsEditCoalescer,
  VfsRelayBudget,
  VfsSyncTracker,
  paddedRelayWireBytes,
  type VfsFlushReason,
} from './pacing';
import {
  VFS_BLOCK_CHUNK_MAX_BYTES,
  VFS_BLOCK_MAX_CIDS,
  VFS_CURSOR_MAX_CHARS,
  VFS_HAVE_MAX_HEADS,
  VFS_HAVE_MAX_SEQ_RANGES_DEVICES,
  VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE,
  VFS_HAVE_MAX_SEQS_DEVICES,
  VFS_HAVE_MAX_SEQS_PER_DEVICE,
  VFS_OPS_MAX_BYTES,
  VFS_OPS_MAX_RECORDS,
  VFS_PACKET_KINDS,
  VFS_RECORD_MAX_ENV_B64_CHARS,
  VFS_RELAY_SEND_OPTS,
  assertVfsRelaySafeOptions,
  buildKeyGrantPackets,
  buildSingleVfsOpsPage,
  chunkVfsOpsPages,
  computeVfsFrontierHash,
  decodeVfsRecordEnvelope,
  isSeqInHaveRanges,
  isVfsBlockChunkPacket,
  isVfsBlockHavePacket,
  isVfsBlockWantPacket,
  isVfsHavePacket,
  isVfsKeyEpochPacket,
  isVfsKeyGrantPacket,
  isVfsKeyWrapPacket,
  isVfsOpsPacket,
  isVfsPacket,
  isVfsPacketKind,
  isVfsRecordPacket,
  normalizeHaveSeqRanges,
  normalizeHaveSeqs,
  vfsPacketRelayLane,
  wrapKeyEpochPacket,
  wrapKeyGrantPacket,
  wrapKeyWrapPacket,
  type VfsBlockChunkPacket,
  type VfsBlockHavePacket,
  type VfsBlockWantPacket,
  type VfsHavePacket,
  type VfsOpsPacket,
  type VfsOpsSkipReason,
  type VfsRecordObjKind,
  type VfsRecordPacket,
} from './wire';

const ROOM_1 = '11111111-1111-4111-8111-111111111111';
const ROOM_2 = '22222222-2222-4222-8222-222222222222';
const NODE_1 = '33333333-3333-4333-8333-333333333333';
const OP_1 = '44444444-4444-4444-8444-444444444444';
const DEV_A = 'a'.repeat(64);
const DEV_B = 'b'.repeat(64);
const CID_A = '1'.repeat(64);
const CID_B = '2'.repeat(64);
const CID_C = '3'.repeat(64);

function expectVfsErrorSync(fn: () => unknown, code: VfsErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VfsError);
  expect((caught as VfsError).code).toBe(code);
}

async function expectVfsErrorAsync(promise: Promise<unknown>, code: VfsErrorCode): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VfsError);
  expect((caught as VfsError).code).toBe(code);
}

async function makeRecordPacket(overrides: Partial<{
  roomId: string;
  epoch: number;
  objKind: VfsRecordObjKind;
  nodeId: string;
  deviceId: string;
  seq: number;
  opId: string;
  payloadBytes: Uint8Array;
}> = {}): Promise<VfsRecordPacket> {
  const roomId = overrides.roomId ?? ROOM_1;
  const epoch = overrides.epoch ?? 1;
  const objKind = overrides.objKind ?? VfsObjKind.DocOp;
  const nodeId = overrides.nodeId ?? NODE_1;
  const device = overrides.deviceId ?? DEV_A;
  const seq = overrides.seq ?? 1;
  const opId = overrides.opId ?? OP_1;
  const rk = generateVfsKey();
  const payload = overrides.payloadBytes ?? utf8Bytes(`{"body":{"seq":${seq}},"signature":"${'s'.repeat(88)}"}`);
  const sealed = await sealVfsEnvelope({
    roomId,
    epoch,
    objKind,
    key: rk,
    plaintext: payload,
    bindingKey: opBindingKey(device, seq, opId),
  });
  return {
    kind: 'vfs-record',
    v: 1,
    roomId,
    epoch,
    objKind,
    nodeId,
    deviceId: device,
    seq,
    opId,
    cid: sealed.cid,
    env: bytesToBase64(sealed.bytes),
  };
}

async function makePeerIdentity(memberId: string) {
  const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const signPub = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const id = await deviceId(signPub);
  const encKeys = await generateEncKeyPair(false);
  const encPub = await exportRawPublicKey(encKeys.publicKey);
  const sign: SignFn = async value =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
  const encSig = await signEncBinding(sign, { room: ROOM_1, deviceId: id, enc: encPub, encVersion: 1 });
  const entry: RosterEntry = { id, sign: signPub, enc: encPub, encVersion: 1, encSig, memberId, role: 'human' };
  return { id, memberId, signPub, encPub, encKeys, sign, entry };
}

describe('VFS Wire Protocol Validators (wire.ts)', () => {
  test('validates VfsRecordPacket and rejects truncated, corrupt, wrong-room, bad-base64, bad-CID, or non-deterministic kinds', async () => {
    const valid = await makeRecordPacket();
    expect(isVfsRecordPacket(valid)).toBe(true);
    expect(isVfsRecordPacket(valid, ROOM_1)).toBe(true);
    expect(isVfsPacket(valid, ROOM_1)).toBe(true);
    expect(isVfsPacketKind(valid.kind)).toBe(true);
    expect(vfsPacketRelayLane(valid)).toBe('primary');

    const rawEnv = decodeVfsRecordEnvelope(valid);
    expect(rawEnv.byteLength).toBeGreaterThanOrEqual(56);

    // Wrong roomId
    expect(isVfsRecordPacket(valid, ROOM_2)).toBe(false);
    expect(isVfsPacket(valid, ROOM_2)).toBe(false);

    // Invalid CID (short, uppercase, non-hex)
    expect(isVfsRecordPacket({ ...valid, cid: 'abc' }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, cid: 'A'.repeat(64) }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, cid: 'g'.repeat(64) }, ROOM_1)).toBe(false);

    // Invalid base64 (bad chars, whitespace, bad padding, truncated < 56 B)
    expect(isVfsRecordPacket({ ...valid, env: 'not base64!!!' }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, env: `${valid.env.slice(0, 8)} ${valid.env.slice(8)}` }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, env: bytesToBase64(rawEnv.slice(0, 39)) }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, env: bytesToBase64(rawEnv.slice(0, 55)) }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, env: '' }, ROOM_1)).toBe(false);

    // Corrupt magic bytes
    const badMagic = new Uint8Array(rawEnv);
    badMagic[0] ^= 0xff;
    expect(isVfsRecordPacket({ ...valid, env: bytesToBase64(badMagic) }, ROOM_1)).toBe(false);

    // Header objKind / epoch mismatch against outer packet metadata
    expect(isVfsRecordPacket({ ...valid, objKind: VfsObjKind.Commit }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, epoch: 2 }, ROOM_1)).toBe(false);

    // Non-deterministic object kind (e.g. DeviceLocal / Snap / Chunk) rejected on vfs-record
    expect(isVfsRecordPacket({ ...valid, objKind: VfsObjKind.Snap }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, objKind: VfsObjKind.DeviceLocal }, ROOM_1)).toBe(false);

    // Seq bounds & opId validation
    expect(isVfsRecordPacket({ ...valid, seq: 0 }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, seq: VFS_MAX_SEQ + 1 }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, opId: 'bad:op' }, ROOM_1)).toBe(false);
    expect(isVfsRecordPacket({ ...valid, opId: 'bad\0op' }, ROOM_1)).toBe(false);

    // Commit and TreeOp kinds pass cleanly
    const commitRec = await makeRecordPacket({ objKind: VfsObjKind.Commit, epoch: 2, seq: 3 });
    const treeRec = await makeRecordPacket({ objKind: VfsObjKind.TreeOp, epoch: 1, seq: 4 });
    expect(isVfsRecordPacket(commitRec, ROOM_1)).toBe(true);
    expect(isVfsRecordPacket(treeRec, ROOM_1)).toBe(true);

    expectVfsErrorSync(() => decodeVfsRecordEnvelope({ env: '!!!' }), 'VFS_INVALID_ENVELOPE');
  });

  test('validates VfsHavePacket bounds (heads keys/count, latestEpoch, conflictIds, size cap)', async () => {
    const frontier = await computeVfsFrontierHash([CID_A, CID_B]);
    const valid: VfsHavePacket = {
      kind: 'vfs-have',
      v: 1,
      roomId: ROOM_1,
      deviceId: DEV_A,
      frontierHash: frontier,
      latestEpoch: 0, // Uninitialized newcomer requesting epoch 1
      heads: {
        [DEV_A]: 5,
        [`${NODE_1}:${DEV_B}`]: 12,
      },
      cursor: 'cursor-1',
      nodeId: NODE_1,
      conflictIds: ['0123456789abcdef'],
    };
    expect(isVfsHavePacket(valid, ROOM_1)).toBe(true);
    expect(isVfsPacket(valid, ROOM_1)).toBe(true);
    expect(isVfsHavePacket(valid, ROOM_2)).toBe(false);

    // Bad frontierHash or negative latestEpoch
    expect(isVfsHavePacket({ ...valid, frontierHash: 'short' }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...valid, latestEpoch: -1 }, ROOM_1)).toBe(false);

    // Invalid head keys (path-like, bad hex) or seq out of range
    expect(isVfsHavePacket({ ...valid, heads: { 'not-a-device': 1 } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...valid, heads: { [DEV_A]: -1 } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...valid, heads: { [DEV_A]: VFS_MAX_SEQ + 1 } }, ROOM_1)).toBe(false);

    // Exceeding VFS_HAVE_MAX_HEADS (256)
    const tooManyHeads: Record<string, number> = {};
    for (let i = 0; i <= VFS_HAVE_MAX_HEADS; i++) {
      tooManyHeads[i.toString(16).padStart(64, '0')] = i;
    }
    expect(isVfsHavePacket({ ...valid, heads: tooManyHeads }, ROOM_1)).toBe(false);

    // Oversize vfs-have (> 14,000 B JSON) even with <= 256 heads (`nodeId:deviceId` is 101 chars/entry)
    const oversizeHeads: Record<string, number> = {};
    for (let i = 0; i < 150; i++) {
      oversizeHeads[`${NODE_1}:${i.toString(16).padStart(64, '0')}`] = i;
    }
    expect(isVfsHavePacket({ ...valid, heads: oversizeHeads }, ROOM_1)).toBe(false);

    // Bad conflictId or cursor with NUL
    expect(isVfsHavePacket({ ...valid, conflictIds: ['not-16-hex'] }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...valid, cursor: 'bad\0cursor' }, ROOM_1)).toBe(false);
  });

  test('validates VfsOpsPacket (<= 14 KB UTF-8 JSON, <= 64 records, roomId match, retryAfterMs)', async () => {
    const rec = await makeRecordPacket({ seq: 1 });
    const valid: VfsOpsPacket = {
      kind: 'vfs-ops',
      v: 1,
      roomId: ROOM_1,
      deviceId: DEV_A,
      records: [rec],
      more: true,
      nextCursor: 'c1',
    };
    expect(isVfsOpsPacket(valid, ROOM_1)).toBe(true);
    expect(isVfsPacket(valid, ROOM_1)).toBe(true);
    expect(isVfsOpsPacket(valid, ROOM_2)).toBe(false);

    // Rate-limit retry hint packet with empty records
    const rateLimited: VfsOpsPacket = {
      kind: 'vfs-ops',
      v: 1,
      roomId: ROOM_1,
      deviceId: DEV_A,
      records: [],
      more: false,
      retryAfterMs: 2_500,
    };
    expect(isVfsOpsPacket(rateLimited, ROOM_1)).toBe(true);
    expect(isVfsOpsPacket({ ...rateLimited, retryAfterMs: -1 }, ROOM_1)).toBe(false);
    expect(isVfsOpsPacket({ ...rateLimited, retryAfterMs: 600_001 }, ROOM_1)).toBe(false);

    // > 64 records rejected even if tiny
    const sixtyFive = Array.from({ length: VFS_OPS_MAX_RECORDS + 1 }, () => rec);
    expect(isVfsOpsPacket({ ...valid, records: sixtyFive }, ROOM_1)).toBe(false);

    // > 14,000 B JSON rejected when multiple records exceed page cap
    const bigRec1 = await makeRecordPacket({ seq: 1, payloadBytes: new Uint8Array(6_000).fill(0x41) });
    const bigRec2 = await makeRecordPacket({ seq: 2, payloadBytes: new Uint8Array(6_000).fill(0x42) });
    const hugeOps: VfsOpsPacket = { ...valid, records: [bigRec1, bigRec2] };
    expect(utf8Bytes(JSON.stringify(hugeOps)).byteLength).toBeGreaterThan(VFS_OPS_MAX_BYTES);
    expect(isVfsOpsPacket(hugeOps, ROOM_1)).toBe(false);

    // B2 size-parity invariant: EVERY max-sized accepted record (9 KiB plaintext, 128-char opId,
    // max seq/epoch, 256-char cursor) MUST strictly fit inside <= 14,000 B VfsOpsPacket!
    const maxPlain = new Uint8Array(VFS_OP_MAX_PLAINTEXT_BYTES).fill(0x5a);
    const worstRec = await makeRecordPacket({
      epoch: 0xffff_ffff,
      seq: VFS_MAX_SEQ,
      opId: 'x'.repeat(128),
      payloadBytes: maxPlain,
    });
    expect(worstRec.env.length).toBeLessThanOrEqual(VFS_RECORD_MAX_ENV_B64_CHARS);
    expect(isVfsRecordPacket(worstRec, ROOM_1)).toBe(true);
    const worstOps: VfsOpsPacket = {
      kind: 'vfs-ops',
      v: 1,
      roomId: ROOM_1,
      deviceId: DEV_A,
      records: [worstRec],
      more: true,
      nextCursor: 'c'.repeat(VFS_CURSOR_MAX_CHARS),
    };
    const worstOpsBytes = utf8Bytes(JSON.stringify(worstOps)).byteLength;
    expect(worstOpsBytes).toBeLessThanOrEqual(VFS_OPS_MAX_BYTES);
    expect(isVfsOpsPacket(worstOps, ROOM_1)).toBe(true);

    // Plaintext > VFS_OP_MAX_PLAINTEXT_BYTES (9,216 B) fails closed at seal time, and env > max base64 fails wire check
    await expectVfsErrorAsync(
      makeRecordPacket({ payloadBytes: new Uint8Array(VFS_OP_MAX_PLAINTEXT_BYTES + 1).fill(0x5b) }),
      'VFS_LIMIT_EXCEEDED',
    );
    const oversizeRaw = new Uint8Array(VFS_OP_MAX_PLAINTEXT_BYTES + VFS_ENVELOPE_OVERHEAD_BYTES + 1).fill(0x5c);
    expect(isVfsRecordPacket({ ...worstRec, env: bytesToBase64(oversizeRaw) }, ROOM_1)).toBe(false);

    // Nested record from wrong room rejected
    const otherRoomRec = await makeRecordPacket({ roomId: ROOM_2 });
    expect(isVfsOpsPacket({ ...valid, records: [otherRoomRec] }, ROOM_1)).toBe(false);
  });

  test('validates VfsKeyEpochPacket, VfsKeyWrapPacket, VfsKeyGrantPacket wrapping real VfsKeyring structs', async () => {
    const host = await makePeerIdentity('aaaa1111-1111-4111-8111-111111111111');
    const guest = await makePeerIdentity('bbbb2222-2222-4222-8222-222222222222');
    const rosterBody: RosterBody = {
      v: 1,
      room: ROOM_1,
      version: 1,
      prev: '',
      at: 1_750_000_000_000,
      host: host.id,
      devices: [host.entry, guest.entry],
      removed: [],
    };
    const roster: SignedRoster = await signRoster(rosterBody, host.sign);
    const kr = new VfsKeyring({
      roomId: ROOM_1,
      selfDeviceId: host.id,
      selfEncPrivateKey: host.encKeys.privateKey,
      selfEncVersion: 1,
      sign: host.sign,
    });
    const ep1 = await kr.bootstrapEpoch1(roster);
    const grant = await kr.createKeyGrant({ recipient: guest.entry, roster });

    const epochPkt = wrapKeyEpochPacket(ep1.header);
    const wrapPkt = wrapKeyWrapPacket(ep1.wrapChunks[0]);
    const grantPkt = wrapKeyGrantPacket(grant);

    expect(isVfsKeyEpochPacket(epochPkt, ROOM_1)).toBe(true);
    expect(isVfsKeyWrapPacket(wrapPkt, ROOM_1)).toBe(true);
    expect(isVfsKeyGrantPacket(grantPkt, ROOM_1)).toBe(true);
    expect(isVfsPacket(epochPkt, ROOM_1)).toBe(true);
    expect(isVfsPacket(wrapPkt, ROOM_1)).toBe(true);
    expect(isVfsPacket(grantPkt, ROOM_1)).toBe(true);

    // Cross-room outer vs inner mismatch rejected
    expect(isVfsKeyEpochPacket({ ...epochPkt, roomId: ROOM_2 })).toBe(false);
    expect(isVfsKeyWrapPacket({ ...wrapPkt, roomId: ROOM_2 })).toBe(false);
    expect(isVfsKeyGrantPacket({ ...grantPkt, roomId: ROOM_2 })).toBe(false);
    expect(isVfsKeyEpochPacket(epochPkt, ROOM_2)).toBe(false);
  });

  test('validates cold CAS block wire packets (want, have, chunk <= 12 KB slice)', () => {
    const want: VfsBlockWantPacket = { kind: 'vfs-block-want', v: 1, roomId: ROOM_1, deviceId: DEV_A, cids: [CID_A, CID_B] };
    const have: VfsBlockHavePacket = { kind: 'vfs-block-have', v: 1, roomId: ROOM_1, cids: [] };
    const slice = new Uint8Array(VFS_BLOCK_CHUNK_MAX_BYTES).fill(0x55);
    const chunk: VfsBlockChunkPacket = {
      kind: 'vfs-block-chunk',
      v: 1,
      roomId: ROOM_1,
      cid: CID_A,
      offset: 0,
      totalBytes: VFS_BLOCK_CHUNK_MAX_BYTES * 2,
      data: bytesToBase64(slice),
    };
    const emptyChunk: VfsBlockChunkPacket = {
      kind: 'vfs-block-chunk',
      v: 1,
      roomId: ROOM_1,
      cid: CID_A,
      offset: 0,
      totalBytes: 0,
      data: '',
    };

    expect(isVfsBlockWantPacket(want, ROOM_1)).toBe(true);
    expect(isVfsBlockHavePacket(have, ROOM_1)).toBe(true);
    expect(isVfsBlockChunkPacket(chunk, ROOM_1)).toBe(true);
    expect(isVfsBlockChunkPacket(emptyChunk, ROOM_1)).toBe(true);
    expect(vfsPacketRelayLane(want)).toBe('file');
    expect(vfsPacketRelayLane(have)).toBe('file');
    expect(vfsPacketRelayLane(chunk)).toBe('file');
    expect(VFS_PACKET_KINDS.length).toBe(9);

    // Want with empty cids or > 128 cids rejected
    expect(isVfsBlockWantPacket({ ...want, cids: [] }, ROOM_1)).toBe(false);
    const tooManyCids = Array.from({ length: VFS_BLOCK_MAX_CIDS + 1 }, (_, i) => i.toString(16).padStart(64, '0'));
    expect(isVfsBlockWantPacket({ ...want, cids: tooManyCids }, ROOM_1)).toBe(false);
    expect(isVfsBlockHavePacket({ ...have, cids: tooManyCids }, ROOM_1)).toBe(false);
    expect(isVfsBlockHavePacket({ ...have, cids: ['bad-cid'] }, ROOM_1)).toBe(false);

    // Chunk > 12,000 B rejected
    const oversizeSlice = new Uint8Array(VFS_BLOCK_CHUNK_MAX_BYTES + 1).fill(0x77);
    expect(isVfsBlockChunkPacket({ ...chunk, data: bytesToBase64(oversizeSlice) }, ROOM_1)).toBe(false);
    // Offset + len > totalBytes rejected
    expect(isVfsBlockChunkPacket({ ...chunk, offset: VFS_BLOCK_CHUNK_MAX_BYTES + 1 }, ROOM_1)).toBe(false);
    // Empty slice on non-empty totalBytes rejected
    expect(isVfsBlockChunkPacket({ ...chunk, data: '' }, ROOM_1)).toBe(false);
    // Invalid base64 rejected
    expect(isVfsBlockChunkPacket({ ...chunk, data: 'not*valid*b64!' }, ROOM_1)).toBe(false);
    // Unknown kind rejected
    expect(isVfsPacket({ kind: 'vfs-unknown', v: 1, roomId: ROOM_1 }, ROOM_1)).toBe(false);
  });

  test('chunkVfsOpsPages enforces <= 14 KB UTF-8 JSON and <= 64 records/page', async () => {
    expect(chunkVfsOpsPages(ROOM_1, DEV_A, [])).toEqual([]);

    // 70 small records -> split across pages with <= 64 records AND <= 14,000 B each
    const smallRecs: VfsRecordPacket[] = [];
    for (let i = 1; i <= 70; i++) {
      smallRecs.push(await makeRecordPacket({ seq: i, payloadBytes: utf8Bytes(`{"i":${i}}`) }));
    }
    const pages = chunkVfsOpsPages(ROOM_1, DEV_A, smallRecs, {
      cursorOf: r => `c:${r.seq}`,
    });
    expect(pages.length).toBeGreaterThanOrEqual(2);
    const flattened: number[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      expect(isVfsOpsPacket(p, ROOM_1)).toBe(true);
      expect(p.records.length).toBeLessThanOrEqual(VFS_OPS_MAX_RECORDS);
      expect(utf8Bytes(JSON.stringify(p)).byteLength).toBeLessThanOrEqual(VFS_OPS_MAX_BYTES);
      expect(p.more).toBe(i < pages.length - 1);
      if (i < pages.length - 1) {
        expect(p.nextCursor).toBe(`c:${p.records.at(-1)!.seq}`);
      } else {
        expect(p.nextCursor).toBeUndefined();
      }
      flattened.push(...p.records.map(r => r.seq));
    }
    expect(flattened).toEqual(smallRecs.map(r => r.seq));

    // Exact maxRecords split when byte budget allows > maxRecords
    const tinyPages = chunkVfsOpsPages(ROOM_1, DEV_A, smallRecs.slice(0, 7), {
      maxRecords: 3,
      hasMore: true,
      nextCursor: 'tail-cursor',
    });
    expect(tinyPages.map(p => p.records.length)).toEqual([3, 3, 1]);
    expect(tinyPages[0].more).toBe(true);
    expect(tinyPages[1].more).toBe(true);
    expect(tinyPages[2].more).toBe(true);
    expect(tinyPages[2].nextCursor).toBe('tail-cursor');

    // Byte-bound split on ~4 KB records -> at most 2-3 records per page, all <= 14,000 B
    const bigRecs: VfsRecordPacket[] = [];
    for (let i = 1; i <= 5; i++) {
      bigRecs.push(await makeRecordPacket({ seq: i, payloadBytes: new Uint8Array(3_500).fill(i) }));
    }
    const bigPages = chunkVfsOpsPages(ROOM_1, DEV_A, bigRecs);
    expect(bigPages.length).toBeGreaterThanOrEqual(2);
    for (const p of bigPages) {
      expect(isVfsOpsPacket(p, ROOM_1)).toBe(true);
      expect(utf8Bytes(JSON.stringify(p)).byteLength).toBeLessThanOrEqual(VFS_OPS_MAX_BYTES);
    }

    // B2 skip-and-log: chunkVfsOpsPages NEVER throws on an oversized or malformed single record!
    const mediumRec = await makeRecordPacket({ seq: 99, payloadBytes: new Uint8Array(1_500).fill(0xaa) });
    const invalidRec = { ...smallRecs[0], roomId: ROOM_2 };
    const skipped: Array<{ seq: number; bytes: number; reason: VfsOpsSkipReason }> = [];
    const safePages = chunkVfsOpsPages(ROOM_1, DEV_A, [smallRecs[0], mediumRec, invalidRec, smallRecs[1]], {
      maxBytes: 1_800,
      onSkip: (rec, byteLength, reason) => {
        skipped.push({ seq: rec.seq, bytes: byteLength, reason });
      },
    });
    expect(skipped.length).toBe(2);
    expect(skipped[0].seq).toBe(99);
    expect(skipped[0].reason).toBe('oversize');
    expect(skipped[0].bytes).toBeGreaterThan(1_800);
    expect(skipped[1].reason).toBe('invalid');
    expect(safePages.flatMap(p => p.records.map(r => r.seq))).toEqual([1, 2]);
  });

  test('B1 + M2 + H4: lazy buildSingleVfsOpsPage stops after 1 page, validates haveSeqs, and packs multi-packet key grants', async () => {
    // 1. B1 lazy buildSingleVfsOpsPage consumes ONLY page records + 1 lookahead from a 10,000-record stream!
    const sampleRec = await makeRecordPacket({ seq: 1, payloadBytes: utf8Bytes('{"ok":1}') });
    let yielded = 0;
    function* streamTenThousand(): Generator<VfsRecordPacket> {
      for (let i = 1; i <= 10_000; i++) {
        yielded++;
        yield { ...sampleRec, seq: i, opId: `op-${i}` };
      }
    }

    const page = buildSingleVfsOpsPage(ROOM_1, DEV_A, streamTenThousand(), {
      maxRecords: 10,
      cursorOf: r => `cur:${r.seq}`,
    });
    expect(page.entries.length).toBe(10);
    expect(page.hasMore).toBe(true);
    expect(page.skippedCount).toBe(0);
    expect(page.nextCursor).toBe('cur:10');
    expect(page.packet).toBeDefined();
    expect(isVfsOpsPacket(page.packet, ROOM_1)).toBe(true);
    expect(page.byteLength).toBe(utf8Bytes(JSON.stringify(page.packet)).byteLength);
    // Proves O(page) laziness: 10 records + 1 lookahead = 11 yielded, NOT 10,000!
    expect(yielded).toBe(11);

    // Skipping invalid/oversized entries in buildSingleVfsOpsPage never throws
    const skippedReasons: VfsOpsSkipReason[] = [];
    const emptyPage = buildSingleVfsOpsPage(
      ROOM_1,
      DEV_A,
      [{ ...sampleRec, roomId: ROOM_2 }],
      { onSkip: (_rec, _bytes, reason) => skippedReasons.push(reason) },
    );
    expect(emptyPage.entries).toEqual([]);
    expect(emptyPage.packet).toBeUndefined();
    expect(emptyPage.hasMore).toBe(false);
    expect(emptyPage.skippedCount).toBe(1);
    expect(skippedReasons).toEqual(['invalid']);

    // 2. M2 VfsHavePacket.haveSeqs strict validation & normalizeHaveSeqs
    const frontier = await computeVfsFrontierHash([CID_A]);
    const baseHave: VfsHavePacket = {
      kind: 'vfs-have',
      v: 1,
      roomId: ROOM_1,
      deviceId: DEV_A,
      frontierHash: frontier,
      latestEpoch: 1,
      heads: { [DEV_A]: 2 },
      haveSeqs: { [DEV_A]: [4, 7, 12], [DEV_B]: [3] },
    };
    expect(isVfsHavePacket(baseHave, ROOM_1)).toBe(true);
    // Unsorted, duplicate, zero, negative, > VFS_MAX_SEQ, empty array, bad deviceId rejected!
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { [DEV_A]: [7, 4] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { [DEV_A]: [4, 4] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { [DEV_A]: [0, 2] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { [DEV_A]: [VFS_MAX_SEQ + 1] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { [DEV_A]: [] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { 'bad-dev': [1] } }, ROOM_1)).toBe(false);
    const tooManySeqs = Array.from({ length: VFS_HAVE_MAX_SEQS_PER_DEVICE + 1 }, (_, i) => i + 1);
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: { [DEV_A]: tooManySeqs } }, ROOM_1)).toBe(false);
    const tooManyDevs: Record<string, number[]> = {};
    for (let i = 0; i <= VFS_HAVE_MAX_SEQS_DEVICES; i++) {
      tooManyDevs[i.toString(16).padStart(64, '0')] = [1];
    }
    expect(isVfsHavePacket({ ...baseHave, haveSeqs: tooManyDevs }, ROOM_1)).toBe(false);

    expect(
      normalizeHaveSeqs({
        [DEV_B]: [9, 3, 9, 0, -1, 5],
        'invalid-key': [1, 2],
        [DEV_A]: [],
      }),
    ).toEqual({ [DEV_B]: [3, 5, 9] });
    expect(normalizeHaveSeqs({ 'invalid-key': [1] })).toBeUndefined();

    // 2b. R2-M10 VfsHavePacket.haveSeqRanges strict validation, normalization & O(log R) lookup
    const haveWithRanges: VfsHavePacket = {
      ...baseHave,
      haveSeqRanges: {
        [DEV_A]: [
          [4, 10],
          [12, 5_000],
        ],
        [DEV_B]: [[3, 3]],
      },
    };
    expect(isVfsHavePacket(haveWithRanges, ROOM_1)).toBe(true);
    // Reject overlapping, unsorted, inverted, zero, > VFS_MAX_SEQ, empty, bad devId, > 64 ranges, > 64 devs
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: [[4, 10], [10, 12]] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: [[10, 12], [4, 8]] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: [[10, 5]] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: [[0, 5]] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: [[1, VFS_MAX_SEQ + 1]] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: [] } }, ROOM_1)).toBe(false);
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { 'bad-dev': [[1, 2]] } }, ROOM_1)).toBe(false);
    const tooManyRanges: Array<[number, number]> = Array.from(
      { length: VFS_HAVE_MAX_SEQ_RANGES_PER_DEVICE + 1 },
      (_, i) => [i * 2 + 1, i * 2 + 1],
    );
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: { [DEV_A]: tooManyRanges } }, ROOM_1)).toBe(false);
    const tooManyRangeDevs: Record<string, Array<[number, number]>> = {};
    for (let i = 0; i <= VFS_HAVE_MAX_SEQ_RANGES_DEVICES; i++) {
      tooManyRangeDevs[i.toString(16).padStart(64, '0')] = [[1, 2]];
    }
    expect(isVfsHavePacket({ ...baseHave, haveSeqRanges: tooManyRangeDevs }, ROOM_1)).toBe(false);

    // normalizeHaveSeqRanges collapses raw seqs + overlapping/adjacent ranges into minimal disjoint tuples
    const normalizedRanges = normalizeHaveSeqRanges({
      [DEV_A]: [5, 6, 7, [10, 20], [15, 25], 26, 2, 3, 1000, [1001, 5000]],
      'bad-key': [1, 2],
      [DEV_B]: [],
    });
    expect(normalizedRanges).toEqual({
      [DEV_A]: [
        [2, 3],
        [5, 7],
        [10, 26],
        [1000, 5000],
      ],
    });
    expect(isSeqInHaveRanges(1, normalizedRanges?.[DEV_A])).toBe(false);
    expect(isSeqInHaveRanges(2, normalizedRanges?.[DEV_A])).toBe(true);
    expect(isSeqInHaveRanges(4, normalizedRanges?.[DEV_A])).toBe(false);
    expect(isSeqInHaveRanges(18, normalizedRanges?.[DEV_A])).toBe(true);
    expect(isSeqInHaveRanges(3500, normalizedRanges?.[DEV_A])).toBe(true);
    expect(isSeqInHaveRanges(5001, normalizedRanges?.[DEV_A])).toBe(false);
    expect(normalizeHaveSeqRanges({ 'bad-key': [[1, 2]] })).toBeUndefined();

    // 3. H4 buildKeyGrantPackets wire wrapper splits 30+ epochs into <= 18,000 B packets
    const host = await makePeerIdentity('aaaa1111-1111-4111-8111-111111111111');
    const guest = await makePeerIdentity('bbbb2222-2222-4222-8222-222222222222');
    const roster = await signRoster(
      {
        v: 1,
        room: ROOM_1,
        version: 1,
        prev: '',
        at: 1_750_000_000_000,
        host: host.id,
        devices: [host.entry, guest.entry],
        removed: [],
      },
      host.sign,
    );
    const kr = new VfsKeyring({
      roomId: ROOM_1,
      selfDeviceId: host.id,
      selfEncPrivateKey: host.encKeys.privateKey,
      selfEncVersion: 1,
      sign: host.sign,
    });
    await kr.bootstrapEpoch1(roster);
    for (let ep = 2; ep <= 32; ep++) {
      await kr.rotateEpoch(roster);
    }
    const grantPackets = await buildKeyGrantPackets(kr, { recipient: guest.entry, roster });
    expect(grantPackets.length).toBeGreaterThanOrEqual(2);
    for (const pkt of grantPackets) {
      expect(isVfsKeyGrantPacket(pkt, ROOM_1)).toBe(true);
      expect(utf8Bytes(JSON.stringify(pkt)).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
    }
  });

  test('computeVfsFrontierHash is deterministic, order-invariant, and duplicate-invariant', async () => {
    const emptyA = await computeVfsFrontierHash([]);
    const emptyB = await computeVfsFrontierHash(new Set());
    expect(emptyA).toBe(emptyB);
    expect(emptyA).toMatch(/^[a-f0-9]{64}$/);

    const h1 = await computeVfsFrontierHash([CID_C, CID_A, CID_B]);
    const h2 = await computeVfsFrontierHash([CID_A, CID_B, CID_C]);
    const h3 = await computeVfsFrontierHash([CID_B, CID_A, CID_B, CID_C, CID_A]);
    const hOther = await computeVfsFrontierHash([CID_A, CID_B]);
    expect(h1).toBe(h2);
    expect(h1).toBe(h3);
    expect(h1).not.toBe(hOther);
    expect(h1).not.toBe(emptyA);

    await expectVfsErrorAsync(computeVfsFrontierHash(['not-hex-cid']), 'VFS_INVALID_ENVELOPE');
  });

  test('assertVfsRelaySafeOptions and VFS_RELAY_SEND_OPTS forbid hold:true and non-empty wake', () => {
    expect(Object.isFrozen(VFS_RELAY_SEND_OPTS)).toBe(true);
    expect(VFS_RELAY_SEND_OPTS.hold).toBe(false);
    expect(VFS_RELAY_SEND_OPTS.wake).toBeUndefined();

    // Safe shapes
    assertVfsRelaySafeOptions(VFS_RELAY_SEND_OPTS);
    assertVfsRelaySafeOptions(undefined);
    assertVfsRelaySafeOptions(null);
    assertVfsRelaySafeOptions({});
    assertVfsRelaySafeOptions({ hold: false });
    assertVfsRelaySafeOptions({ wake: [] });
    assertVfsRelaySafeOptions({ hold: false, wake: undefined });

    // Forbidden shapes
    expectVfsErrorSync(() => assertVfsRelaySafeOptions({ hold: true }), 'VFS_INVALID_ENVELOPE');
    expectVfsErrorSync(() => assertVfsRelaySafeOptions({ hold: 1 }), 'VFS_INVALID_ENVELOPE');
    expectVfsErrorSync(() => assertVfsRelaySafeOptions({ wake: ['member-1'] }), 'VFS_INVALID_ENVELOPE');
    expectVfsErrorSync(() => assertVfsRelaySafeOptions({ wake: true }), 'VFS_INVALID_ENVELOPE');
    expectVfsErrorSync(() => assertVfsRelaySafeOptions({ wake: 'member-1' }), 'VFS_INVALID_ENVELOPE');
    expectVfsErrorSync(() => assertVfsRelaySafeOptions({ hold: true, wake: ['member-1'] }), 'VFS_INVALID_ENVELOPE');
  });
});

describe('VFS Relay Pacing, Edit Coalescing & Sync Tracking (pacing.ts)', () => {
  test('VfsRelayBudget enforces 48 frames/min, 900 KiB/min, lane sub-caps, rate-limit backoff, and chat yield', () => {
    let now = 100_000;
    let chatQueued = false;
    const budget = new VfsRelayBudget({
      now: () => now,
      random: () => 0.5, // jitterFactor = 1.0
      chatPriorityPending: () => chatQueued,
    });

    expect(budget.maxFramesPerMin).toBe(VFS_RELAY_MAX_FRAMES_PER_MIN);
    expect(budget.maxBytesPerMin).toBe(VFS_RELAY_MAX_BYTES_PER_MIN);

    // 1) Frame cap: 48 small frames allowed, 49th rejected until oldest expires
    for (let i = 0; i < VFS_RELAY_MAX_FRAMES_PER_MIN; i++) {
      expect(budget.consume(1_000, now)).toBe(true);
      now += 100;
    }
    expect(budget.canSend(1_000, now)).toBe(false);
    expect(budget.consume(1_000, now)).toBe(false);
    const waitFrames = budget.nextAvailableMs(1_000, now);
    expect(waitFrames).toBe(100_000 + 60_000 - now);

    // Advancing past expiry frees slot
    now += waitFrames;
    expect(budget.canSend(1_000, now)).toBe(true);
    expect(budget.nextAvailableMs(1_000, now)).toBe(0);

    // 2) Byte cap: fresh window, 900 KiB total ceiling (alreadyPadded: true verifies exact raw byte cap)
    now += 120_000;
    const chunkBytes = 30 * 1024; // 30 * 30 KiB = 900 KiB exactly
    for (let i = 0; i < 30; i++) {
      expect(budget.consume(chunkBytes, now, undefined, { alreadyPadded: true })).toBe(true);
      now += 50;
    }
    expect(budget.stats(now).bytesUsed).toBe(VFS_RELAY_MAX_BYTES_PER_MIN);
    expect(budget.canSend(1, now, undefined, { alreadyPadded: true })).toBe(false);
    expect(budget.nextAvailableMs(1, now, undefined, { alreadyPadded: true })).toBeGreaterThan(0);
    // Single frame larger than entire window cap is never sendable
    expect(budget.canSend(VFS_RELAY_MAX_BYTES_PER_MIN + 1, now)).toBe(false);
    expect(budget.nextAvailableMs(VFS_RELAY_MAX_BYTES_PER_MIN + 1, now)).toBe(Infinity);

    // 3) Chat priority yield pauses VFS immediately even with empty window
    now += 120_000;
    expect(budget.canSend(512, now)).toBe(true);
    chatQueued = true;
    expect(budget.canSend(512, now)).toBe(false);
    expect(budget.consume(512, now)).toBe(false);
    expect(budget.nextAvailableMs(512, now)).toBe(budget.chatPriorityYieldMs);
    expect(budget.stats(now).chatYielding).toBe(true);
    chatQueued = false;
    expect(budget.canSend(512, now)).toBe(true);

    // 4) Lane sub-caps: ops <= 30, block <= 18
    for (let i = 0; i < VFS_RELAY_MAX_OPS_FRAMES_PER_MIN; i++) {
      expect(budget.consume(100, now, 'ops')).toBe(true);
    }
    expect(budget.canSend(100, now, 'ops')).toBe(false);
    // Block lane still has its 18-frame budget available!
    for (let i = 0; i < VFS_RELAY_MAX_BLOCK_FRAMES_PER_MIN; i++) {
      expect(budget.consume(100, now, 'block')).toBe(true);
    }
    expect(budget.canSend(100, now, 'block')).toBe(false);

    // 5) Rate-limit backoff escalates 2s -> 5s -> 15s and clears after accepted send
    now += 120_000;
    expect(budget.noteRateLimited(now)).toBe(2_000);
    expect(budget.canSend(100, now)).toBe(false);
    expect(budget.nextAvailableMs(100, now)).toBe(2_000);
    now += 2_000;
    expect(budget.noteRateLimited(now)).toBe(5_000);
    now += 5_000;
    expect(budget.noteRateLimited(now)).toBe(15_000);
    now += 15_000;
    expect(budget.consume(100, now)).toBe(true);
    // Streak reset after successful consume
    expect(budget.noteRateLimited(now)).toBe(2_000);
  });

  test('M4: paddedRelayWireBytes matches relay-crypto.ts buckets and VfsRelayBudget charges post-padding wire bytes', async () => {
    // Verify exact bucket steps matching RELAY_PADDING_BUCKETS = [1024, 4096, 16384, 32768 -> 21 KiB cap]
    const b1k = paddedRelayWireBytes(100, 1);
    expect(paddedRelayWireBytes(1020, 1)).toBe(b1k);
    expect(b1k).toBe(Math.ceil((1024 + 16) / 3) * 4 + 480 + 152);

    const b4k = paddedRelayWireBytes(1021, 1);
    expect(paddedRelayWireBytes(4092, 1)).toBe(b4k);
    expect(b4k).toBe(Math.ceil((4096 + 16) / 3) * 4 + 480 + 152);

    const b16k = paddedRelayWireBytes(4093, 1);
    expect(paddedRelayWireBytes(14_000, 1)).toBe(b16k);
    expect(paddedRelayWireBytes(16_380, 1)).toBe(b16k);
    expect(b16k).toBe(Math.ceil((16_384 + 16) / 3) * 4 + 480 + 152);

    const b21k = paddedRelayWireBytes(16_381, 1);
    expect(paddedRelayWireBytes(21 * 1024 - 4, 1)).toBe(b21k);
    expect(b21k).toBe(Math.ceil((21 * 1024 + 16) / 3) * 4 + 480 + 152);

    // Multi-recipient overhead scales by +152 B per recipient
    expect(paddedRelayWireBytes(100, 4) - paddedRelayWireBytes(100, 1)).toBe(3 * 152);
    expect(paddedRelayWireBytes(-1)).toBe(Infinity);

    // Cross-check against REAL encryptRelayEnvelope() across all 4 padding buckets!
    const sender = await makePeerIdentity('aaaa1111-1111-4111-8111-111111111111');
    const recip1 = await makePeerIdentity('bbbb2222-2222-4222-8222-222222222222');
    const recip2 = await makePeerIdentity('cccc3333-3333-4333-8333-333333333333');
    for (const payloadLen of [100, 2_000, 5_000, 17_000]) {
      const packet = { kind: 'vfs-test', data: 'x'.repeat(payloadLen) };
      const rawBytes = utf8Bytes(JSON.stringify(packet)).byteLength;
      const env = await encryptRelayEnvelope(packet, {
        room: ROOM_1,
        from: sender.id,
        id: `env-${payloadLen}`,
        seq: 1,
        rosterVersion: 1,
        lane: 'primary',
        recipients: [recip1.entry, recip2.entry],
        sign: sender.sign,
      });
      const actualWireBytes = utf8Bytes(JSON.stringify(env)).byteLength;
      const estimated = paddedRelayWireBytes(rawBytes, 2);
      expect(estimated).toBeGreaterThanOrEqual(actualWireBytes);
      expect(estimated - actualWireBytes).toBeLessThan(160);
    }

    // Default VfsRelayBudget accounts for post-padding wire bytes (e.g. 5 KB raw -> 22.5 KB padded!)
    let now = 10_000;
    const budget = new VfsRelayBudget({ now: () => now, maxFramesPerMin: 100 });
    expect(budget.accountPaddedWireBytes).toBe(true);
    expect(budget.consume(100, now)).toBe(true);
    expect(budget.stats(now).bytesUsed).toBe(paddedRelayWireBytes(100, 1));

    // Fresh window: 5,000 B raw packets pad to 22,500 B -> 900 KiB (921,600 B) admits 40 frames (900,000 B), rejecting #41!
    now += 120_000;
    const max5kFrames = Math.floor(VFS_RELAY_MAX_BYTES_PER_MIN / paddedRelayWireBytes(5_000, 1));
    expect(max5kFrames).toBe(40);
    for (let i = 0; i < max5kFrames; i++) {
      expect(budget.consume(5_000, now)).toBe(true);
    }
    expect(budget.canSend(5_000, now)).toBe(false);
    expect(budget.stats(now).bytesUsed).toBe(max5kFrames * paddedRelayWireBytes(5_000, 1));

    // accountPaddedWireBytes: false disables internal re-padding for callers passing pre-padded wire bytes
    const prePaddedBudget = new VfsRelayBudget({ now: () => now, accountPaddedWireBytes: false });
    expect(prePaddedBudget.consume(b16k, now)).toBe(true);
    expect(prePaddedBudget.stats(now).bytesUsed).toBe(b16k);
  });

  test('VfsEditCoalescer coalesces per-node (300ms WebRTC / 1000ms Relay), caps at 2000ms max window, and flushes on commit/revert/close', async () => {
    let now = 1_000;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const flushes: { nodeId: string; edits: string[]; reason: VfsFlushReason }[] = [];

    const advance = async (ms: number) => {
      now += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.fireAt <= now)
          .sort((a, b) => a[1].fireAt - b[1].fireAt);
        if (due.length === 0) break;
        const [id, t] = due[0];
        timers.delete(id);
        t.fn();
        await Promise.resolve();
      }
    };

    const coalescer = new VfsEditCoalescer<string>({
      transport: 'webrtc',
      now: () => now,
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fireAt: now + ms, fn });
        return id;
      },
      clearTimer: handle => {
        timers.delete(handle as number);
      },
      onFlush: (nodeId, edits, reason) => {
        flushes.push({ nodeId, edits, reason });
      },
    });

    expect(coalescer.intervalMs).toBe(VFS_COALESCE_WEBRTC_MS);

    // Rapid keystrokes on WebRTC coalesce and flush after 300ms quiet period
    coalescer.enqueue('doc-1', 'a');
    await advance(150);
    coalescer.enqueue('doc-1', 'b');
    expect(flushes.length).toBe(0);
    await advance(299);
    expect(flushes.length).toBe(0);
    await advance(1);
    expect(flushes).toEqual([{ nodeId: 'doc-1', edits: ['a', 'b'], reason: 'debounce' }]);

    // Relay mode uses 1,000 ms debounce interval
    coalescer.setTransport('relay');
    expect(coalescer.intervalMs).toBe(VFS_COALESCE_RELAY_MS);
    coalescer.enqueue('doc-1', 'r1');
    await advance(500);
    expect(flushes.length).toBe(1);
    await advance(500);
    expect(flushes[1]).toEqual({ nodeId: 'doc-1', edits: ['r1'], reason: 'debounce' });

    // Continuous typing every 200ms on WebRTC MUST flush at 2,000ms max batch window
    coalescer.setTransport('webrtc');
    const batchStart = now;
    for (let step = 0; step < 10; step++) {
      coalescer.enqueue('doc-2', `k${step}`);
      if (step < 9) await advance(200);
    }
    // 9 * 200ms = 1800ms elapsed; remaining max window is 200ms (less than 300ms debounce)
    await advance(200);
    expect(now - batchStart).toBe(VFS_COALESCE_MAX_BATCH_WINDOW_MS);
    expect(flushes[2]).toEqual({
      nodeId: 'doc-2',
      edits: ['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9'],
      reason: 'max-window',
    });

    // Immediate flush on commit, revert, and close
    coalescer.enqueue('doc-1', 'c1');
    await coalescer.flushCommit('doc-1');
    expect(flushes[3]).toEqual({ nodeId: 'doc-1', edits: ['c1'], reason: 'commit' });

    coalescer.enqueue('doc-1', 'rev1');
    await coalescer.flushRevert('doc-1');
    expect(flushes[4]).toEqual({ nodeId: 'doc-1', edits: ['rev1'], reason: 'revert' });

    coalescer.enqueue('doc-1', 'final1');
    coalescer.enqueue('doc-2', 'final2');
    expect(coalescer.pendingCount()).toBe(2);
    await coalescer.close();
    expect(flushes.slice(5)).toEqual([
      { nodeId: 'doc-1', edits: ['final1'], reason: 'close' },
      { nodeId: 'doc-2', edits: ['final2'], reason: 'close' },
    ]);
    expect(coalescer.hasPending()).toBe(false);
    expectVfsErrorSync(() => coalescer.enqueue('doc-1', 'after-close'), 'VFS_STORAGE_CLOSED');
  });

  test('VfsSyncTracker prevents frontierHash loops, enforces maxRounds, handles retryAfterMs, and applies exponential timeout backoff', () => {
    let now = 50_000;
    const tracker = new VfsSyncTracker({
      maxRounds: 3,
      roundTimeoutMs: 5_000,
      baseRetryMs: 1_000,
      maxBackoffMs: 10_000,
      maxTimeouts: 3,
      now: () => now,
    });

    const F1 = '1'.repeat(64);
    const F2 = '2'.repeat(64);

    // Initial sync eligibility & in-flight deduplication
    expect(tracker.shouldSendHave('peer-1', F1, now)).toBe(true);
    tracker.markHaveSent('peer-1', F1, now);
    expect(tracker.shouldSendHave('peer-1', F1, now)).toBe(false);
    expect(tracker.getPeerState('peer-1')?.inFlight).toBe(true);

    // Matching frontierHash stops ping-pong sync loops immediately
    expect(tracker.recordRemoteHave('peer-1', F1, F1)).toEqual({ matched: true });
    expect(tracker.shouldSendHave('peer-1', F1, now)).toBe(false);

    // Local frontier advances -> peer becomes eligible again
    tracker.notifyFrontierChanged(F2);
    expect(tracker.shouldSendHave('peer-1', F2, now)).toBe(true);

    // Multi-round pagination up to maxRounds (3)
    tracker.markHaveSent('peer-1', F2, now);
    expect(
      tracker.recordOpsReceived('peer-1', { more: true, nextCursor: 'cur-1', currentFrontierHash: F2 }, now),
    ).toEqual({ action: 'continue', cursor: 'cur-1' });
    tracker.markHaveSent('peer-1', F2, now);
    expect(
      tracker.recordOpsReceived('peer-1', { more: true, nextCursor: 'cur-2', currentFrontierHash: F2 }, now),
    ).toEqual({ action: 'continue', cursor: 'cur-2' });
    // Retry-after hint holds cursor and blocks until elapsed
    tracker.markHaveSent('peer-1', F2, now);
    const waitDecision = tracker.recordOpsReceived(
      'peer-1',
      { more: true, nextCursor: 'cur-2', retryAfterMs: 3_000, currentFrontierHash: F2 },
      now,
    );
    expect(waitDecision).toEqual({ action: 'wait', retryAfterMs: 3_000, cursor: 'cur-2' });
    expect(tracker.shouldSendHave('peer-1', F2, now + 1_000)).toBe(false);
    // roundsUsed === 3 === maxRounds -> blocked until reset or new frontier
    expect(tracker.shouldSendHave('peer-1', F2, now + 3_000)).toBe(false);

    // Exponential backoff on unanswered round timeouts + pause after maxTimeouts
    tracker.resetPeer('peer-2');
    tracker.markHaveSent('peer-2', F1, now);
    expect(tracker.collectTimeouts(now + 4_999)).toEqual([]);

    // Timeout #1 -> 1,000 ms backoff
    now += 5_000;
    expect(tracker.collectTimeouts(now)).toEqual([
      { peerId: 'peer-2', consecutiveTimeouts: 1, paused: false, retryAfterMs: 1_000 },
    ]);
    expect(tracker.shouldSendHave('peer-2', F1, now + 999)).toBe(false);
    expect(tracker.shouldSendHave('peer-2', F1, now + 1_000)).toBe(true);

    // Timeout #2 -> 2,000 ms backoff
    now += 1_000;
    tracker.markHaveSent('peer-2', F1, now);
    now += 5_000;
    expect(tracker.collectTimeouts(now)).toEqual([
      { peerId: 'peer-2', consecutiveTimeouts: 2, paused: false, retryAfterMs: 2_000 },
    ]);
    expect(tracker.shouldSendHave('peer-2', F1, now + 1_999)).toBe(false);
    expect(tracker.shouldSendHave('peer-2', F1, now + 2_000)).toBe(true);

    // Timeout #3 == maxTimeouts -> paused until resetPeer (reconnect)
    now += 2_000;
    tracker.markHaveSent('peer-2', F1, now);
    now += 5_000;
    expect(tracker.collectTimeouts(now)).toEqual([
      { peerId: 'peer-2', consecutiveTimeouts: 3, paused: true, retryAfterMs: Infinity },
    ]);
    expect(tracker.shouldSendHave('peer-2', F1, now + 60_000)).toBe(false);

    // Reconnect resets peer cleanly
    tracker.resetPeer('peer-2');
    expect(tracker.shouldSendHave('peer-2', F1, now + 60_000)).toBe(true);

    // Repeating an identical differing remoteFrontierHash after done does NOT re-trigger a sync loop,
    // while a brand-new remoteFrontierHash DOES reopen sync!
    const F3 = '3'.repeat(64);
    const F4 = '4'.repeat(64);
    tracker.recordRemoteHave('peer-3', F3, F1);
    tracker.markHaveSent('peer-3', F1, now);
    expect(tracker.recordOpsReceived('peer-3', { more: false, currentFrontierHash: F1 }, now)).toEqual({ action: 'done' });
    expect(tracker.shouldSendHave('peer-3', F1, now)).toBe(false);
    // Same remote frontier echoed again -> still no loop
    expect(tracker.recordRemoteHave('peer-3', F3, F1)).toEqual({ matched: false });
    expect(tracker.shouldSendHave('peer-3', F1, now)).toBe(false);
    // Peer advances to F4 -> reopens sync cleanly
    expect(tracker.recordRemoteHave('peer-3', F4, F1)).toEqual({ matched: false });
    expect(tracker.shouldSendHave('peer-3', F1, now)).toBe(true);
  });
});
