import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  canonicalAuditJson,
  computeCommandHash,
  computeRoomAuditEntryHash,
  ROOM_AUDIT_GENESIS_PREV_HASH,
  roomAuditHashPayload,
  verifyRoomAuditChain,
  type RoomAuditEntry,
  type RoomAuditEntryInput,
} from './room-audit-chain';

async function buildChain(inputs: Omit<RoomAuditEntryInput, 'seq'>[], startSeq = 1, startPrevHash: string = ROOM_AUDIT_GENESIS_PREV_HASH): Promise<RoomAuditEntry[]> {
  const entries: RoomAuditEntry[] = [];
  let prevHash = startPrevHash;
  let seq = startSeq;
  for (const input of inputs) {
    const full: RoomAuditEntryInput = { ...input, seq };
    const entryHash = await computeRoomAuditEntryHash(full, prevHash);
    entries.push({ ...full, prevHash, entryHash });
    prevHash = entryHash;
    seq++;
  }
  return entries;
}

describe('room-audit-chain', () => {
  const roomId = '11111111-1111-4111-8111-111111111111';
  const hostMember = '22222222-2222-4222-8222-222222222222';
  const hostDevice = 'a'.repeat(64);
  const guestMember = '33333333-3333-4333-8333-333333333333';
  const guestDevice = 'b'.repeat(64);
  const cmdHash1 = '1'.repeat(64);
  const cmdHash2 = '2'.repeat(64);

  test('canonicalAuditJson is key-order independent and matches Node SHA-256', async () => {
    const a = { b: 2, a: 1, nested: { z: true, y: undefined, x: 'ok' } };
    const b = { nested: { x: 'ok', z: true }, a: 1, b: 2 };
    expect(canonicalAuditJson(a)).toBe(canonicalAuditJson(b));
    expect(await computeCommandHash(a)).toBe(await computeCommandHash(b));
    const nodeHash = createHash('sha256').update(canonicalAuditJson(a), 'utf8').digest('hex');
    expect(await computeCommandHash(a)).toBe(nodeHash);
  });

  test('verifies a valid genesis chain and matches Node SHA-256', async () => {
    const entries = await buildChain([
      {
        roomId,
        at: 1_700_000_000_000,
        action: 'room.create',
        actorMemberId: hostMember,
        actorDeviceId: hostDevice,
        meta: { floor: 'humans-first', historyForNewcomers: false, guestAgentApproval: true },
        cmdHash: cmdHash1,
      },
      {
        roomId,
        at: 1_700_000_001_000,
        action: 'member.admit',
        actorMemberId: hostMember,
        actorDeviceId: hostDevice,
        targetMemberId: guestMember,
        targetDeviceId: guestDevice,
        meta: { kind: 'person', role: 'human' },
        cmdHash: cmdHash2,
      },
    ]);

    const nodeEntry0 = createHash('sha256').update(roomAuditHashPayload(entries[0], ''), 'utf8').digest('hex');
    expect(entries[0].entryHash).toBe(nodeEntry0);

    const verdict = await verifyRoomAuditChain(entries);
    expect(verdict).toEqual({
      ok: true,
      verifiedCount: 2,
      headSeq: 2,
      headHash: entries[1].entryHash,
      anchorSeq: 0,
      anchorHash: '',
    });
  });

  test('verifies an empty chain against genesis or a non-genesis anchor', async () => {
    expect(await verifyRoomAuditChain([])).toEqual({
      ok: true,
      verifiedCount: 0,
      headSeq: 0,
      headHash: '',
      anchorSeq: 0,
      anchorHash: '',
    });

    const anchorHash = 'f'.repeat(64);
    expect(await verifyRoomAuditChain([], { seq: 50, hash: anchorHash })).toEqual({
      ok: true,
      verifiedCount: 0,
      headSeq: 50,
      headHash: anchorHash,
      anchorSeq: 50,
      anchorHash,
    });
  });

  test('verifies a post-prune / paginated slice against an explicit anchor', async () => {
    const full = await buildChain([
      { roomId, at: 1000, action: 'room.create', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'humans-first' }, cmdHash: cmdHash1 },
      { roomId, at: 2000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { historyForNewcomers: true }, cmdHash: cmdHash2 },
      { roomId, at: 3000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'people-and-agents' }, cmdHash: cmdHash2 },
      { roomId, at: 4000, action: 'host.transfer', actorMemberId: hostMember, actorDeviceId: hostDevice, targetMemberId: guestMember, meta: { previousHostMemberId: hostMember }, cmdHash: cmdHash2 },
    ]);

    // Slice after seq 2 verified against entry #2 as anchor
    const anchor = { seq: full[1].seq, hash: full[1].entryHash, roomId };
    const verdict = await verifyRoomAuditChain(full.slice(2), anchor);
    expect(verdict).toEqual({
      ok: true,
      verifiedCount: 2,
      headSeq: 4,
      headHash: full[3].entryHash,
      anchorSeq: 2,
      anchorHash: full[1].entryHash,
    });

    // Without the anchor, seq 3..4 fails because seq != 1
    const withoutAnchor = await verifyRoomAuditChain(full.slice(2));
    expect(withoutAnchor.ok).toBe(false);
  });

  test('detects single-byte tampering in any field, gaps, reordering, and cross-room splicing', async () => {
    const entries = await buildChain([
      { roomId, at: 1000, action: 'room.create', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'humans-first' }, cmdHash: cmdHash1 },
      { roomId, at: 2000, action: 'member.admit', actorMemberId: hostMember, actorDeviceId: hostDevice, targetMemberId: guestMember, targetDeviceId: guestDevice, meta: { kind: 'person' }, cmdHash: cmdHash2 },
      { roomId, at: 3000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { historyForNewcomers: true }, cmdHash: cmdHash2 },
    ]);

    // Tamper timestamp
    const tamperedAt = entries.map((e, i) => (i === 1 ? { ...e, at: e.at + 1 } : e));
    expect(await verifyRoomAuditChain(tamperedAt)).toMatchObject({ ok: false, failedSeq: 2, failedIndex: 1 });

    // Tamper meta
    const tamperedMeta = entries.map((e, i) => (i === 2 ? { ...e, meta: { historyForNewcomers: false } } : e));
    expect(await verifyRoomAuditChain(tamperedMeta)).toMatchObject({ ok: false, failedSeq: 3, failedIndex: 2 });

    // Tamper targetMemberId
    const tamperedTarget = entries.map((e, i) => (i === 1 ? { ...e, targetMemberId: hostMember } : e));
    expect(await verifyRoomAuditChain(tamperedTarget)).toMatchObject({ ok: false, failedSeq: 2, failedIndex: 1 });

    // Tamper cmdHash
    const tamperedCmd = entries.map((e, i) => (i === 0 ? { ...e, cmdHash: cmdHash2 } : e));
    expect(await verifyRoomAuditChain(tamperedCmd)).toMatchObject({ ok: false, failedSeq: 1, failedIndex: 0 });

    // Tamper entryHash (breaks both entry 1 hash and entry 2 prevHash)
    const flipped = entries[0].entryHash.slice(0, 63) + (entries[0].entryHash.endsWith('0') ? '1' : '0');
    const tamperedHash = entries.map((e, i) => (i === 0 ? { ...e, entryHash: flipped } : e));
    expect(await verifyRoomAuditChain(tamperedHash)).toMatchObject({ ok: false, failedSeq: 1, failedIndex: 0 });

    // Sequence gap (delete middle entry)
    expect(await verifyRoomAuditChain([entries[0], entries[2]])).toMatchObject({ ok: false, failedSeq: 3, failedIndex: 1 });

    // Cross-room splice (even with recomputed hash!)
    const otherRoomEntry: RoomAuditEntryInput = {
      seq: 2,
      roomId: '99999999-9999-4999-8999-999999999999',
      at: 2000,
      action: 'settings.update',
      actorMemberId: hostMember,
      actorDeviceId: hostDevice,
      meta: { historyForNewcomers: true },
      cmdHash: cmdHash2,
    };
    const splicedHash = await computeRoomAuditEntryHash(otherRoomEntry, entries[0].entryHash);
    const spliced: RoomAuditEntry = { ...otherRoomEntry, prevHash: entries[0].entryHash, entryHash: splicedHash };
    expect(await verifyRoomAuditChain([entries[0], spliced])).toMatchObject({ ok: false, reason: 'Cross-room entry mismatch', failedSeq: 2 });
  });

  test('rejects invalid anchors', async () => {
    expect((await verifyRoomAuditChain([], { seq: -1, hash: '' })).ok).toBe(false);
    expect((await verifyRoomAuditChain([], { seq: 0, hash: 'a'.repeat(64) })).ok).toBe(false);
    expect((await verifyRoomAuditChain([], { seq: 1, hash: '' })).ok).toBe(false);
    expect((await verifyRoomAuditChain([], { seq: 1, hash: 'not-hex' })).ok).toBe(false);
    expect((await verifyRoomAuditChain([], { seq: 0, hash: '', pinnedHead: { seq: 0, hash: 'a'.repeat(64) } })).ok).toBe(false);
    expect((await verifyRoomAuditChain([], { seq: 0, hash: '', pinnedHead: { seq: 1, hash: 'bad' } })).ok).toBe(false);
  });

  test('detects full rewrite + re-chain when client supplies a previously observed pinnedHead', async () => {
    const original = await buildChain([
      { roomId, at: 1000, action: 'room.create', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'humans-first' }, cmdHash: cmdHash1 },
      { roomId, at: 2000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { historyForNewcomers: true }, cmdHash: cmdHash2 },
      { roomId, at: 3000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'people-and-agents' }, cmdHash: cmdHash2 },
    ]);
    const rewritten = await buildChain([
      { roomId, at: 1000, action: 'room.create', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'humans-first' }, cmdHash: cmdHash1 },
      { roomId, at: 2000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { historyForNewcomers: false }, cmdHash: cmdHash2 },
      { roomId, at: 3000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'people-and-agents' }, cmdHash: cmdHash2 },
    ]);

    // Stateless verification cannot distinguish a fully re-chained keyless rewrite, but pinnedHead catches it!
    expect((await verifyRoomAuditChain(rewritten)).ok).toBe(true);
    const pinned = { seq: original[2].seq, hash: original[2].entryHash };
    expect((await verifyRoomAuditChain(original, { seq: 0, hash: '', roomId, pinnedHead: pinned })).ok).toBe(true);
    expect(await verifyRoomAuditChain(rewritten, { seq: 0, hash: '', roomId, pinnedHead: pinned })).toMatchObject({
      ok: false,
      failedSeq: 3,
      failedIndex: 2,
    });
  });

  test('allowRedactedGaps verifies member-filtered slices with omitted host-only rows while still catching tampering', async () => {
    const full = await buildChain([
      { roomId, at: 1000, action: 'room.create', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'humans-first' }, cmdHash: cmdHash1 },
      { roomId, at: 2000, action: 'member.block', actorMemberId: hostMember, actorDeviceId: hostDevice, targetDeviceId: guestDevice, meta: { reason: 'blocked' }, cmdHash: cmdHash2 },
      { roomId, at: 3000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { historyForNewcomers: true }, cmdHash: cmdHash2 },
      { roomId, at: 4000, action: 'host.transfer', actorMemberId: hostMember, actorDeviceId: hostDevice, targetMemberId: guestMember, meta: { previousHostMemberId: hostMember }, cmdHash: cmdHash2 },
    ]);
    const memberFiltered = [full[0], full[2], full[3]]; // seq 2 redacted

    // Strict mode rejects the gap
    expect((await verifyRoomAuditChain(memberFiltered)).ok).toBe(false);
    // Filtered member mode verifies every entry and contiguous runs (seq 3 -> 4)
    expect(await verifyRoomAuditChain(memberFiltered, { seq: 0, hash: '', roomId, allowRedactedGaps: true })).toEqual({
      ok: true,
      verifiedCount: 3,
      headSeq: 4,
      headHash: full[3].entryHash,
      anchorSeq: 0,
      anchorHash: '',
    });
    // Still catches tampering on any visible entry
    const tampered = [full[0], { ...full[2], meta: { historyForNewcomers: false } }, full[3]];
    expect(await verifyRoomAuditChain(tampered, { seq: 0, hash: '', roomId, allowRedactedGaps: true })).toMatchObject({
      ok: false,
      failedSeq: 3,
    });
  });

  test('redactedLinks bridges omitted host-only rows and catches un-rechained deletions; pinnedHead catches truncation and deleted pinned rows', async () => {
    const full = await buildChain([
      { roomId, at: 1000, action: 'room.create', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { floor: 'humans-first' }, cmdHash: cmdHash1 },
      { roomId, at: 2000, action: 'member.block', actorMemberId: hostMember, actorDeviceId: hostDevice, targetDeviceId: guestDevice, meta: { reason: 'blocked' }, cmdHash: cmdHash2 },
      { roomId, at: 3000, action: 'settings.update', actorMemberId: hostMember, actorDeviceId: hostDevice, meta: { historyForNewcomers: true }, cmdHash: cmdHash2 },
      { roomId, at: 4000, action: 'host.transfer', actorMemberId: hostMember, actorDeviceId: hostDevice, targetMemberId: guestMember, meta: { previousHostMemberId: hostMember }, cmdHash: cmdHash2 },
    ]);

    // Bridging seq 2 via hash-only redactedLinks verifies full chain continuity
    const memberEntries = [full[0], full[2], full[3]];
    const redactedLinks = [{ seq: full[1].seq, prevHash: full[1].prevHash, entryHash: full[1].entryHash }];
    expect(await verifyRoomAuditChain(memberEntries, { seq: 0, hash: '', roomId, redactedLinks })).toEqual({
      ok: true,
      verifiedCount: 3,
      headSeq: 4,
      headHash: full[3].entryHash,
      anchorSeq: 0,
      anchorHash: '',
    });

    // If seq 3 is deleted from the DB without a redacted link, redactedLinks verification catches the gap!
    expect(await verifyRoomAuditChain([full[0], full[3]], { seq: 0, hash: '', roomId, redactedLinks })).toMatchObject({
      ok: false,
      failedSeq: 4,
    });

    // Even under allowRedactedGaps, deleting a pinned row (seq 3) is caught!
    const pinnedSeq3 = { seq: full[2].seq, hash: full[2].entryHash };
    expect(
      await verifyRoomAuditChain([full[0], full[3]], { seq: 0, hash: '', roomId, allowRedactedGaps: true, pinnedHead: pinnedSeq3 }),
    ).toMatchObject({ ok: false, failedSeq: 3 });

    // Truncating history below pinnedHead (e.g. pinned at seq 4, returned head 3) is caught!
    const pinnedSeq4 = { seq: full[3].seq, hash: full[3].entryHash };
    expect(
      await verifyRoomAuditChain(full.slice(0, 3), { seq: 0, hash: '', roomId, pinnedHead: pinnedSeq4 }),
    ).toMatchObject({ ok: false, failedSeq: 4 });

    // A pinnedHead that later becomes a redactedLink (e.g. former host's pinned block after host transfer) still verifies!
    const pinnedRedacted = { seq: full[1].seq, hash: full[1].entryHash };
    expect(
      await verifyRoomAuditChain(memberEntries, { seq: 0, hash: '', roomId, redactedLinks, pinnedHead: pinnedRedacted }),
    ).toMatchObject({ ok: true, headSeq: 4 });

    // Trailing redactedLinks on a bounded page (even with empty entries) verify and advance headSeq/headHash for pagination!
    expect(
      await verifyRoomAuditChain([], { seq: full[0].seq, hash: full[0].entryHash, roomId, redactedLinks, pinnedHead: pinnedRedacted }),
    ).toEqual({
      ok: true,
      verifiedCount: 0,
      headSeq: 2,
      headHash: full[1].entryHash,
      anchorSeq: 1,
      anchorHash: full[0].entryHash,
    });
  });
});
