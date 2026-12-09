import { describe, expect, test } from 'bun:test';
import {
  MAX_RETRACTIONS, MAX_UNRESOLVED_PER_MEMBER, RETRACTION_CHUNK_CHARS, addRetractions, applyRetractions, isRetracted, mayRetract,
  retractTargetKey, retractedStub, retractionSyncChunks, validRetractBody, type RetractBody, type RetractPacket,
} from './retractions';
import { MAX_STORED_MESSAGES } from './history';

const room = 'a'.repeat(36), alice = 'b'.repeat(36), bob = 'c'.repeat(36), device = 'd'.repeat(64), laptop = 'e'.repeat(64);
const uuid = (n: number) => n.toString(16).padStart(36, '0');
const message = (id: string, memberId = alice, attachments?: { sha256: string }[]) => ({
  packet: { body: { kind: 'message' as const, roomId: room, id, deviceId: device, memberId, text: 'secret', at: 1, ...(attachments ? { attachments } : {}) }, signature: 'sig' },
  targets: ['peer'], receipts: [] as string[],
});
const op = (id: string, target: string, memberId = alice): RetractBody => ({ kind: 'retract', roomId: room, id, deviceId: laptop, memberId, at: 2, target });
const packet = (body: RetractBody): RetractPacket => ({ body, signature: 'sig' });

describe('validRetractBody', () => {
  test('accepts the signed shape and refuses others', () => {
    expect(validRetractBody(op(uuid(1), uuid(2)), room)).toBe(true);
    expect(validRetractBody(op(uuid(1), uuid(2)), 'f'.repeat(36))).toBe(false);
    expect(validRetractBody({ ...op(uuid(1), uuid(2)), target: 'nope' }, room)).toBe(false);
    expect(validRetractBody({ ...op(uuid(1), uuid(2)), at: 0 }, room)).toBe(false);
    expect(validRetractBody({ ...op(uuid(1), uuid(2)), kind: 'message' }, room)).toBe(false);
    expect(validRetractBody(null, room)).toBe(false);
  });
});

describe('mayRetract', () => {
  test('the author may, from another device; nobody else may', () => {
    const body = message(uuid(2)).packet.body;
    expect(mayRetract(op(uuid(1), uuid(2)), body)).toBe(true);
    expect(mayRetract(op(uuid(1), uuid(2), bob), body)).toBe(false);
    expect(mayRetract(op(uuid(1), uuid(3)), body)).toBe(false);
  });
});

describe('retractedStub', () => {
  test('keeps the position and drops every piece of content', () => {
    const stub = retractedStub(message(uuid(2), alice, [{ sha256: 'f'.repeat(64) }]));
    expect(isRetracted(stub)).toBe(true);
    expect(stub.packet.body.id).toBe(uuid(2));
    expect(stub.packet.body.at).toBe(1);
    expect(JSON.stringify(stub)).not.toContain('secret');
    expect(JSON.stringify(stub)).not.toContain('f'.repeat(64));
    expect(stub.packet.signature).toBe('');
    expect(stub.targets).toEqual([]);
  });

  test('preserves threadId and surface on retracted stubs while clearing text and attachments', () => {
    const base = message(uuid(2), alice, [{ sha256: 'f'.repeat(64) }]);
    const threaded = {
      ...base,
      packet: {
        ...base.packet,
        body: {
          ...base.packet.body,
          threadId: 'task:11111111-2222-3333-4444-555555555555',
          surface: 'needs-human',
        },
      },
    };
    const stub = retractedStub(threaded);
    expect(isRetracted(stub)).toBe(true);
    expect(stub.packet.body.text).toBe('');
    expect(stub.packet.body.threadId).toBe('task:11111111-2222-3333-4444-555555555555');
    expect(stub.packet.body.surface).toBe('needs-human');
    expect(JSON.stringify(stub)).not.toContain('secret');
  });
});

describe('applyRetractions', () => {
  test('replaces the target in place and leaves the others', () => {
    const { messages, changed } = applyRetractions([message(uuid(1)), message(uuid(2))], [op(uuid(9), uuid(2))]);
    expect(changed).toEqual([uuid(2)]);
    expect(messages.map(m => m.packet.body.id)).toEqual([uuid(1), uuid(2)]);
    expect(messages[0]!.packet.body.text).toBe('secret');
    expect(messages[1]!.packet.body.text).toBe('');
  });
  test('ignores a retraction by another member', () => {
    const { messages, changed } = applyRetractions([message(uuid(2))], [op(uuid(9), uuid(2), bob)]);
    expect(changed).toEqual([]);
    expect(messages[0]!.packet.body.text).toBe('secret');
  });
  test('a forged retraction does not shield the real one', () => {
    const { changed } = applyRetractions([message(uuid(2))], [op(uuid(8), uuid(2), bob), op(uuid(9), uuid(2))]);
    expect(changed).toEqual([uuid(2)]);
  });
  test('running it again changes nothing', () => {
    const first = applyRetractions([message(uuid(2))], [op(uuid(9), uuid(2))]);
    const second = applyRetractions(first.messages, [op(uuid(9), uuid(2))]);
    expect(second.changed).toEqual([]);
    expect(second.messages).toBe(first.messages);
  });
  test('a message that arrives after its retraction is scrubbed too', () => {
    expect(applyRetractions([], [op(uuid(9), uuid(2))]).changed).toEqual([]);
    expect(applyRetractions([message(uuid(2))], [op(uuid(9), uuid(2))]).messages[0]!.packet.body.text).toBe('');
  });
  test('releases only the files nothing else refers to', () => {
    const only = 'a'.repeat(64), shared = 'b'.repeat(64);
    const { released } = applyRetractions([message(uuid(1), alice, [{ sha256: only }, { sha256: shared }]), message(uuid(2), bob, [{ sha256: shared }])], [op(uuid(9), uuid(1))]);
    expect(released).toEqual([only]);
  });
});

describe('addRetractions', () => {
  test('skips duplicates by id and by target', () => {
    const one = packet(op(uuid(1), uuid(2)));
    const { log, added } = addRetractions([one], [one, packet(op(uuid(3), uuid(2)))], [message(uuid(2))]);
    expect(log).toEqual([one]);
    expect(added).toEqual([]);
  });
  test('drops one aimed at a held message by another member', () => {
    expect(addRetractions([], [packet(op(uuid(1), uuid(2), bob))], [message(uuid(2))]).added).toEqual([]);
  });
  test('parks one for an unknown message, up to the cap per member', () => {
    const incoming = Array.from({ length: MAX_UNRESOLVED_PER_MEMBER + 5 }, (_, i) => packet(op(uuid(1000 + i), uuid(5000 + i))));
    const { log } = addRetractions([], incoming, []);
    expect(log.length).toBe(MAX_UNRESOLVED_PER_MEMBER);
    expect(addRetractions(log, [packet(op(uuid(9000), uuid(9001), bob))], []).added.length).toBe(1);
    expect(addRetractions(log, [packet(op(uuid(9002), uuid(9003)))], []).added.length).toBe(0);
  });
  test('held targets are not charged to the cap', () => {
    const held = Array.from({ length: MAX_UNRESOLVED_PER_MEMBER + 5 }, (_, i) => message(uuid(5000 + i)));
    const incoming = held.map((m, i) => packet(op(uuid(1000 + i), m.packet.body.id)));
    expect(addRetractions([], incoming, held).added.length).toBe(held.length);
  });
  test('past the cap the oldest make room', () => {
    const { log } = addRetractions([packet(op(uuid(1), uuid(2)))], [packet(op(uuid(3), uuid(4)))], [], 1);
    expect(log.map(p => p.body.id)).toEqual([uuid(3)]);
  });
  test('past the cap a retraction of a held message stays, however old', () => {
    const { log } = addRetractions([packet(op(uuid(1), uuid(2))), packet(op(uuid(5), uuid(6)))], [packet(op(uuid(3), uuid(4)))], [message(uuid(2))], 2);
    expect(log.map(p => p.body.id)).toEqual([uuid(1), uuid(3)]);
  });
  test('the log can hold a retraction for every message in the window', () => {
    expect(MAX_RETRACTIONS).toBeGreaterThan(MAX_STORED_MESSAGES);
  });
  test('per-target retractions preserve persisted deletions across id reuse, reload stubs, new joiners, and cross-device tie-breaks (#419)', async () => {
    const { supersedes } = await import('./op-choice');
    const sharedId = uuid(77), m1 = message(uuid(2)), m2 = message(uuid(3));
    const del1 = packet(op(sharedId, uuid(2)));
    let del2 = packet({ ...op(sharedId, uuid(3)), at: 3 });
    for (let t = 3; !supersedes(del1, del2); t++) del2 = packet({ ...op(sharedId, uuid(3)), at: t });

    // Reusing one (deviceId, id) across two targets preserves BOTH authorized target deletions in every arrival order,
    // after scrubbing M1 to a persisted stub + reload, and when syncing the resulting log to a newly joined device.
    for (const [first, second] of [[del1, del2], [del2, del1]] as const) {
      const step1 = addRetractions([], [first], [m1, m2], MAX_RETRACTIONS, supersedes);
      const persistedAfter1 = applyRetractions([m1, m2], step1.log.map(p => p.body)).messages;
      // Simulate reload from persisted stubs + persisted retraction log, then arrival of the second retraction.
      const step2 = addRetractions(step1.log, [second], persistedAfter1, MAX_RETRACTIONS, supersedes);
      const persistedAfter2 = applyRetractions(persistedAfter1, step2.log.map(p => p.body)).messages;
      expect(persistedAfter2.every(m => isRetracted(m as { retracted?: true }))).toBe(true);
      expect(step2.log.map(p => p.body.target).sort()).toEqual([uuid(2), uuid(3)].sort());

      // A newly joined device receiving the synced retraction log and fresh copies of [m1, m2] agrees on both deletions.
      const newcomer = addRetractions([], step2.log, [m1, m2], MAX_RETRACTIONS, supersedes);
      const newcomerFold = applyRetractions([m1, m2], newcomer.log.map(p => p.body)).messages;
      expect(newcomerFold.every(m => isRetracted(m as { retracted?: true }))).toBe(true);
    }

    // Two retractions for the SAME (memberId, target) — even from different companion devices and op ids — converge to the lower signed-body hash.
    const companionA = packet({ ...op(uuid(80), uuid(2)), deviceId: 'a'.repeat(64), at: 10 });
    const companionB = packet({ ...op(uuid(81), uuid(2)), deviceId: 'b'.repeat(64), at: 20 });
    const lowerTargetOp = supersedes(companionA, companionB) ? companionB : companionA;
    for (const [first, second] of [[companionA, companionB], [companionB, companionA]] as const) {
      const r1 = addRetractions([], [first], [m1], MAX_RETRACTIONS, supersedes);
      const r2 = addRetractions(r1.log, [second], [m1], MAX_RETRACTIONS, supersedes);
      expect(r2.log).toEqual([lowerTargetOp]);
    }

    // An unauthorized lower-hash retraction targeting another member's held message (qualified or unqualified) is dropped and never evicts a valid retraction.
    const bobMsg = message(uuid(88), bob);
    let invalidLower = packet({ ...op(sharedId, uuid(88)), at: 2 });
    for (let t = 2; !supersedes(del1, invalidLower); t++) invalidLower = packet({ ...op(sharedId, uuid(88)), at: t });
    expect(addRetractions([del1], [invalidLower], [m1, bobMsg], MAX_RETRACTIONS, supersedes).log).toEqual([del1]);

    const invalidQualifiedOnBob = packet({ ...op(uuid(82), uuid(88)), targetDeviceId: bobMsg.packet.body.deviceId, at: 2 });
    expect(addRetractions([del1], [invalidQualifiedOnBob], [m1, bobMsg], MAX_RETRACTIONS, supersedes).log).toEqual([del1]);

    // Same member with two devices (dev1, dev2) authoring colliding message ID uuid(90):
    // both device-qualified deletions coexist in every arrival order, park cleanly when one copy arrives late, and sync both deletions to newcomers.
    const dev1 = '1'.repeat(64), dev2 = '2'.repeat(64), dualId = uuid(90);
    const copy1 = { ...message(dualId, alice), packet: { ...message(dualId, alice).packet, body: { ...message(dualId, alice).packet.body, deviceId: dev1 } } };
    const copy2 = { ...message(dualId, alice), packet: { ...message(dualId, alice).packet, body: { ...message(dualId, alice).packet.body, deviceId: dev2, text: 'from companion' } } };
    const q1 = packet({ ...op(uuid(91), dualId), deviceId: dev1, targetDeviceId: dev1, at: 10 });
    let q2 = packet({ ...op(uuid(92), dualId), deviceId: dev2, targetDeviceId: dev2, at: 11 });
    for (let t = 11; !supersedes(q1, q2); t++) q2 = packet({ ...op(uuid(92), dualId), deviceId: dev2, targetDeviceId: dev2, at: t });
    expect(retractTargetKey(q1.body)).not.toBe(retractTargetKey(q2.body));

    for (const [first, second] of [[q1, q2], [q2, q1]] as const) {
      const s1 = addRetractions([], [first], [copy1, copy2], MAX_RETRACTIONS, supersedes);
      const after1 = applyRetractions([copy1, copy2], s1.log.map(p => p.body)).messages;
      const s2 = addRetractions(s1.log, [second], after1, MAX_RETRACTIONS, supersedes);
      expect(s2.log).toHaveLength(2);
      const newcomer = addRetractions([], s2.log, [copy1, copy2], MAX_RETRACTIONS, supersedes);
      const newcomerFold = applyRetractions([copy1, copy2], newcomer.log.map(p => p.body)).messages;
      expect(newcomerFold.every(m => isRetracted(m as { retracted?: true }))).toBe(true);
    }

    // When copy1 is already held and q2 arrives BEFORE copy2, q2 is parked (not dropped against copy1) and deletes copy2 on arrival.
    const parkedQ2 = addRetractions([], [q2], [copy1], MAX_RETRACTIONS, supersedes);
    expect(parkedQ2.log).toEqual([q2]);
    expect(isRetracted(applyRetractions([copy1, copy2], parkedQ2.log.map(p => p.body)).messages[1] as { retracted?: true })).toBe(true);

    // Migration: an older unqualified receipt (targetDeviceId: undefined) and a newer device-qualified receipt (targetDeviceId: dev2)
    // retain both entries in every arrival order so neither overwrites the other, and duplicate legacy slots normalize by supersedes.
    const legacyUnqualified = packet({ ...op(uuid(93), dualId), deviceId: dev1, at: 5 });
    for (const [first, second] of [[legacyUnqualified, q2], [q2, legacyUnqualified]] as const) {
      const mStep1 = addRetractions([], [first], [copy1, copy2], MAX_RETRACTIONS, supersedes);
      const mAfter1 = applyRetractions([copy1, copy2], mStep1.log.map(p => p.body)).messages;
      const mStep2 = addRetractions(mStep1.log, [second], mAfter1, MAX_RETRACTIONS, supersedes);
      expect(mStep2.log).toHaveLength(2);
      const syncedFold = applyRetractions([copy1, copy2], mStep2.log.map(p => p.body)).messages;
      expect(syncedFold.every(m => isRetracted(m as { retracted?: true }))).toBe(true);
    }
    const legacyDupA = packet({ ...op(uuid(94), dualId), deviceId: dev1, at: 30 });
    const legacyDupB = packet({ ...op(uuid(95), dualId), deviceId: dev2, at: 31 });
    const expectedLegacy = supersedes(legacyDupA, legacyDupB) ? legacyDupB : legacyDupA;
    expect(addRetractions([legacyDupA, legacyDupB], [], [copy1], MAX_RETRACTIONS, supersedes).log).toEqual([expectedLegacy]);
  });
});

describe('retractionSyncChunks', () => {
  test('stays under the chunk size', () => {
    const ops = Array.from({ length: 200 }, (_, i) => packet(op(uuid(i + 1), uuid(i + 1000))));
    const chunks = retractionSyncChunks(room, ops);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flatMap(c => c.ops).length).toBe(200);
    for (const chunk of chunks) expect(JSON.stringify(chunk).length).toBeLessThan(RETRACTION_CHUNK_CHARS + 1000);
  });
  test('nothing to send gives no chunks', () => { expect(retractionSyncChunks(room, [])).toEqual([]); });
});
