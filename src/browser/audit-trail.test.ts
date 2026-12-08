import { describe, expect, test } from 'bun:test';
import { installFakeIndexedDB } from './test-indexeddb';
import { claimFence } from './storage';
import { BrowserPeers } from './peers';
import type { RoomStatus } from './protocol';
import {
  MAX_ROSTER_HISTORY,
  appendRosterHistory,
  buildAuditTrail,
  escapeCsvCell,
  exportAuditCsv,
  exportAuditJsonl,
  verifyAuditJsonl,
  type AuditMessageInput,
  type AuditRoomInput,
} from './audit-trail';
import type { TaskPacket } from './board';
import type { DecisionPacket } from './decisions';
import { base64, deviceId as deriveDeviceId, encode } from './protocol';
import {
  canonicalize,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from './relay-crypto';
import type { RetractPacket } from './retractions';
import type { TopicCurationPacket } from './topic-curation';
import type { VfsCommitBody, VfsTreeOpBody } from './vfs/engine';

type TestDevice = {
  id: string;
  memberId: string;
  publicKey: string;
  encPublicKey: string;
  encSig: string;
  sign: (value: unknown) => Promise<string>;
};

async function makeDevice(roomId: string, memberId: string): Promise<TestDevice> {
  const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const id = await deriveDeviceId(publicKey);
  const encKeys = await generateEncKeyPair(true);
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const sign = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
  const encSig = await signEncBinding(sign, { room: roomId, deviceId: id, enc: encPublicKey, encVersion: 1 });
  return { id, memberId, publicKey, encPublicKey, encSig, sign };
}

function toRosterEntry(
  dev: TestDevice,
  role: 'human' | 'agent',
  operatorId?: string,
): RosterEntry {
  return {
    id: dev.id,
    sign: dev.publicKey,
    enc: dev.encPublicKey,
    encVersion: 1,
    encSig: dev.encSig,
    memberId: dev.memberId,
    role,
    ...(operatorId ? { operatorId } : {}),
  };
}

describe('audit-trail', () => {
  const roomId = '11111111-1111-4111-8111-111111111111';
  const aliceId = '22222222-2222-4222-8222-222222222222';
  const bobId = '33333333-3333-4333-8333-333333333333';
  const botId = '44444444-4444-4444-8444-444444444444';

  test('aggregates roster chain, tasks, decisions, topics, VFS, retractions, equivocation, and optional messages deterministically', async () => {
    const aliceDev = await makeDevice(roomId, aliceId);
    const bobDev = await makeDevice(roomId, bobId);
    const bobPhone = await makeDevice(roomId, bobId);
    const botDev = await makeDevice(roomId, botId);

    // Build a 4-version hash-chained SignedRoster
    const r1Body: RosterBody = {
      v: 1, room: roomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000,
      host: aliceDev.id,
      devices: [toRosterEntry(aliceDev, 'human')],
      removed: [],
    };
    const r1 = await signRoster(r1Body, aliceDev.sign);

    const r2Body: RosterBody = {
      v: 1, room: roomId, version: 2, prev: await hashRosterBody(r1.body), at: 1_700_000_002_000,
      host: aliceDev.id,
      devices: [
        toRosterEntry(aliceDev, 'human'),
        toRosterEntry(bobDev, 'human'),
        toRosterEntry(botDev, 'agent', aliceId),
      ],
      removed: [],
    };
    const r2 = await signRoster(r2Body, aliceDev.sign);

    const r3Body: RosterBody = {
      v: 1, room: roomId, version: 3, prev: await hashRosterBody(r2.body), at: 1_700_000_003_000,
      host: aliceDev.id,
      devices: [
        toRosterEntry(aliceDev, 'human'),
        toRosterEntry(bobDev, 'human'),
        toRosterEntry(bobPhone, 'human'),
        toRosterEntry(botDev, 'agent', aliceId),
      ],
      removed: [],
    };
    const r3 = await signRoster(r3Body, aliceDev.sign);

    const r4Body: RosterBody = {
      v: 1, room: roomId, version: 4, prev: await hashRosterBody(r3.body), at: 1_700_000_004_000,
      host: aliceDev.id,
      devices: [
        toRosterEntry(aliceDev, 'human'),
        toRosterEntry(bobDev, 'human'),
        toRosterEntry(botDev, 'agent', aliceId),
      ],
      removed: [{ id: bobPhone.id, at: 1_700_000_004_000, revoked: true }],
    };
    const r4 = await signRoster(r4Body, aliceDev.sign);

    // v5: host transfer from aliceDev -> bobDev (signed by outgoing host aliceDev)
    const r5Body: RosterBody = {
      v: 1, room: roomId, version: 5, prev: await hashRosterBody(r4.body), at: 1_700_000_005_000,
      host: bobDev.id,
      devices: [
        toRosterEntry(aliceDev, 'human'),
        toRosterEntry(bobDev, 'human'),
        toRosterEntry(botDev, 'agent', aliceId),
      ],
      removed: [{ id: bobPhone.id, at: 1_700_000_004_000, revoked: true }],
    };
    const r5 = await signRoster(r5Body, aliceDev.sign);

    // Task ops: create + move to review + remove
    const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const t1Body = {
      kind: 'task' as const, roomId, id: 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_010_000,
      taskId, revision: 1, title: 'Ship audit trail', notes: '', status: 'todo' as const, assigneeId: botId,
    };
    const t2Body = {
      kind: 'task' as const, roomId, id: 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: botDev.id, memberId: botId, at: 1_700_000_011_000,
      taskId, revision: 2, title: 'Ship audit trail', notes: 'Ready for review', status: 'doing' as const, review: true as const, assigneeId: botId,
    };
    const taskOps: TaskPacket[] = [
      { body: t2Body, signature: await botDev.sign(t2Body) }, // intentionally shuffled
      { body: t1Body, signature: await aliceDev.sign(t1Body) },
    ];

    // Decision + Vote ops
    const decId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const d1Body = {
      kind: 'decision' as const, roomId, id: 'bbbb0001-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deviceId: botDev.id, memberId: botId, at: 1_700_000_020_000,
      createdBy: botId, decisionId: decId, revision: 1, question: 'Export format?', context: '',
      mode: 'choice' as const,
      options: [
        { id: 'jsonl', label: 'JSONL + CSV', addedBy: botId },
        { id: 'pdf', label: 'PDF only', addedBy: botId },
      ],
      askAgents: true, closesAt: null, state: 'open' as const,
    };
    const v1Body = {
      kind: 'vote' as const, roomId, id: 'bbbb0002-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_021_000,
      createdBy: botId, decisionId: decId, revision: 1, optionId: 'jsonl', comment: 'Great for compliance',
    };
    const v2Body = {
      kind: 'vote' as const, roomId, id: 'bbbb0003-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deviceId: botDev.id, memberId: botId, at: 1_700_000_022_000,
      createdBy: botId, decisionId: decId, revision: 1, optionId: 'jsonl', comment: 'Machine-verifiable',
    };
    const d2Body = {
      ...d1Body,
      id: 'bbbb0004-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_023_000,
      revision: 2, state: 'closed' as const,
      outcome: { result: 'decided' as const, optionIds: ['jsonl'], tally: { jsonl: 1, pdf: 0 }, voters: 1, people: 2 },
      counted: [{ vote: v1Body.id, memberId: aliceId, optionId: 'jsonl' }],
    };
    const decisionOps: DecisionPacket[] = [
      { body: d1Body, signature: await botDev.sign(d1Body) },
      { body: v1Body, signature: await aliceDev.sign(v1Body) },
      { body: v2Body, signature: await botDev.sign(v2Body) },
      { body: d2Body, signature: await aliceDev.sign(d2Body) },
    ];

    // Topic curation ops
    const tcBody = {
      kind: 'topic-assign' as const, roomId, id: 'cccc0001-cccc-4ccc-8ccc-cccccccccccc',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_030_000,
      targetKind: 'task' as const, targetId: taskId, topicTag: 'security/audit', revision: 1,
    };
    const topicCurationOps: TopicCurationPacket[] = [
      { body: tcBody, signature: await aliceDev.sign(tcBody) },
    ];

    // VFS tree op + commit
    const docNodeId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const vfsTreeOps: (VfsTreeOpBody & { verifiedByEngine: true })[] = [
      {
        v: 1, opId: 'dddd0001-dddd-4ddd-8ddd-dddddddddddd', epoch: 1,
        kind: 'vfs-tree-op', roomId, nodeId: docNodeId,
        deviceId: aliceDev.id, memberId: aliceId, seq: 1, lamport: 1, at: 1_700_000_040_000,
        visibility: 'room', parents: [],
        action: { t: 'create', nodeKind: 'doc', parentId: 'root', path: 'specs/audit.md' },
        verifiedByEngine: true,
      },
    ];
    const vfsCommits: (VfsCommitBody & { verifiedByEngine: true })[] = [
      {
        v: 1, opId: 'eeee0002-eeee-4eee-8eee-eeeeeeeeeeee', epoch: 1,
        kind: 'vfs-commit', roomId, nodeId: docNodeId,
        deviceId: botDev.id, memberId: botId, seq: 1, lamport: 2, at: 1_700_000_041_000,
        visibility: 'room', commitId: 'eeee0001-eeee-4eee-8eee-eeeeeeeeeeee', scope: 'doc',
        parentCommits: [], docFrontier: [], docRev: 'rev1', path: 'specs/audit.md',
        message: 'Add Layer 1 spec',
        verifiedByEngine: true,
      },
    ];

    // Messages (including equivocation by bobDev on seq 2 + retracted stub)
    const m1Body = {
      kind: 'message' as const, roomId, id: 'ffff0001-ffff-4fff-8fff-ffffffffffff',
      deviceId: aliceDev.id, memberId: aliceId, text: 'Hello room', at: 1_700_000_050_000, seq: 1,
    };
    const m2aBody = {
      kind: 'message' as const, roomId, id: 'ffff0002-ffff-4fff-8fff-ffffffffffff',
      deviceId: bobDev.id, memberId: bobId, text: 'Version A', at: 1_700_000_051_000, seq: 2,
    };
    const m2bBody = {
      kind: 'message' as const, roomId, id: 'ffff0003-ffff-4fff-8fff-ffffffffffff',
      deviceId: bobDev.id, memberId: bobId, text: 'Version B', at: 1_700_000_052_000, seq: 2,
    };
    const messages: AuditMessageInput[] = [
      { packet: { body: m1Body, signature: await aliceDev.sign(m1Body) } },
      { packet: { body: m2aBody, signature: await bobDev.sign(m2aBody) } },
      { packet: { body: m2bBody, signature: await bobDev.sign(m2bBody) } },
      { packet: { body: { ...m1Body, id: 'ffff0004-ffff-4fff-8fff-ffffffffffff', text: '', seq: 2, at: 1_700_000_053_000 }, signature: '' }, retracted: true },
    ];

    // Retraction op
    const retractBody = {
      kind: 'retract' as const, roomId, id: '99990001-9999-4999-8999-999999999999',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_054_000,
      target: 'ffff0004-ffff-4fff-8fff-ffffffffffff', targetDeviceId: aliceDev.id, seq: 2,
    };
    const retractOps: RetractPacket[] = [
      { body: retractBody, signature: await aliceDev.sign(retractBody) },
    ];

    const input: AuditRoomInput = {
      roomId,
      roomTitle: 'Audit Test Room',
      ownerId: aliceId,
      members: [
        { id: aliceId, name: 'Alice', role: 'human' },
        { id: bobId, name: 'Bob', role: 'human' },
        { id: botId, name: 'AuditBot', role: 'agent', operatorId: aliceId },
      ],
      rosterHistory: [r3, r1, r5, r4, r2], // intentionally shuffled
      taskOps,
      decisionOps,
      topicCurationOps,
      retractOps,
      vfsTreeOps,
      vfsCommits,
      messages,
    };

    // Default: messages excluded, proofs excluded
    const trail = await buildAuditTrail(input);
    expect(trail.coverage.localOnly).toBe(true);
    expect(trail.coverage.rosterSnapshots).toBe(5);
    expect(trail.coverage.rosterChainContinuous).toBe(true);
    expect(trail.coverage.earliestRosterVersion).toBe(1);
    expect(trail.coverage.latestRosterVersion).toBe(5);
    expect(trail.coverage.messagesIncluded).toBe(false);
    expect(trail.coverage.messagesTotal).toBe(4);
    expect(trail.coverage.hasVfs).toBe(true);

    // No chat messages by default
    expect(trail.entries.some(e => e.category === 'messages')).toBe(false);
    // No proofs by default
    expect(trail.entries.every(e => e.proof === undefined)).toBe(true);
    // Sequential 1..N
    expect(trail.entries.map(e => e.seq)).toEqual(trail.entries.map((_, i) => i + 1));

    // Membership chain-verified events
    const membership = trail.entries.filter(e => e.category === 'membership');
    expect(membership.every(e => e.verification === 'chain-verified')).toBe(true);
    expect(membership.map(e => e.action)).toEqual([
      'roster.genesis',
      'member.join',
      'member.join',
      'device.add',
      'device.revoke',
      'host.transfer',
    ]);
    const transfer = membership.find(e => e.action === 'host.transfer');
    expect(transfer?.actorId).toBe(aliceId);
    expect(transfer?.targetId).toBe(bobDev.id);

    // Agent attribution always carries operatorId & operatorName
    const botTaskUpdate = trail.entries.find(e => e.action === 'task.update');
    expect(botTaskUpdate).toBeDefined();
    expect(botTaskUpdate?.actorRole).toBe('agent');
    expect(botTaskUpdate?.operatorId).toBe(aliceId);
    expect(botTaskUpdate?.operatorName).toBe('Alice');
    expect(botTaskUpdate?.verification).toBe('verified');
    expect(botTaskUpdate?.summary).toContain('todo → review');

    // Decision vote vs agent advice
    expect(trail.entries.find(e => e.action === 'decision.vote')?.actorRole).toBe('human');
    expect(trail.entries.find(e => e.action === 'decision.advise')?.actorRole).toBe('agent');
    expect(trail.entries.find(e => e.action === 'decision.close')?.summary).toContain('decided: JSONL + CSV');

    // Topics, Documents, Moderation (retraction + equivocation)
    expect(trail.entries.find(e => e.category === 'topics')?.action).toBe('topic.assign');
    expect(trail.entries.filter(e => e.category === 'documents').map(e => e.action)).toEqual(['doc.create', 'doc.commit']);
    const mod = trail.entries.filter(e => e.category === 'moderation');
    expect(mod.map(e => e.action)).toEqual(['security.equivocation', 'message.retract']);
    expect(mod.every(e => e.verification === 'verified')).toBe(true);

    // Determinism: running twice produces identical JSON
    const trailAgain = await buildAuditTrail(input);
    expect(trailAgain).toEqual(trail);

    // With includeMessages: true and includeProofs: true
    const full = await buildAuditTrail(input, { includeMessages: true, includeProofs: true });
    expect(full.coverage.messagesIncluded).toBe(true);
    const msgEntries = full.entries.filter(e => e.category === 'messages');
    expect(msgEntries).toHaveLength(4);
    expect(msgEntries.filter(e => e.action === 'message.post').every(e => e.verification === 'verified')).toBe(true);
    expect(msgEntries.find(e => e.action === 'message.retracted-stub')?.verification).toBe('unverified');
    expect(full.entries.every(e => e.proof !== undefined)).toBe(true);
  });

  test('marks tampered signatures as unverified and detects non-consecutive roster gaps', async () => {
    const aliceDev = await makeDevice(roomId, aliceId);
    const r1 = await signRoster({
      v: 1, room: roomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000,
      host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: [],
    }, aliceDev.sign);
    const r3 = await signRoster({
      v: 1, room: roomId, version: 3, prev: 'a'.repeat(64), at: 1_700_000_003_000,
      host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: [{ id: 'f'.repeat(64), at: 1_700_000_003_000, revoked: false }],
    }, aliceDev.sign);

    const taskBody = {
      kind: 'task' as const, roomId, id: 'aaaa0099-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_005_000,
      taskId: 'aaaa0099-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1, title: 'Tampered', notes: '', status: 'todo' as const, assigneeId: null,
    };
    const validSig = await aliceDev.sign(taskBody);
    const tamperedTask: TaskPacket = {
      body: { ...taskBody, title: 'Tampered AFTER signing' },
      signature: validSig,
    };

    const trail = await buildAuditTrail({
      roomId,
      ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }],
      rosterHistory: [r1, r3],
      taskOps: [tamperedTask],
    });

    expect(trail.coverage.rosterChainContinuous).toBe(false);
    expect(trail.entries.find(e => e.action === 'roster.genesis')?.verification).toBe('chain-verified');
    expect(trail.entries.find(e => e.action === 'device.remove')?.verification).toBe('verified');
    expect(trail.entries.find(e => e.action === 'task.create')?.verification).toBe('unverified');
  });

  test('a roster without the head mark after a marked one shows as refused across a version gap, as everywhere else', async () => {
    const aliceDev = await makeDevice(roomId, aliceId);
    // As the released code signs a roster: no head mark, no head.
    const legacy = async (version: number) => {
      const body = canonicalize({ v: 1 as const, room: roomId, version, prev: version === 1 ? '0'.repeat(64) : 'a'.repeat(64), at: 1_700_000_000_000 + version * 1000,
        host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: version === 1 ? [] : [{ id: 'f'.repeat(64), at: 1_700_000_003_000, revoked: false }] });
      return { body, signature: await aliceDev.sign(body) } as SignedRoster;
    };
    const r1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000, host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: [] }, aliceDev.sign);
    const old3 = await legacy(3);
    expect(r1.body.hv).toBe(1);
    const after = await buildAuditTrail({ roomId, ownerId: aliceId, members: [{ id: aliceId, name: 'Alice', role: 'human' }], rosterHistory: [r1, old3] });
    expect(after.entries.find(e => e.action === 'device.remove')?.verification).toBe('unverified');
    expect(after.coverage.rosterSnapshots).toBe(1);
    // Before any marked roster, one from the released code still verifies on its own.
    const before = await buildAuditTrail({ roomId, ownerId: aliceId, members: [{ id: aliceId, name: 'Alice', role: 'human' }], rosterHistory: [await legacy(1), old3] });
    expect(before.entries.find(e => e.action === 'device.remove')?.verification).toBe('verified');
  });

  test('exports and verifies signed hash-chained JSONL and detects tampering', async () => {
    const aliceDev = await makeDevice(roomId, aliceId);
    const r1 = await signRoster({
      v: 1, room: roomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000,
      host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: [],
    }, aliceDev.sign);
    const taskBody = {
      kind: 'task' as const, roomId, id: 'aaaa0010-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_010_000,
      taskId: 'aaaa0010-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1, title: 'Check hash chain', notes: '', status: 'todo' as const, assigneeId: null,
    };
    const trail = await buildAuditTrail({
      roomId,
      roomTitle: 'Signed Export Room',
      ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }],
      rosterHistory: [r1],
      taskOps: [{ body: taskBody, signature: await aliceDev.sign(taskBody) }],
    }, { includeProofs: true });

    const exported = await exportAuditJsonl(trail, {
      exportedAt: 1_700_000_100_000,
      exporterDeviceId: aliceDev.id,
      exporterMemberId: aliceId,
      includeProofs: true,
      rosterChain: [r1],
      sign: aliceDev.sign,
    });

    expect(exported.signed).toBe(true);
    expect(exported.eventCount).toBe(2);

    const verified = await verifyAuditJsonl(exported.content, { exporterPublicKey: aliceDev.publicKey });
    expect(verified).toEqual({
      ok: true,
      roomId,
      eventCount: 2,
      chainHash: exported.chainHash,
      status: 'verified',
      signed: true,
      signatureVerified: true,
    });

    // Accepts CRLF and optional leading UTF-8 BOM (N-r3-3)
    expect(await verifyAuditJsonl(`\uFEFF${exported.content.replaceAll('\n', '\r\n')}`, { exporterPublicKey: aliceDev.publicKey })).toEqual(verified);

    // Without exporterPublicKey -> reports 'integrity-only', signed: false, never 'verified'
    const integrityOnly = await verifyAuditJsonl(exported.content);
    expect(integrityOnly).toEqual({
      ok: true,
      roomId,
      eventCount: 2,
      chainHash: exported.chainHash,
      status: 'integrity-only',
      signed: false,
      signatureVerified: false,
    });

    // Stripped signature MUST fail closed when exporterPublicKey is provided
    const strippedLines = exported.content.trim().split('\n');
    const footerObj = JSON.parse(strippedLines.at(-1)!) as Record<string, unknown>;
    delete footerObj.signature;
    const stripped = [...strippedLines.slice(0, -1), JSON.stringify(footerObj)].join('\n') + '\n';
    const strippedCheck = await verifyAuditJsonl(stripped, { exporterPublicKey: aliceDev.publicKey });
    expect(strippedCheck.ok).toBe(false);

    // Tamper with an event summary -> hash chain fails
    const tampered = exported.content.replace('Check hash chain', 'Tampered task');
    const badChain = await verifyAuditJsonl(tampered, { exporterPublicKey: aliceDev.publicKey });
    expect(badChain.ok).toBe(false);

    // Wrong exporter public key -> fails closed (deviceId mismatch + signature check)
    const otherDev = await makeDevice(roomId, bobId);
    const badSig = await verifyAuditJsonl(exported.content, { exporterPublicKey: otherDev.publicKey });
    expect(badSig.ok).toBe(false);
  });

  test('enforces S1 (non-genesis roster not chain-verified), S2 (forged roster & memberId spoof), N1 (includeMessages:false filter), and S4 (semicolon CSV)', async () => {
    const aliceDev = await makeDevice(roomId, aliceId);
    const botDev = await makeDevice(roomId, botId);
    const malloryDev = await makeDevice(roomId, aliceId);

    // S1: lone non-genesis roster v37 is NOT chain-verified
    const v37 = await signRoster({
      v: 1, room: roomId, version: 37, prev: 'c'.repeat(64), at: 1_700_000_037_000,
      host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: [],
    }, aliceDev.sign);
    const nonGenTrail = await buildAuditTrail({ roomId, rosterHistory: [v37] });
    expect(nonGenTrail.coverage.rosterReachesGenesis).toBe(false);
    expect(nonGenTrail.coverage.rosterChainContinuous).toBe(false);
    expect(nonGenTrail.entries[0]?.verification).toBe('verified');

    // S2: forged roster v2 must NEVER lend Mallory's key, and bot signing as Alice must NOT be verified as Alice
    const r1 = await signRoster({
      v: 1, room: roomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000,
      host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human'), toRosterEntry(botDev, 'agent', aliceId)], removed: [],
    }, aliceDev.sign);
    const r2Forged = await signRoster({
      v: 1, room: roomId, version: 2, prev: await hashRosterBody(r1.body), at: 1_700_000_002_000,
      host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human'), toRosterEntry(botDev, 'agent', aliceId), toRosterEntry(malloryDev, 'human')], removed: [],
    }, malloryDev.sign);
    const malloryTask = {
      kind: 'task' as const, roomId, id: 'aaaa0031-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: malloryDev.id, memberId: aliceId, at: 1_700_000_005_000,
      taskId: 'aaaa0031-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1, title: 'Forged roster op', notes: '', status: 'todo' as const, assigneeId: null,
    };
    const spoofedTask = {
      kind: 'task' as const, roomId, id: 'aaaa0032-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: botDev.id, memberId: aliceId, at: 1_700_000_006_000,
      taskId: 'aaaa0032-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1, title: 'Spoofed author op', notes: '', status: 'todo' as const, assigneeId: null,
    };
    const s2Trail = await buildAuditTrail({
      roomId,
      ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }, { id: botId, name: 'Bot', role: 'agent', operatorId: aliceId }],
      rosterHistory: [r1, r2Forged],
      taskOps: [
        { body: malloryTask, signature: await malloryDev.sign(malloryTask) },
        { body: spoofedTask, signature: await botDev.sign(spoofedTask) },
      ],
    });
    expect(s2Trail.entries.find(e => e.targetId === malloryTask.taskId)?.verification).toBe('unverified');
    const spoofEntry = s2Trail.entries.find(e => e.targetId === spoofedTask.taskId)!;
    expect(spoofEntry.verification).toBe('unverified');
    expect(spoofEntry.actorId).toBe(botId);

    // S4: CSV formula neutralization across semicolon delimiter (pt-BR Excel)
    expect(escapeCsvCell('Bob;=1+1;')).toBe(`"Bob;'=1+1;"`);
    expect(escapeCsvCell('x;\t=CMD()')).toBe(`"x;'\t'=CMD()"`);

    // N1: exportAuditJsonl({ includeMessages: false }) strips messages even if trail included them
    const msgBody = {
      kind: 'message' as const, roomId, id: 'ffff0099-ffff-4fff-8fff-ffffffffffff',
      deviceId: aliceDev.id, memberId: aliceId, text: 'secret chat text', at: 1_700_000_010_000, seq: 1,
    };
    const withMsgTrail = await buildAuditTrail({
      roomId,
      rosterHistory: [r1],
      messages: [{ packet: { body: msgBody, signature: await aliceDev.sign(msgBody) } }],
    }, { includeMessages: true });
    const filteredExport = await exportAuditJsonl(withMsgTrail, { includeMessages: false, exportedAt: 1_700_000_020_000 });
    expect(filteredExport.eventCount).toBe(1);
    expect(filteredExport.content).not.toContain('secret chat text');
    const manifest = JSON.parse(filteredExport.content.split('\n')[0]!) as { includeMessages: boolean; coverage: { messagesIncluded: boolean } };
    expect(manifest.includeMessages).toBe(false);
    expect(manifest.coverage.messagesIncluded).toBe(false);
  });

  test('enforces Round-2 and Round-3 security and fidelity guarantees (R2-S1..S4, R3-S2..S3, N-r2-1..3, N-r3-3)', async () => {
    const alice = await makeDevice(roomId, aliceId);
    const bob = await makeDevice(roomId, bobId);
    const carolId = '77777777-7777-4777-8777-777777777777';
    const daveId = '88888888-8888-4888-8888-888888888888';
    const carol = await makeDevice(roomId, carolId);
    const dave = await makeDevice(roomId, daveId);

    const r1 = await signRoster({
      v: 1, room: roomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000,
      host: alice.id, devices: [toRosterEntry(alice, 'human'), toRosterEntry(bob, 'human')], removed: [],
    }, alice.sign);
    const t1: TaskPacket['body'] = {
      kind: 'task', roomId, id: 'aaaa1001-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: alice.id, memberId: aliceId, at: 1_700_000_010_000,
      taskId: 'bbbb1001-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1,
      title: 'Pay; -10% invoice', notes: '', status: 'todo', assigneeId: null,
    };
    const trail = await buildAuditTrail({
      roomId, ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }, { id: bobId, name: 'Bob', role: 'human' }],
      rosterHistory: [r1],
      taskOps: [{ body: t1, signature: await alice.sign(t1) }],
    }, { includeProofs: true });

    // R2-S1 & N-r2-3: duplicate-key JSONL line and malformed footer signature fail closed
    const genuineJsonl = await exportAuditJsonl(trail, {
      exportedAt: 1_700_000_100_000, exporterDeviceId: bob.id, exporterMemberId: bobId,
      includeProofs: true, rosterChain: [r1], sign: bob.sign,
    });
    const lines = genuineJsonl.content.trim().split('\n');
    const idx = lines.findIndex(l => l.includes('"action":"task.create"'));
    lines[idx] = lines[idx]!.replace('{', '{"summary":"Fake",');
    expect((await verifyAuditJsonl(`${lines.join('\n')}\n`, { exporterPublicKey: bob.publicKey })).ok).toBe(false);
    const junkSig = genuineJsonl.content.replace(/"signature":"[^"]+"/, '"signature":"x"');
    expect((await verifyAuditJsonl(junkSig)).ok).toBe(false);

    // R2-S2: host transfer inside a roster history gap [v1, v3, v4] stays verified
    const r2 = await signRoster({
      v: 1, room: roomId, version: 2, prev: await hashRosterBody(r1.body), at: 1_700_000_002_000,
      host: bob.id, devices: [toRosterEntry(alice, 'human'), toRosterEntry(bob, 'human')], removed: [],
    }, alice.sign);
    const r3 = await signRoster({
      v: 1, room: roomId, version: 3, prev: await hashRosterBody(r2.body), at: 1_700_000_003_000,
      host: bob.id, devices: [toRosterEntry(alice, 'human'), toRosterEntry(bob, 'human'), toRosterEntry(carol, 'human')], removed: [],
    }, bob.sign);
    const r4 = await signRoster({
      v: 1, room: roomId, version: 4, prev: await hashRosterBody(r3.body), at: 1_700_000_004_000,
      host: bob.id, devices: [toRosterEntry(alice, 'human'), toRosterEntry(bob, 'human'), toRosterEntry(carol, 'human'), toRosterEntry(dave, 'human')], removed: [],
    }, bob.sign);
    const daveTask: TaskPacket['body'] = {
      kind: 'task', roomId, id: 'aaaa2001-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: dave.id, memberId: daveId, at: 1_700_000_020_000,
      taskId: 'bbbb2001-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1,
      title: 'Post-gap task', notes: '', status: 'todo', assigneeId: null,
    };
    const gapTrail = await buildAuditTrail({
      roomId, rosterHistory: [r1, r3, r4],
      taskOps: [{ body: daveTask, signature: await dave.sign(daveTask) }],
    }, { includeProofs: true });
    expect(gapTrail.coverage.rosterSnapshots).toBe(3);
    expect(gapTrail.coverage.rosterChainContinuous).toBe(false);
    expect(gapTrail.entries.find(e => e.action === 'task.create')?.verification).toBe('verified');

    // R2-S3: leave & rejoin with same deviceId keeps pre-leave ops verified under old memberId
    const aliceNewId = '2222aaaa-2222-4222-8222-222222222222';
    const leaveR2 = await signRoster({
      v: 1, room: roomId, version: 2, prev: await hashRosterBody(r1.body), at: 1_700_000_020_000,
      host: bob.id, devices: [toRosterEntry(bob, 'human')], removed: [{ id: alice.id, at: 1_700_000_020_000, revoked: false }],
    }, alice.sign);
    const rejoinR3 = await signRoster({
      v: 1, room: roomId, version: 3, prev: await hashRosterBody(leaveR2.body), at: 1_700_000_030_000,
      host: bob.id, devices: [toRosterEntry(bob, 'human'), { ...toRosterEntry(alice, 'human'), memberId: aliceNewId }], removed: [],
    }, bob.sign);
    const rejoinTrail = await buildAuditTrail({
      roomId,
      members: [{ id: bobId, name: 'Bob', role: 'human' }, { id: aliceNewId, name: 'Alice (rejoined)', role: 'human' }],
      formerMembers: [{ id: aliceId, name: 'Alice', role: 'human' }],
      rosterHistory: [r1, leaveR2, rejoinR3],
      taskOps: [{ body: t1, signature: await alice.sign(t1) }],
    });
    const rejoinTask = rejoinTrail.entries.find(e => e.action === 'task.create')!;
    expect(rejoinTask.actorId).toBe(aliceId);
    expect(rejoinTask.verification).toBe('verified');

    // R4-S1: device removed and re-admitted under the SAME member opens a fresh active interval
    const sameMemberRejoinR3 = await signRoster({
      v: 1, room: roomId, version: 3, prev: await hashRosterBody(leaveR2.body), at: 1_700_000_030_000,
      host: bob.id, devices: [toRosterEntry(bob, 'human'), toRosterEntry(alice, 'human')], removed: [],
    }, bob.sign);
    const duringGapOp: TaskPacket['body'] = {
      ...t1, id: 'aaaa4010-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taskId: 'bbbb4010-aaaa-4aaa-8aaa-aaaaaaaaaaab',
      at: 1_700_000_025_000,
    };
    const afterReAdmitOp: TaskPacket['body'] = {
      ...t1, id: 'aaaa4011-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taskId: 'bbbb4011-aaaa-4aaa-8aaa-aaaaaaaaaaab',
      at: 1_700_000_040_000,
    };
    const sameMemberTrail = await buildAuditTrail({
      roomId,
      members: [{ id: bobId, name: 'Bob', role: 'human' }, { id: aliceId, name: 'Alice', role: 'human' }],
      rosterHistory: [r1, leaveR2, sameMemberRejoinR3],
      taskOps: [
        { body: t1, signature: await alice.sign(t1) },
        { body: duringGapOp, signature: await alice.sign(duringGapOp) },
        { body: afterReAdmitOp, signature: await alice.sign(afterReAdmitOp) },
      ],
    });
    expect(sameMemberTrail.entries.filter(e => e.action === 'task.create').map(e => [e.at, e.verification])).toEqual([
      [1_700_000_010_000, 'verified'],
      [1_700_000_025_000, 'unverified'],
      [1_700_000_040_000, 'verified'],
    ]);

    // R3-S3(a): unsigned status priorMembers cannot let Bob's roster-verified device sign as Alice
    const bobAsAliceOp: TaskPacket['body'] = {
      ...t1, id: 'aaaa4001-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceId: bob.id, memberId: aliceId, at: 1_700_000_020_000,
    };
    const priorSpoofTrail = await buildAuditTrail({
      roomId, ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }, { id: bobId, name: 'Bob', role: 'human' }],
      devices: [{ id: bob.id, memberId: bobId, publicKey: bob.publicKey, priorMembers: [{ memberId: aliceId }] }],
      rosterHistory: [r1],
      taskOps: [{ body: bobAsAliceOp, signature: await bob.sign(bobAsAliceOp) }],
    });
    const priorSpoofEntry = priorSpoofTrail.entries.find(e => e.action === 'task.create')!;
    expect(priorSpoofEntry.actorId).toBe(bobId);
    expect(priorSpoofEntry.verification).toBe('unverified');

    // R4-S2: status devices / formerDevices cannot rebind Bob's roster-verified device to Alice
    const bobRebindViaDevices = await buildAuditTrail({
      roomId, ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }, { id: bobId, name: 'Bob', role: 'human' }],
      devices: [{ id: bob.id, memberId: aliceId, publicKey: bob.publicKey }],
      rosterHistory: [r1],
      taskOps: [{ body: bobAsAliceOp, signature: await bob.sign(bobAsAliceOp) }],
    });
    const bobRebindViaFormer = await buildAuditTrail({
      roomId, ownerId: aliceId,
      members: [{ id: aliceId, name: 'Alice', role: 'human' }, { id: bobId, name: 'Bob', role: 'human' }],
      formerDevices: [{ id: bob.id, memberId: aliceId, publicKey: bob.publicKey }],
      rosterHistory: [r1],
      taskOps: [{ body: bobAsAliceOp, signature: await bob.sign(bobAsAliceOp) }],
    });
    expect(bobRebindViaDevices.entries.find(e => e.action === 'task.create')).toMatchObject({ actorId: bobId, verification: 'unverified' });
    expect(bobRebindViaFormer.entries.find(e => e.action === 'task.create')).toMatchObject({ actorId: bobId, verification: 'unverified' });

    // R3-S3(b): status priorMembers.retiredAt is preserved across a roster gap [r1, r3] so late ops stay unverified
    const lateOldOp: TaskPacket['body'] = {
      ...t1, id: 'aaaa4002-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceId: alice.id, memberId: aliceId, at: 1_700_000_040_000,
    };
    const gapRetireTrail = await buildAuditTrail({
      roomId, ownerId: bobId,
      members: [{ id: bobId, name: 'Bob', role: 'human' }, { id: aliceNewId, name: 'Alice', role: 'human' }],
      devices: [{ id: alice.id, memberId: aliceNewId, publicKey: alice.publicKey, priorMembers: [{ memberId: aliceId, retiredAt: 1_700_000_020_000 }] }],
      rosterHistory: [r1, rejoinR3],
      taskOps: [{ body: lateOldOp, signature: await alice.sign(lateOldOp) }],
    });
    expect(gapRetireTrail.entries.find(e => e.action === 'task.create')?.verification).toBe('unverified');

    // R3-S2: genuine export with a status-derived formerDevice key verifies cleanly
    const v10 = await signRoster({
      v: 1, room: roomId, version: 10, prev: 'a'.repeat(64), at: 1_700_000_010_000,
      host: alice.id, devices: [toRosterEntry(alice, 'human'), toRosterEntry(bob, 'human')],
      removed: [{ id: carol.id, at: 1_700_000_005_000, revoked: false }],
    }, alice.sign);
    const carolOldOp: TaskPacket['body'] = {
      ...t1, id: 'aaaa4003-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceId: carol.id, memberId: carolId, at: 1_700_000_004_000,
    };
    const statusKeyExportTrail = await buildAuditTrail({
      roomId, ownerId: aliceId,
      formerDevices: [{ id: carol.id, memberId: carolId, publicKey: carol.publicKey, retiredAt: 1_700_000_005_000 }],
      rosterHistory: [v10],
      taskOps: [{ body: carolOldOp, signature: await carol.sign(carolOldOp) }],
    }, { includeProofs: true });
    expect(statusKeyExportTrail.entries.find(e => e.action === 'task.create')?.verification).toBe('verified');
    const statusKeyExported = await exportAuditJsonl(statusKeyExportTrail, {
      exportedAt: 1_700_000_100_000, exporterDeviceId: bob.id, exporterMemberId: bobId,
      includeProofs: true, rosterChain: [v10], sign: bob.sign,
    });
    expect((await verifyAuditJsonl(statusKeyExported.content, { exporterPublicKey: bob.publicKey })).ok).toBe(true);

    // N-r2-1: status key not hashing to deviceId cannot verify ops
    const fakeDevId = 'e'.repeat(64);
    const spoofedOp: TaskPacket['body'] = { ...t1, id: 'aaaa3001-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceId: fakeDevId };
    const statusKeyTrail = await buildAuditTrail({
      roomId, ownerId: aliceId,
      formerDevices: [{ id: fakeDevId, memberId: aliceId, publicKey: alice.publicKey }],
      taskOps: [{ body: spoofedOp, signature: await alice.sign(spoofedOp) }],
    });
    expect(statusKeyTrail.entries.find(e => e.action === 'task.create')?.verification).toBe('unverified');

    // N-r2-2: CSV proof column stays valid JSON and byte-exact (no literal ';')
    const csvWithProofs = exportAuditCsv(trail, { includeProofs: true });
    const csvLines = csvWithProofs.trim().split('\n');
    const taskCsvLine = csvLines.find(l => l.includes('task.create'))!;
    const lastQuotedStart = taskCsvLine.lastIndexOf(',"{');
    const rawProofCell = taskCsvLine.slice(lastQuotedStart + 2, -1).replaceAll('""', '"');
    expect(rawProofCell).not.toContain(';');
    const parsedProof = JSON.parse(rawProofCell) as { signature: string; signedPayloadJson: string };
    expect(JSON.parse(parsedProof.signedPayloadJson).title).toBe('Pay; -10% invoice');
  });

  test('escapes formula injection in CSV cells and exports RFC-4180 CSV', async () => {
    expect(escapeCsvCell('=CMD("calc")')).toBe(`"'=CMD(""calc"")"`);
    expect(escapeCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeCsvCell('-SUM(A1:A2)')).toBe("'-SUM(A1:A2)");
    expect(escapeCsvCell('@evil()')).toBe("'@evil()");
    expect(escapeCsvCell('\t=1+1')).toBe("'\t'=1+1");
    expect(escapeCsvCell('\r=1+1')).toBe(`"'\r=1+1"`);
    expect(escapeCsvCell('  =HYPERLINK("http://evil")')).toBe(`"'  =HYPERLINK(""http://evil"")"`);
    expect(escapeCsvCell('plain, "quoted"\ntext')).toBe('"plain, ""quoted""\ntext"');

    const aliceDev = await makeDevice(roomId, aliceId);
    const taskBody = {
      kind: 'task' as const, roomId, id: 'aaaa0020-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: aliceDev.id, memberId: aliceId, at: 1_700_000_020_000,
      taskId: 'aaaa0020-aaaa-4aaa-8aaa-aaaaaaaaaaab', revision: 1, title: '=IMPORTXML("http://evil")', notes: '', status: 'todo' as const, assigneeId: null,
    };
    const trail = await buildAuditTrail({
      roomId,
      ownerId: aliceId,
      members: [{ id: aliceId, name: '+Alice', role: 'human' }],
      devices: [{ id: aliceDev.id, memberId: aliceId, publicKey: aliceDev.publicKey, role: 'human' }],
      taskOps: [{ body: taskBody, signature: await aliceDev.sign(taskBody) }],
    }, { includeProofs: true });

    const csvNoProofs = exportAuditCsv(trail, { includeProofs: false });
    const lines = csvNoProofs.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain(',proof');
    expect(lines[1]).toContain("'+Alice");

    const csvWithProofs = exportAuditCsv(trail, { includeProofs: true });
    expect(csvWithProofs.split('\n')[0]).toContain(',proof');
    expect(csvWithProofs).toContain(taskBody.id);
  });

  test('appendRosterHistory bounds retained snapshots to 64 sorted ascending versions', async () => {
    const aliceDev = await makeDevice(roomId, aliceId);
    let history: SignedRoster[] = [];
    for (let v = 1; v <= 70; v++) {
      const snap = await signRoster({
        v: 1, room: roomId, version: v, prev: '0'.repeat(64), at: 1_700_000_000_000 + v * 1000,
        host: aliceDev.id, devices: [toRosterEntry(aliceDev, 'human')], removed: [],
      }, aliceDev.sign);
      history = appendRosterHistory(history, snap);
    }
    expect(history).toHaveLength(MAX_ROSTER_HISTORY);
    expect(history[0]!.body.version).toBe(7);
    expect(history.at(-1)!.body.version).toBe(70);

    // Re-adding an existing version is idempotent
    const again = appendRosterHistory(history, history.at(-1)!);
    expect(again).toHaveLength(MAX_ROSTER_HISTORY);
    expect(again.at(-1)!.body.version).toBe(70);
  });

  test('BrowserPeers persists verified SignedRoster history across reloads and exposes auditSnapshot', async () => {
    installFakeIndexedDB();
    const persistRoomId = '55555555-5555-4555-8555-555555555555';
    const hostDev = await makeDevice(persistRoomId, aliceId);
    const peerDev = await makeDevice(persistRoomId, bobId);

    const r1 = await signRoster({
      v: 1, room: persistRoomId, version: 1, prev: '0'.repeat(64), at: 1_700_000_001_000,
      host: hostDev.id, devices: [toRosterEntry(hostDev, 'human')], removed: [],
    }, hostDev.sign);
    const r2 = await signRoster({
      v: 1, room: persistRoomId, version: 2, prev: await hashRosterBody(r1.body), at: 1_700_000_002_000,
      host: hostDev.id, devices: [toRosterEntry(hostDev, 'human'), toRosterEntry(peerDev, 'human')], removed: [],
    }, hostDev.sign);

    const fakeApi = { command: async () => ({}) } as never;
    const mkStatus = (roster: SignedRoster): RoomStatus => ({
      roomId: persistRoomId,
      title: 'Persisted Roster Room',
      epoch: 'e1',
      hostOnline: true,
      deviceId: hostDev.id,
      memberId: aliceId,
      ownerId: aliceId,
      members: [
        { id: aliceId, name: 'Alice', role: 'human' },
        ...(roster.body.version >= 2 ? [{ id: bobId, name: 'Bob', role: 'human' as const }] : []),
      ],
      devices: [
        { id: hostDev.id, memberId: aliceId, label: 'Alice browser', publicKey: hostDev.publicKey, admittedAt: 1_700_000_000_000, session: 's1' },
      ],
      formerDevices: [],
      requests: [],
      signals: [],
      iceServers: [],
      roster,
    });

    const fence1 = await claimFence(`fence:${hostDev.id}:${persistRoomId}`);
    const peers1 = new BrowserPeers(fakeApi, persistRoomId, hostDev.id, 's1', () => {}, () => {});
    peers1.fenced(fence1);
    await peers1.load();
    await peers1.update(mkStatus(r1));
    await peers1.update(mkStatus(r2));
    expect(peers1.rosterHistory().map(r => r.body.version)).toEqual([1, 2]);
    await peers1.close();

    // Reload a fresh BrowserPeers instance: previously verified roster v1 & v2 are preserved!
    const fence2 = await claimFence(`fence:${hostDev.id}:${persistRoomId}`);
    const peers2 = new BrowserPeers(fakeApi, persistRoomId, hostDev.id, 's2', () => {}, () => {});
    peers2.fenced(fence2);
    await peers2.load();
    expect(peers2.rosterHistory().map(r => r.body.version)).toEqual([1, 2]);
    await peers2.update(mkStatus(r2));
    const snapshot = peers2.auditSnapshot();
    const trail = await buildAuditTrail(snapshot);
    expect(trail.coverage.rosterSnapshots).toBe(2);
    expect(trail.coverage.rosterChainContinuous).toBe(true);
    expect(trail.entries.map(e => e.action)).toEqual(['roster.genesis', 'member.join']);
    await peers2.close();
  });
});
