import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../src/browser/relay-crypto.ts';
import { VfsError } from '../src/browser/vfs/constants.ts';
import { utf8Bytes } from '../src/browser/vfs/envelope.ts';
import type { VfsRecordPacket } from '../src/browser/vfs/wire.ts';
import { defaultOptions } from './daemon.ts';
import {
  VFS_RPC_DEFAULT_DIFF_MAX_BYTES,
  VFS_RPC_DEFAULT_MUTATION_TTL_MS,
  VFS_RPC_DEFAULT_READ_LIMIT,
  VFS_RPC_MAX_MUTATION_TTL_MS,
  VfsRpcTimeoutError,
  awaitVfsRpcReply,
  isVfsRpcOutboxItem,
  parseVfsOutboxItem,
  sweepStaleVfsRpcReplies,
  vfsRpcReplyPath,
  writeVfsRpcMutation,
  writeVfsRpcQuery,
  writeVfsRpcReply,
  type VfsChangesReplyData,
  type VfsDeleteReplyData,
  type VfsDiffReplyData,
  type VfsHistoryReplyData,
  type VfsListReplyData,
  type VfsPatchReplyData,
  type VfsReadReplyData,
  type VfsRevertReplyData,
  type VfsRpcReply,
  WAITING_FOR_ROSTER_MESSAGE,
  type VfsWriteReplyData,
} from './vfs-rpc.ts';
import {
  openBridgeVfsRuntime,
  type BridgeVfsRpcContext,
  type BridgeVfsRuntime,
} from './vfs-runtime.ts';

// ---------------------------------------------------------------------------
// Test Helpers
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
const openRuntimes: BridgeVfsRuntime[] = [];

function makeTempDir(prefix = 'meshrooms-vfs-rpc-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openRuntimes.length > 0) {
    const rt = openRuntimes.pop()!;
    await rt.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

type TestActor = {
  memberId: string;
  deviceId: string;
  role: 'human' | 'agent';
  signPublicKey: string;
  signKey: CryptoKey;
  signJwk: JsonWebKey;
  encPublicKey: string;
  encPrivateKey: CryptoKey;
  encPrivateJwk: JsonWebKey;
  sign: (value: unknown) => Promise<string>;
  rosterEntry: (roomId: string) => Promise<RosterEntry>;
};

async function createTestActor(role: 'human' | 'agent'): Promise<TestActor> {
  const signPair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const rawSignPub = new Uint8Array(await crypto.subtle.exportKey('raw', signPair.publicKey));
  const signPublicKey = Buffer.from(rawSignPub).toString('base64');
  const deviceId = createHash('sha256').update(rawSignPub).digest('hex');
  const signJwk = await crypto.subtle.exportKey('jwk', signPair.privateKey);

  const encPair = await generateEncKeyPair(true);
  const encPublicKey = await exportRawPublicKey(encPair.publicKey);
  const encPrivateJwk = await crypto.subtle.exportKey('jwk', encPair.privateKey);

  const sign = async (value: unknown): Promise<string> => {
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signPair.privateKey,
      utf8Bytes(JSON.stringify(value)),
    );
    return Buffer.from(sig).toString('base64');
  };

  const memberId = randomUUID().toLowerCase();

  return {
    memberId,
    deviceId,
    role,
    signPublicKey,
    signKey: signPair.privateKey,
    signJwk,
    encPublicKey,
    encPrivateKey: encPair.privateKey,
    encPrivateJwk,
    sign,
    async rosterEntry(roomId: string): Promise<RosterEntry> {
      const encSig = await signEncBinding(sign, {
        room: roomId,
        deviceId,
        enc: encPublicKey,
        encVersion: 1,
      });
      return {
        id: deviceId,
        memberId,
        role,
        sign: signPublicKey,
        enc: encPublicKey,
        encVersion: 1,
        encSig,
      };
    },
  };
}

async function buildSignedRoster(
  roomId: string,
  host: TestActor,
  actors: readonly TestActor[],
  version = 1,
): Promise<SignedRoster> {
  const devices = await Promise.all(actors.map(a => a.rosterEntry(roomId)));
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version,
    prev: '',
    at: Date.now(),
    host: host.deviceId,
    devices,
    removed: [],
  };
  return await signRoster(body, host.sign);
}

function makeRpcCtx(overrides: Partial<BridgeVfsRpcContext> = {}): {
  ctx: BridgeVfsRpcContext;
  broadcasted: VfsRecordPacket[];
  changes: Array<{ op: string; nodeId: string }>;
} {
  const broadcasted: VfsRecordPacket[] = [];
  const changes: Array<{ op: string; nodeId: string }> = [];
  const ctx: BridgeVfsRpcContext = {
    canWrite: true,
    broadcast: packets => {
      broadcasted.push(...packets);
    },
    onVfsChange: (op, nodeId) => {
      changes.push({ op, nodeId });
    },
    ...overrides,
  };
  return { ctx, broadcasted, changes };
}

// ---------------------------------------------------------------------------
// 1. Parser & Schema Validation
// ---------------------------------------------------------------------------

describe('parseVfsOutboxItem & schema validation', () => {
  test('accepts all 5 query ops and all 4 mutation ops with canonical §7.1 optional fields', () => {
    const id = randomUUID().toLowerCase();
    const replyTo = randomUUID().toLowerCase();

    const validItems = [
      { type: 'vfs-query', id, op: 'vfs-list', prefix: 'docs/', includeDeleted: true },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: 'notes.md', targetKind: 'path', rev: 'head', startLine: 1, endLine: 25, maxBytes: 1024 },
      { type: 'vfs-query', id, op: 'vfs-history', nodeIdOrPath: id, targetKind: 'nodeId', limit: 20, before: id },
      { type: 'vfs-query', id, op: 'vfs-diff', nodeIdOrPath: 'notes.md', fromRev: 'prev', toRev: 'head', contextLines: 5, maxBytes: 4096 },
      { type: 'vfs-query', id, op: 'vfs-changes', afterCursor: 3 },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'notes.md', content: 'hello', baseRev: 'f:0123456789abcdef', summary: 'edit', replyTo },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'brand-new.md', content: 'hi', createOnly: true, createdAt: 1_000, expiresAt: 61_000 },
      {
        type: 'vfs-mutation',
        id,
        op: 'vfs-patch',
        nodeIdOrPath: 'notes.md',
        baseRev: 'f:0123456789abcdef',
        edits: [
          { op: 'replace', old: 'a', new: 'b', before: 'x', after: 'y' },
          { op: 'insert_after', anchor: 'b', text: 'c' },
          { op: 'insert_before', anchor: 'b', text: '0' },
          { op: 'append', text: '\nend' },
          { op: 'prepend', text: 'start\n' },
        ],
        summary: 'patch',
        replyTo,
      },
      { type: 'vfs-mutation', id, op: 'vfs-revert', nodeIdOrPath: 'notes.md', toRev: id, baseRev: 'f:0123456789abcdef', summary: 'undo', replyTo },
      { type: 'vfs-mutation', id, op: 'vfs-delete', nodeIdOrPath: 'notes.md', baseRev: 'f:0123456789abcdef', summary: 'remove', replyTo },
    ];

    for (const item of validItems) {
      expect(isVfsRpcOutboxItem(item)).toBe(true);
      const parsed = parseVfsOutboxItem(item);
      expect(parsed.ok).toBe(true);
    }
  });

  test('rejects path-traversal ids, malformed replyTo, unknown ops, bad edits, createOnly+baseRev, and bad bounds', () => {
    const id = randomUUID().toLowerCase();

    expect(isVfsRpcOutboxItem(null)).toBe(false);
    expect(isVfsRpcOutboxItem({ id, text: 'plain chat message' })).toBe(false);
    expect(isVfsRpcOutboxItem({ type: 'task', id })).toBe(false);

    const invalidItems: unknown[] = [
      null,
      'string',
      [],
      { type: 'vfs-query', id: '../escape', op: 'vfs-list' },
      { type: 'vfs-query', id: id.toUpperCase(), op: 'vfs-list' },
      { type: 'vfs-query', id, op: 'vfs-unknown' },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: '' },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: 'a\0b' },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: 'a.md', startLine: 0 },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: 'a.md', startLine: 5, endLine: 2 },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: 'a.md', maxBytes: 0 },
      { type: 'vfs-query', id, op: 'vfs-read', nodeIdOrPath: 'a.md', targetKind: 'other' },
      { type: 'vfs-query', id, op: 'vfs-diff', nodeIdOrPath: 'a.md', fromRev: 'prev', contextLines: 25 },
      { type: 'vfs-query', id, op: 'vfs-diff', nodeIdOrPath: 'a.md', fromRev: 'prev', maxBytes: 0 },
      { type: 'vfs-query', id, op: 'vfs-changes', afterCursor: -5 },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'x', replyTo: 'not-a-uuid' },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'a.md', content: 42 },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'x', createOnly: true, baseRev: 'f:1' },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'x', createOnly: 'yes' },
      { type: 'vfs-mutation', id, op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'x', createdAt: 100, expiresAt: 50 },
      { type: 'vfs-mutation', id, op: 'vfs-patch', nodeIdOrPath: 'a.md', baseRev: 'f:1', edits: [] },
      { type: 'vfs-mutation', id, op: 'vfs-patch', nodeIdOrPath: 'a.md', baseRev: 'f:1', edits: [{ op: 'replace', old: 'a' }] },
      { type: 'vfs-mutation', id, op: 'vfs-revert', nodeIdOrPath: 'a.md', toRev: '', baseRev: 'f:1' },
      { type: 'vfs-mutation', id, op: 'vfs-revert', nodeIdOrPath: 'a.md', toRev: id },
      { type: 'vfs-mutation', id, op: 'vfs-delete', nodeIdOrPath: 'a.md' },
      { type: 'vfs-mutation', id, op: 'vfs-delete', nodeIdOrPath: 'a.md', baseRev: '' },
      { type: 'vfs-other', id, op: 'vfs-list' },
    ];

    for (const item of invalidItems) {
      const parsed = parseVfsOutboxItem(item);
      expect(parsed.ok).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. File-Mailbox Permissions, Symlink Resistance, Ephemeral Unlink & Sweep
// ---------------------------------------------------------------------------

describe('file-mailbox RPC security, permissions, and ephemeral cleanup', () => {
  test('writes queries, mutations, and replies with 0o600 permissions and unlinks reply immediately', async () => {
    const roomDir = makeTempDir();
    const queryHandle = writeVfsRpcQuery(roomDir, { op: 'vfs-list', includeDeleted: false });
    const mutId = randomUUID().toLowerCase();
    const mutHandle = writeVfsRpcMutation(roomDir, {
      id: mutId,
      op: 'vfs-write',
      nodeIdOrPath: 'spec.md',
      content: 'hello',
    }, () => 1_700_000_000_000);

    expect(queryHandle.fileName).toBe(`q-${queryHandle.id}.json`);
    expect(mutHandle.fileName.endsWith(`-${mutId}.json`)).toBe(true);
    expect(mutHandle.request.createdAt).toBe(1_700_000_000_000);
    expect(mutHandle.request.expiresAt).toBe(1_700_000_000_000 + VFS_RPC_DEFAULT_MUTATION_TTL_MS);

    if (process.platform !== 'win32') {
      expect(fs.lstatSync(queryHandle.filePath).mode & 0o777).toBe(0o600);
      expect(fs.lstatSync(mutHandle.filePath).mode & 0o777).toBe(0o600);
    }

    const replyPath = writeVfsRpcReply(roomDir, queryHandle.id, {
      ok: true,
      id: queryHandle.id,
      op: 'vfs-list',
      status: 200,
      data: { roomId: 'room-1', vfsCursor: 0, docs: [], activeEpoch: 1 },
    });
    expect(replyPath).toBe(vfsRpcReplyPath(roomDir, queryHandle.id));
    if (process.platform !== 'win32') {
      expect(fs.lstatSync(replyPath).mode & 0o777).toBe(0o600);
    }

    const reply = await awaitVfsRpcReply<VfsListReplyData>(roomDir, queryHandle.id, 2_000);
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.data.activeEpoch).toBe(1);
    }
    // Zero plaintext resting on disk: reply file MUST be unlinked immediately.
    expect(fs.existsSync(replyPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(replyPath))).toEqual([]);
  });

  test('awaitVfsRpcReply wakes up when reply arrives asynchronously and times out cleanly when absent', async () => {
    const roomDir = makeTempDir();
    const id = randomUUID().toLowerCase();

    setTimeout(() => {
      writeVfsRpcReply(roomDir, id, {
        ok: true,
        id,
        op: 'vfs-changes',
        status: 200,
        data: { events: [], cursor: 7 },
      });
    }, 35);

    const reply = await awaitVfsRpcReply<VfsChangesReplyData>(roomDir, id, { timeoutMs: 2_000, pollMs: 10 });
    expect(reply.ok).toBe(true);
    if (reply.ok) expect(reply.data.cursor).toBe(7);
    expect(fs.existsSync(vfsRpcReplyPath(roomDir, id))).toBe(false);

    const missingId = randomUUID().toLowerCase();
    await expect(awaitVfsRpcReply(roomDir, missingId, { timeoutMs: 60, pollMs: 10 })).rejects.toThrow(
      VfsRpcTimeoutError,
    );
  });

  test('awaitVfsRpcReply unlinks malformed JSON and mismatched-id replies in finally', async () => {
    const roomDir = makeTempDir();
    const badJsonId = randomUUID().toLowerCase();
    const replyDir = path.join(roomDir, 'live', 'vfs-reply');
    fs.mkdirSync(replyDir, { recursive: true, mode: 0o700 });
    const badJsonPath = path.join(replyDir, `${badJsonId}.json`);
    fs.writeFileSync(badJsonPath, '{not valid json', { mode: 0o600 });

    await expect(awaitVfsRpcReply(roomDir, badJsonId, 500)).rejects.toThrow();
    expect(fs.existsSync(badJsonPath)).toBe(false);

    const expectedId = randomUUID().toLowerCase();
    const wrongId = randomUUID().toLowerCase();
    const mismatchPath = writeVfsRpcReply(roomDir, expectedId, {
      ok: true,
      id: wrongId,
      op: 'vfs-list',
      status: 200,
      data: { roomId: 'room-1', vfsCursor: 0, docs: [], activeEpoch: 0 },
    });
    await expect(awaitVfsRpcReply(roomDir, expectedId, 500)).rejects.toThrow(VfsError);
    expect(fs.existsSync(mismatchPath)).toBe(false);
  });

  test('defends against symlink planting on outbox/, live/, live/vfs-reply/, and target files', async () => {
    if (process.platform === 'win32') return;

    const outsideDir = makeTempDir('meshrooms-decoy-');
    const decoyFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(decoyFile, 'DO-NOT-TOUCH', { mode: 0o600 });

    // 1. Symlinked outbox/ directory rejected by CLI writers.
    const room1 = makeTempDir();
    fs.symlinkSync(outsideDir, path.join(room1, 'outbox'));
    expect(() => writeVfsRpcQuery(room1, { op: 'vfs-list' })).toThrow(VfsError);
    expect(() =>
      writeVfsRpcMutation(room1, {
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'a.md',
        content: 'hi',
      }),
    ).toThrow(VfsError);

    // 2. Planted symlink at outbox/q-<id>.json rejected without touching decoy.
    const room2 = makeTempDir();
    fs.mkdirSync(path.join(room2, 'outbox'), { recursive: true, mode: 0o700 });
    const qId = randomUUID().toLowerCase();
    fs.symlinkSync(decoyFile, path.join(room2, 'outbox', `q-${qId}.json`));
    expect(() => writeVfsRpcQuery(room2, { id: qId, op: 'vfs-list' })).toThrow(VfsError);
    expect(fs.readFileSync(decoyFile, 'utf8')).toBe('DO-NOT-TOUCH');

    // 3. Symlinked live/ or live/vfs-reply/ directory rejected by runner & CLI.
    const room3 = makeTempDir();
    fs.mkdirSync(path.join(room3, 'live'), { recursive: true, mode: 0o700 });
    fs.symlinkSync(outsideDir, path.join(room3, 'live', 'vfs-reply'));
    const rId = randomUUID().toLowerCase();
    expect(() =>
      writeVfsRpcReply(room3, rId, {
        ok: true,
        id: rId,
        op: 'vfs-list',
        status: 200,
        data: { roomId: 'room-1', vfsCursor: 0, docs: [], activeEpoch: 0 },
      }),
    ).toThrow(VfsError);
    await expect(awaitVfsRpcReply(room3, rId, 200)).rejects.toThrow(VfsError);

    // 4. Planted symlink at live/vfs-reply/<id>.json:
    //    - Runner `writeVfsRpcReply` replaces it atomically WITHOUT writing to decoyFile!
    const room4 = makeTempDir();
    const replyDir4 = path.join(room4, 'live', 'vfs-reply');
    fs.mkdirSync(replyDir4, { recursive: true, mode: 0o700 });
    const plantedReplyPath = path.join(replyDir4, `${rId}.json`);
    fs.symlinkSync(decoyFile, plantedReplyPath);
    writeVfsRpcReply(room4, rId, {
      ok: true,
      id: rId,
      op: 'vfs-list',
      status: 200,
      data: { roomId: 'room-1', vfsCursor: 0, docs: [], activeEpoch: 1 },
    });
    expect(fs.lstatSync(plantedReplyPath).isFile()).toBe(true);
    expect(fs.lstatSync(plantedReplyPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(decoyFile, 'utf8')).toBe('DO-NOT-TOUCH');

    // 5. Planted symlink at live/vfs-reply/<id>.json read by CLI `awaitVfsRpcReply`:
    //    - Refused (`VFS_STORAGE_FAILED`), planted symlink removed, decoy untouched!
    const cliId = randomUUID().toLowerCase();
    const plantedForCli = path.join(replyDir4, `${cliId}.json`);
    fs.symlinkSync(decoyFile, plantedForCli);
    await expect(awaitVfsRpcReply(room4, cliId, 200)).rejects.toThrow(VfsError);
    expect(fs.lstatSync(plantedForCli, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(decoyFile, 'utf8')).toBe('DO-NOT-TOUCH');
  });

  test('sweepStaleVfsRpcReplies purges stale replies/queries, expired mutations (F3), stale .tmp files (F7), & planted symlinks while preserving fresh items', async () => {
    const roomDir = makeTempDir();
    const nowMs = Date.now();
    const freshId = randomUUID().toLowerCase();
    const staleId = randomUUID().toLowerCase();
    const expiredMutId = randomUUID().toLowerCase();
    const legacyExpiredMutId = randomUUID().toLowerCase();

    const staleQuery = writeVfsRpcQuery(roomDir, { op: 'vfs-list' });
    const freshQuery = writeVfsRpcQuery(roomDir, { op: 'vfs-changes' });
    const unexpiredMut = writeVfsRpcMutation(
      roomDir,
      {
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'keep.md',
        content: 'stay',
      },
      { now: () => nowMs - 45_000, ttlMs: VFS_RPC_DEFAULT_MUTATION_TTL_MS },
    );
    const expiredMut = writeVfsRpcMutation(
      roomDir,
      {
        id: expiredMutId,
        op: 'vfs-write',
        nodeIdOrPath: 'expired.md',
        content: 'too late',
      },
      { now: () => nowMs - 70_000, ttlMs: 30_000 },
    );
    // Legacy queued mutation without `expiresAt` older than `VFS_RPC_MAX_MUTATION_TTL_MS`.
    const legacyMutPath = path.join(roomDir, 'outbox', `000000000000001-${legacyExpiredMutId}.json`);
    fs.writeFileSync(
      legacyMutPath,
      JSON.stringify({
        type: 'vfs-mutation',
        id: legacyExpiredMutId,
        op: 'vfs-write',
        nodeIdOrPath: 'legacy.md',
        content: 'old',
      }),
      { mode: 0o600 },
    );

    const staleReplyPath = writeVfsRpcReply(roomDir, staleId, {
      ok: true,
      id: staleId,
      op: 'vfs-list',
      status: 200,
      data: { roomId: 'room-1', vfsCursor: 0, docs: [], activeEpoch: 0 },
    });
    const freshReplyPath = writeVfsRpcReply(roomDir, freshId, {
      ok: true,
      id: freshId,
      op: 'vfs-list',
      status: 200,
      data: { roomId: 'room-1', vfsCursor: 0, docs: [], activeEpoch: 0 },
    });

    // Stale vs fresh crashed atomic `.tmp` files in BOTH `outbox/` and `live/vfs-reply/` (F7).
    const staleOutboxTmp = path.join(roomDir, 'outbox', '.crashed.tmp');
    const freshOutboxTmp = path.join(roomDir, 'outbox', '.inflight.tmp');
    const staleReplyTmp = path.join(roomDir, 'live', 'vfs-reply', '.crashed.tmp');
    const freshReplyTmp = path.join(roomDir, 'live', 'vfs-reply', '.inflight.tmp');
    fs.writeFileSync(staleOutboxTmp, 'partial', { mode: 0o600 });
    fs.writeFileSync(freshOutboxTmp, 'active', { mode: 0o600 });
    fs.writeFileSync(staleReplyTmp, 'partial', { mode: 0o600 });
    fs.writeFileSync(freshReplyTmp, 'active', { mode: 0o600 });

    const staleDate = new Date(nowMs - 45_000);
    const oldTmpDate = new Date(nowMs - 90_000);
    const veryOldDate = new Date(nowMs - VFS_RPC_MAX_MUTATION_TTL_MS - 10_000);
    fs.utimesSync(staleReplyPath, staleDate, staleDate);
    fs.utimesSync(staleQuery.filePath, staleDate, staleDate);
    fs.utimesSync(unexpiredMut.filePath, staleDate, staleDate);
    fs.utimesSync(legacyMutPath, veryOldDate, veryOldDate);
    fs.utimesSync(staleOutboxTmp, oldTmpDate, oldTmpDate);
    fs.utimesSync(staleReplyTmp, oldTmpDate, oldTmpDate);

    // Plant a symlink inside live/vfs-reply/ pointing outside; sweep removes the link, not target.
    const decoyDir = makeTempDir('meshrooms-sweep-decoy-');
    const decoyFile = path.join(decoyDir, 'victim.json');
    fs.writeFileSync(decoyFile, 'intact', { mode: 0o600 });
    const plantedLink = path.join(roomDir, 'live', 'vfs-reply', 'planted.json');
    if (process.platform !== 'win32') {
      fs.symlinkSync(decoyFile, plantedLink);
    }

    const swept = sweepStaleVfsRpcReplies(roomDir, 30_000, () => nowMs);
    expect(swept.removedReplies).toBe(process.platform !== 'win32' ? 2 : 1);
    expect(swept.removedQueries).toBe(1);
    expect(swept.removedMutations).toBe(2);
    expect(swept.removedTemps).toBe(2);

    expect(fs.existsSync(staleReplyPath)).toBe(false);
    expect(fs.existsSync(freshReplyPath)).toBe(true);
    expect(fs.existsSync(staleQuery.filePath)).toBe(false);
    expect(fs.existsSync(freshQuery.filePath)).toBe(true);
    // Unexpired mutation stays queued; expired mutations are removed and answered with 408 VFS_REQUEST_EXPIRED!
    expect(fs.existsSync(unexpiredMut.filePath)).toBe(true);
    expect(fs.existsSync(expiredMut.filePath)).toBe(false);
    expect(fs.existsSync(legacyMutPath)).toBe(false);

    const expiredReply = await awaitVfsRpcReply(roomDir, expiredMutId, 500);
    expect(expiredReply.ok).toBe(false);
    if (!expiredReply.ok) {
      expect(expiredReply.status).toBe(408);
      expect(expiredReply.code).toBe('VFS_REQUEST_EXPIRED');
    }
    const legacyReply = await awaitVfsRpcReply(roomDir, legacyExpiredMutId, 500);
    expect(legacyReply.ok).toBe(false);
    if (!legacyReply.ok) {
      expect(legacyReply.status).toBe(408);
      expect(legacyReply.code).toBe('VFS_REQUEST_EXPIRED');
    }

    expect(fs.existsSync(staleOutboxTmp)).toBe(false);
    expect(fs.existsSync(staleReplyTmp)).toBe(false);
    expect(fs.existsSync(freshOutboxTmp)).toBe(true);
    expect(fs.existsSync(freshReplyTmp)).toBe(true);
    expect(fs.readFileSync(decoyFile, 'utf8')).toBe('intact');

    // Symlinked live/vfs-reply directory is never descended into.
    if (process.platform !== 'win32') {
      const linkRoom = makeTempDir();
      fs.mkdirSync(path.join(linkRoom, 'live'), { recursive: true, mode: 0o700 });
      fs.symlinkSync(decoyDir, path.join(linkRoom, 'live', 'vfs-reply'));
      fs.utimesSync(decoyFile, staleDate, staleDate);
      const res = sweepStaleVfsRpcReplies(linkRoom, 30_000, () => nowMs);
      expect(res.removedReplies).toBe(0);
      expect(fs.existsSync(decoyFile)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Bridge Runtime Store Selection & Persistence (Memory, BunFile, WormDB)
// ---------------------------------------------------------------------------

describe('openBridgeVfsRuntime store selection & persistence', () => {
  test('uses MemoryVfsStore when useMemoryOnly is true without touching disk', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('human');
    const missingDir = path.join(os.tmpdir(), `meshrooms-never-created-${randomUUID()}`);

    const runtime = await openBridgeVfsRuntime({
      roomDir: missingDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(runtime);

    expect(runtime.storeKind).toBe('memory');
    expect(fs.existsSync(missingDir)).toBe(false);

    const roster = await buildSignedRoster(roomId, actor, [actor]);
    await runtime.engine.bootstrapEpoch1(roster);
    const { ctx } = makeRpcCtx();
    const res = await runtime.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'ephemeral.md',
        content: 'memory only',
      },
      ctx,
    );
    expect(res.ok).toBe(true);
    expect(fs.existsSync(missingDir)).toBe(false);
  });

  test('falls back cleanly to BunFileVfsStore when native library is absent or invalid, and persists across reopen', async () => {
    const roomId = randomUUID().toLowerCase();
    const roomDir = makeTempDir();
    const actor = await createTestActor('human');
    const logs: string[] = [];

    // 1. Missing library path -> BunFileVfsStore.
    const rt1 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: path.join(roomDir, 'does-not-exist-libwormdb_ffi.so'),
      log: msg => logs.push(msg),
    });
    expect(rt1.storeKind).toBe('bun-file');
    expect(logs.some(m => m.includes('BunFileVfsStore'))).toBe(true);

    const roster = await buildSignedRoster(roomId, actor, [actor]);
    await rt1.engine.bootstrapEpoch1(roster);
    const { ctx } = makeRpcCtx();
    const writeRes = await rt1.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'persisted.md',
        content: 'survives restart',
      },
      ctx,
    );
    expect(writeRes.ok).toBe(true);
    await rt1.close();

    // 2. Corrupt shared library file -> dlopen fails -> falls back to BunFileVfsStore and reads persisted doc!
    const fakeLib = path.join(roomDir, 'corrupt_libwormdb_ffi.so');
    fs.writeFileSync(fakeLib, 'not an elf shared object');
    const rt2 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      libraryPath: fakeLib,
      log: msg => logs.push(msg),
    });
    openRuntimes.push(rt2);
    expect(rt2.storeKind).toBe('bun-file');

    const readRes = await rt2.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-read',
        nodeIdOrPath: 'persisted.md',
      },
      ctx,
    );
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      expect((readRes.data as VfsReadReplyData).content).toBe('survives restart');
    }
  });

  test('uses native WormDbFfiVfsStore when libwormdb_ffi is present and persists across reopen', async () => {
    const defaultLib = defaultOptions().libraryPath;
    if (!defaultLib || !fs.existsSync(defaultLib)) {
      // Skip only when running in environments explicitly without the native .so (e.g. fallback CI run).
      return;
    }
    const roomId = randomUUID().toLowerCase();
    const roomDir = makeTempDir();
    const actor = await createTestActor('human');

    const rt1 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: defaultLib,
    });
    expect(rt1.storeKind).toBe('wormdb-ffi');

    const roster = await buildSignedRoster(roomId, actor, [actor]);
    await rt1.engine.bootstrapEpoch1(roster);
    const { ctx } = makeRpcCtx();
    const writeRes = await rt1.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'wormdb-doc.md',
        content: 'stored in native wormdb',
      },
      ctx,
    );
    expect(writeRes.ok).toBe(true);
    await rt1.close();

    const rt2 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: defaultLib,
    });
    openRuntimes.push(rt2);
    expect(rt2.storeKind).toBe('wormdb-ffi');

    const readRes = await rt2.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-read',
        nodeIdOrPath: 'wormdb-doc.md',
      },
      ctx,
    );
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      expect((readRes.data as VfsReadReplyData).content).toBe('stored in native wormdb');
    }
  });
});

// ---------------------------------------------------------------------------
// 4. RPC Dispatch: All 9 Ops, Floor Blocking, Pagination, Conflicts, Decision 4
// ---------------------------------------------------------------------------

describe('BridgeVfsRuntime.handleRpcRequest full op coverage', () => {
  test('enforces floor block (403 VFS_FLOOR_BLOCKED) on all 4 mutations while allowing reads', async () => {
    const roomId = randomUUID().toLowerCase();
    const host = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: host.memberId,
      selfDeviceId: host.deviceId,
      selfRole: 'agent',
      selfEncPrivateKey: host.encPrivateKey,
      sign: host.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);

    const roster = await buildSignedRoster(roomId, host, [host]);
    await rt.engine.bootstrapEpoch1(roster);

    // Seed one document while canWrite is true.
    const allowed = makeRpcCtx({ canWrite: true });
    const created = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'notes.md',
        content: 'line 1\nline 2\n',
      },
      allowed.ctx,
    );
    expect(created.ok).toBe(true);
    const createdData = (created as Extract<VfsRpcReply, { ok: true }>).data as VfsWriteReplyData;

    // Now block mutations via floor callback (simulating `mayAgentSpeak === false`).
    const blocked = makeRpcCtx({
      canWrite: req => ({
        allowed: false,
        reason: `Floor blocked for ${req.op}: wait for a human to address you.`,
      }),
    });

    const mutReqs = [
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'notes.md', baseRev: createdData.rev, content: 'nope' },
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-patch',
        nodeIdOrPath: 'notes.md',
        baseRev: createdData.rev,
        edits: [{ op: 'append', text: 'nope' }],
      },
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-revert',
        nodeIdOrPath: 'notes.md',
        toRev: createdData.commitId,
        baseRev: createdData.rev,
      },
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-delete',
        nodeIdOrPath: 'notes.md',
        baseRev: createdData.rev,
      },
    ] as const;

    for (const req of mutReqs) {
      const reply = await rt.handleRpcRequest(req, blocked.ctx);
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.status).toBe(403);
        expect(reply.code).toBe('VFS_FLOOR_BLOCKED');
        expect(reply.error).toContain(req.op);
      }
    }
    expect(blocked.broadcasted.length).toBe(0);
    expect(blocked.changes.length).toBe(0);

    // All 5 read queries still succeed while floor is blocked.
    const listReply = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list' }, blocked.ctx);
    const readReply = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-read', nodeIdOrPath: 'notes.md' }, blocked.ctx);
    const histReply = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-history', nodeIdOrPath: 'notes.md' }, blocked.ctx);
    const diffReply = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-diff', nodeIdOrPath: 'notes.md', fromRev: 'empty' }, blocked.ctx);
    const changesReply = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes', afterCursor: 0 }, blocked.ctx);

    expect(listReply.ok).toBe(true);
    expect(readReply.ok).toBe(true);
    expect(histReply.ok).toBe(true);
    expect(diffReply.ok).toBe(true);
    expect(changesReply.ok).toBe(true);
  });

  test('returns 503 VFS_EPOCH_UNINITIALIZED before epoch bootstrap and maps path/not-found errors', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    const { ctx } = makeRpcCtx();

    const listBefore = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list' }, ctx);
    expect(listBefore.ok).toBe(true);
    if (listBefore.ok) {
      const data = listBefore.data as VfsListReplyData;
      expect(data.activeEpoch).toBe(0);
      expect(data.epochState).toBe('waiting-for-host');
      expect(data.highestObservedEpoch).toBeUndefined();
    }

    // Observing an existing room epoch while still at activeEpoch 0 reports 'waiting-for-key-grant'.
    rt.engine.noteObservedEpoch(1);
    const listWaitingGrant = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list' }, ctx);
    expect(listWaitingGrant.ok).toBe(true);
    if (listWaitingGrant.ok) {
      const data = listWaitingGrant.data as VfsListReplyData;
      expect(data.activeEpoch).toBe(0);
      expect(data.epochState).toBe('waiting-for-key-grant');
      expect(data.highestObservedEpoch).toBe(1);
    }

    const writeBeforeEpoch = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'hi' },
      ctx,
    );
    expect(writeBeforeEpoch.ok).toBe(false);
    if (!writeBeforeEpoch.ok) {
      expect(writeBeforeEpoch.status).toBe(503);
      expect(writeBeforeEpoch.code).toBe('VFS_EPOCH_UNINITIALIZED');
      expect(writeBeforeEpoch.error).toContain('initialize');
    }

    // A roster that leaves this device out: the state and the refusal say so, not that documents are not set up.
    rt.engine.noteRosterStanding(true);
    const listWaitingRoster = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list' }, ctx);
    expect(listWaitingRoster.ok && (listWaitingRoster.data as VfsListReplyData).epochState).toBe('waiting-for-roster');
    const writeWaitingRoster = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'hi' },
      ctx,
    );
    expect(writeWaitingRoster.ok).toBe(false);
    if (!writeWaitingRoster.ok) {
      expect(writeWaitingRoster.status).toBe(503);
      expect(writeWaitingRoster.code).toBe('VFS_EPOCH_UNINITIALIZED');
      expect(writeWaitingRoster.error).toBe(WAITING_FOR_ROSTER_MESSAGE);
      expect(writeWaitingRoster.error).not.toContain('initialize');
    }
    rt.engine.noteRosterStanding(false);

    const roster = await buildSignedRoster(roomId, actor, [actor]);
    await rt.engine.bootstrapEpoch1(roster);

    const listAfter = await rt.handleRpcRequest({ type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list' }, ctx);
    expect(listAfter.ok).toBe(true);
    if (listAfter.ok) {
      const data = listAfter.data as VfsListReplyData;
      expect(data.activeEpoch).toBe(1);
      expect(data.epochState).toBe('ready');
      expect(data.highestObservedEpoch).toBeUndefined();
    }

    const badPath = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: '../escape.md', content: 'x' },
      ctx,
    );
    expect(badPath.ok).toBe(false);
    if (!badPath.ok) {
      expect(badPath.status).toBe(400);
      expect(badPath.code).toBe('VFS_INVALID_PATH');
    }

    // Explicit targetKind: 'nodeId' on unknown UUID must NOT auto-create a file named after the UUID.
    const unknownId = randomUUID().toLowerCase();
    const missingNode = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: unknownId,
        targetKind: 'nodeId',
        content: 'should not create',
      },
      ctx,
    );
    expect(missingNode.ok).toBe(false);
    if (!missingNode.ok) {
      expect(missingNode.status).toBe(404);
      expect(missingNode.code).toBe('VFS_NOT_FOUND');
    }
    expect(rt.engine.listDocs()).toEqual([]);
  });

  test('executes full lifecycle: write (create/update/idempotent), UTF-8 paginated read, patch + conflict, history, diff, revert, changes', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    const roster = await buildSignedRoster(roomId, actor, [actor]);
    await rt.engine.bootstrapEpoch1(roster);
    const { ctx, broadcasted } = makeRpcCtx();

    // 1. Create doc via vfs-write.
    const createReqId = randomUUID().toLowerCase();
    const v1Text = '# Plano\nLinha 1: café ☕\nLinha 2: ação 🚀\n';
    const w1 = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: createReqId,
        op: 'vfs-write',
        nodeIdOrPath: 'docs/plano.md',
        content: v1Text,
        summary: 'initial draft',
      },
      ctx,
    );
    expect(w1.ok).toBe(true);
    const d1 = (w1 as Extract<VfsRpcReply, { ok: true }>).data as VfsWriteReplyData;
    expect(d1.created).toBe(true);
    expect(d1.replayed).toBe(false);
    expect('outbound' in d1).toBe(false);
    expect(broadcasted.length).toBeGreaterThanOrEqual(2);

    // 2. Idempotent replay with same requestId + same payload returns cached result and emits zero extra packets.
    const countBeforeReplay = broadcasted.length;
    const w1Replay = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: createReqId,
        op: 'vfs-write',
        nodeIdOrPath: 'docs/plano.md',
        content: v1Text,
        summary: 'initial draft',
      },
      ctx,
    );
    expect(w1Replay.ok).toBe(true);
    if (w1Replay.ok) {
      const replayData = w1Replay.data as VfsWriteReplyData;
      expect(replayData.replayed).toBe(true);
      expect(replayData.commitId).toBe(d1.commitId);
    }
    expect(broadcasted.length).toBe(countBeforeReplay);

    // 3. Line-range + UTF-8 code-point-safe maxBytes pagination (never splits multi-byte emoji or accented characters).
    const lineSliceReply = await rt.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-read',
        nodeIdOrPath: 'docs/plano.md',
        startLine: 2,
        endLine: 3,
      },
      ctx,
    );
    expect(lineSliceReply.ok).toBe(true);
    const lineSlice = (lineSliceReply as Extract<VfsRpcReply, { ok: true }>).data as VfsReadReplyData;
    expect(lineSlice.content).toBe('Linha 1: café ☕\nLinha 2: ação 🚀\n');
    expect(lineSlice.startLine).toBe(2);
    expect(lineSlice.endLine).toBe(3);
    expect(lineSlice.totalLines).toBe(3);
    expect(lineSlice.sizeBytes).toBe(utf8Bytes(v1Text).byteLength);
    expect(lineSlice.truncated).toBe(false);

    // Paginate multi-line doc by `maxBytes` using `nextStartLine` cleanly without corrupting UTF-8.
    const smallByteReply = await rt.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-read',
        nodeIdOrPath: 'docs/plano.md',
        maxBytes: 11,
      },
      ctx,
    );
    expect(smallByteReply.ok).toBe(true);
    const smallByte = (smallByteReply as Extract<VfsRpcReply, { ok: true }>).data as VfsReadReplyData;
    expect(smallByte.content.includes('\uFFFD')).toBe(false);
    expect(smallByte.bytes).toBeLessThanOrEqual(11);
    expect(smallByte.truncated).toBe(true);

    // Also verify default 64 KiB pagination boundary on a 75 KiB multi-line document via `nextStartLine`.
    const bigLines: string[] = [];
    for (let i = 1; i <= 1500; i++) {
      bigLines.push(`line-${String(i).padStart(4, '0')}: ${'A'.repeat(40)} é🚀`);
    }
    const bigText = `${bigLines.join('\n')}\n`;
    const bigWrite = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'big.txt',
        content: bigText,
      },
      ctx,
    );
    expect(bigWrite.ok).toBe(true);
    const bigPage1 = (
      await rt.handleRpcRequest(
        { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-read', nodeIdOrPath: 'big.txt' },
        ctx,
      )
    ) as Extract<VfsRpcReply, { ok: true }>;
    const bp1 = bigPage1.data as VfsReadReplyData;
    expect(bp1.maxBytes).toBe(VFS_RPC_DEFAULT_READ_LIMIT);
    expect(bp1.truncated).toBe(true);
    expect(bp1.nextStartLine).toBeGreaterThan(1);
    expect(bp1.content.includes('\uFFFD')).toBe(false);
    const bigPage2 = (
      await rt.handleRpcRequest(
        {
          type: 'vfs-query',
          id: randomUUID().toLowerCase(),
          op: 'vfs-read',
          nodeIdOrPath: 'big.txt',
          startLine: bp1.nextStartLine,
        },
        ctx,
      )
    ) as Extract<VfsRpcReply, { ok: true }>;
    const bp2 = bigPage2.data as VfsReadReplyData;
    expect(bp2.truncated).toBe(false);
    expect(bp1.content + bp2.content).toBe(bigText);

    // 4. Patch doc cleanly, then verify auto-rebase + 409 VFS_CONFLICT with structured details.
    const p1 = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-patch',
        nodeIdOrPath: 'docs/plano.md',
        baseRev: d1.rev,
        edits: [{ op: 'replace', old: 'café ☕', new: 'chá 🍵' }],
        summary: 'switch to tea',
      },
      ctx,
    );
    expect(p1.ok).toBe(true);
    const pd1 = (p1 as Extract<VfsRpcReply, { ok: true }>).data as VfsPatchReplyData;
    expect(pd1.rebased).toBe(false);

    // Non-overlapping patch based on older rev d1.rev auto-rebases cleanly!
    const p2 = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-patch',
        nodeIdOrPath: 'docs/plano.md',
        baseRev: d1.rev,
        edits: [{ op: 'replace', old: 'ação 🚀', new: 'plano ✅' }],
        summary: 'update line 2 concurrently',
      },
      ctx,
    );
    expect(p2.ok).toBe(true);
    const pd2 = (p2 as Extract<VfsRpcReply, { ok: true }>).data as VfsPatchReplyData;
    expect(pd2.rebased).toBe(true);

    // Conflicting patch targeting already-edited 'café ☕' from stale d1.rev -> 409 VFS_CONFLICT!
    const pConflict = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-patch',
        nodeIdOrPath: 'docs/plano.md',
        baseRev: d1.rev,
        edits: [{ op: 'replace', old: 'café ☕', new: 'água 💧' }],
      },
      ctx,
    );
    expect(pConflict.ok).toBe(false);
    if (!pConflict.ok) {
      expect(pConflict.status).toBe(409);
      expect(pConflict.code).toBe('VFS_CONFLICT');
      expect(pConflict.details?.baseRev).toBe(d1.rev);
      expect(pConflict.details?.currentRev).toBe(pd2.rev);
      expect(Array.isArray(pConflict.details?.conflicts)).toBe(true);
    }

    // Stale baseRev on vfs-write also returns 409 VFS_CONFLICT.
    const writeConflict = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'docs/plano.md',
        baseRev: d1.rev,
        content: 'overwrite blindly',
      },
      ctx,
    );
    expect(writeConflict.ok).toBe(false);
    if (!writeConflict.ok) {
      expect(writeConflict.status).toBe(409);
      expect(writeConflict.code).toBe('VFS_CONFLICT');
    }

    // 5. List prefix filtering, History + `before` cursor pagination, & Diff (`--to` defaults to `head`, `--from prev`).
    const listPrefixed = (
      await rt.handleRpcRequest(
        { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list', prefix: 'docs/' },
        ctx,
      )
    ) as Extract<VfsRpcReply, { ok: true }>;
    const lp = listPrefixed.data as VfsListReplyData;
    expect(lp.roomId).toBe(roomId);
    expect(lp.vfsCursor).toBeGreaterThan(0);
    expect(lp.docs.map(d => d.path)).toEqual(['docs/plano.md']);

    const histReply = await rt.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-history', nodeIdOrPath: 'docs/plano.md', limit: 10 },
      ctx,
    );
    expect(histReply.ok).toBe(true);
    const hist = (histReply as Extract<VfsRpcReply, { ok: true }>).data as VfsHistoryReplyData;
    expect(hist.entries.length).toBe(3);

    const histBeforeReply = await rt.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-history',
        nodeIdOrPath: 'docs/plano.md',
        before: hist.entries[0]!.commitId,
        limit: 1,
      },
      ctx,
    );
    expect(histBeforeReply.ok).toBe(true);
    if (histBeforeReply.ok) {
      const hb = histBeforeReply.data as VfsHistoryReplyData;
      expect(hb.entries.length).toBe(1);
      expect(hb.entries[0]!.commitId).toBe(hist.entries[1]!.commitId);
    }

    const diffReply = await rt.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-diff',
        nodeIdOrPath: 'docs/plano.md',
        fromRev: d1.commitId,
      },
      ctx,
    );
    expect(diffReply.ok).toBe(true);
    const diff = (diffReply as Extract<VfsRpcReply, { ok: true }>).data as VfsDiffReplyData;
    expect(diff.identical).toBe(false);
    expect(diff.truncated).toBe(false);
    expect(diff.diff).toBe(diff.unified);
    expect(diff.unified).toContain('-Linha 1: café ☕');
    expect(diff.unified).toContain('+Linha 1: chá 🍵');

    // `fromRev: 'prev'` diffs `head~1` against `head`.
    const prevDiffReply = await rt.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-diff',
        nodeIdOrPath: 'docs/plano.md',
        fromRev: 'prev',
      },
      ctx,
    );
    expect(prevDiffReply.ok).toBe(true);
    if (prevDiffReply.ok) {
      const pd = prevDiffReply.data as VfsDiffReplyData;
      expect(pd.unified).toContain('-Linha 2: ação 🚀');
      expect(pd.unified).toContain('+Linha 2: plano ✅');
    }

    // 6. Revert back to commit 1 (requiring `baseRev`) and verify restored content.
    const revReply = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-revert',
        nodeIdOrPath: 'docs/plano.md',
        toRev: d1.commitId,
        baseRev: pd2.rev,
        summary: 'back to v1',
      },
      ctx,
    );
    expect(revReply.ok).toBe(true);
    const revData = (revReply as Extract<VfsRpcReply, { ok: true }>).data as VfsRevertReplyData;
    expect(revData.targetCommitId).toBe(d1.commitId);

    const afterRevert = await rt.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-read', nodeIdOrPath: 'docs/plano.md' },
      ctx,
    );
    expect(afterRevert.ok).toBe(true);
    if (afterRevert.ok) {
      expect((afterRevert.data as VfsReadReplyData).content).toBe(v1Text);
    }

    // 7. Passive vfs-changes cursor advances monotonically.
    const changes1 = (
      await rt.handleRpcRequest(
        { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes', afterCursor: 0 },
        ctx,
      )
    ) as Extract<VfsRpcReply, { ok: true }>;
    const c1 = changes1.data as VfsChangesReplyData;
    expect(c1.events.length).toBeGreaterThanOrEqual(4);
    expect(c1.cursor).toBe(c1.events[c1.events.length - 1]!.cursor);

    const changes2 = (
      await rt.handleRpcRequest(
        { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes', afterCursor: c1.cursor },
        ctx,
      )
    ) as Extract<VfsRpcReply, { ok: true }>;
    expect((changes2.data as VfsChangesReplyData).events).toEqual([]);
  });

  test('enforces Decision 4 soft-delete & restore permissions via vfs-delete and vfs-revert', async () => {
    const roomId = randomUUID().toLowerCase();
    const human = await createTestActor('human');
    const agentActor = await createTestActor('agent');

    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: human.memberId,
      selfDeviceId: human.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: human.encPrivateKey,
      sign: human.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    const roster = await buildSignedRoster(roomId, human, [human, agentActor]);
    await rt.engine.bootstrapEpoch1(roster);

    const humanCtx = makeRpcCtx({ actorMemberId: human.memberId, actorRole: 'human' }).ctx;
    const agentCtx = makeRpcCtx({ actorMemberId: agentActor.memberId, actorRole: 'agent' }).ctx;

    // Human creates shared doc; agent creates own draft.
    const humanDoc = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'shared.md', content: 'human owned' },
      humanCtx,
    );
    const agentDoc = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'agent-draft.md', content: 'agent owned' },
      agentCtx,
    );
    expect(humanDoc.ok).toBe(true);
    expect(agentDoc.ok).toBe(true);
    const humanData = (humanDoc as Extract<VfsRpcReply, { ok: true }>).data as VfsWriteReplyData;
    const agentData = (agentDoc as Extract<VfsRpcReply, { ok: true }>).data as VfsWriteReplyData;

    // Stale `baseRev` on `vfs-delete` returns 409 VFS_CONFLICT.
    const staleDel = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-delete', nodeIdOrPath: 'agent-draft.md', baseRev: 'f:stale' },
      agentCtx,
    );
    expect(staleDel.ok).toBe(false);
    if (!staleDel.ok) {
      expect(staleDel.status).toBe(409);
      expect(staleDel.code).toBe('VFS_CONFLICT');
    }

    // Agent CANNOT delete human's doc -> 403 VFS_UNAUTHORIZED.
    const agentDelHuman = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-delete', nodeIdOrPath: 'shared.md', baseRev: humanData.rev },
      agentCtx,
    );
    expect(agentDelHuman.ok).toBe(false);
    if (!agentDelHuman.ok) {
      expect(agentDelHuman.status).toBe(403);
      expect(agentDelHuman.code).toBe('VFS_UNAUTHORIZED');
    }

    // Agent CAN soft-delete its own draft with matching `baseRev`.
    const agentDelOwn = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-delete', nodeIdOrPath: 'agent-draft.md', baseRev: agentData.rev },
      agentCtx,
    );
    expect(agentDelOwn.ok).toBe(true);
    if (agentDelOwn.ok) {
      expect((agentDelOwn.data as VfsDeleteReplyData).deleted).toBe(true);
    }

    // Agent CANNOT restore soft-deleted docs via vfs-revert (Decision 4: humans only) -> 403 VFS_UNAUTHORIZED.
    const agentRestore = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-revert',
        nodeIdOrPath: 'agent-draft.md',
        toRev: 'restore',
        baseRev: agentData.rev,
      },
      agentCtx,
    );
    expect(agentRestore.ok).toBe(false);
    if (!agentRestore.ok) {
      expect(agentRestore.status).toBe(403);
      expect(agentRestore.code).toBe('VFS_UNAUTHORIZED');
    }

    // Human CAN restore the soft-deleted draft via `vfs-revert`!
    const humanRestore = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-revert',
        nodeIdOrPath: 'agent-draft.md',
        toRev: 'restore',
        baseRev: agentData.rev,
      },
      humanCtx,
    );
    expect(humanRestore.ok).toBe(true);
    if (humanRestore.ok) {
      expect((humanRestore.data as VfsRevertReplyData).restored).toBe(true);
    }
    const afterRestore = await rt.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-read', nodeIdOrPath: 'agent-draft.md' },
      humanCtx,
    );
    expect(afterRestore.ok).toBe(true);
    if (afterRestore.ok) {
      expect((afterRestore.data as VfsReadReplyData).deleted).toBe(false);
    }
  });

  test('end-to-end file-mailbox roundtrip leaves zero plaintext files in live/vfs-reply/', async () => {
    const roomId = randomUUID().toLowerCase();
    const roomDir = makeTempDir();
    const actor = await createTestActor('human');

    const rt = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
    });
    openRuntimes.push(rt);
    const roster = await buildSignedRoster(roomId, actor, [actor]);
    await rt.engine.bootstrapEpoch1(roster);
    const { ctx } = makeRpcCtx();

    // 1. CLI queues a mutation into outbox/.
    const mut = writeVfsRpcMutation(roomDir, {
      id: randomUUID().toLowerCase(),
      op: 'vfs-write',
      nodeIdOrPath: 'secret-notes.md',
      content: 'CONFIDENTIAL-VFS-CONTENT-12345',
    });

    // Simulate runner processing outbox asynchronously while CLI awaits reply.
    const runnerTurn = (async () => {
      await Bun.sleep(15);
      const raw = JSON.parse(fs.readFileSync(mut.filePath, 'utf8'));
      const reply = await rt.handleRpcRequest(raw, ctx);
      writeVfsRpcReply(roomDir, mut.id, reply);
      fs.unlinkSync(mut.filePath);
    })();

    const mutReply = await awaitVfsRpcReply<VfsWriteReplyData>(roomDir, mut.id, { timeoutMs: 2_000, pollMs: 10 });
    await runnerTurn;
    expect(mutReply.ok).toBe(true);

    // 2. CLI queues a read query into outbox/q-<id>.json.
    const query = writeVfsRpcQuery(roomDir, { op: 'vfs-read', nodeIdOrPath: 'secret-notes.md' });
    const runnerRead = (async () => {
      await Bun.sleep(15);
      const raw = JSON.parse(fs.readFileSync(query.filePath, 'utf8'));
      const reply = await rt.handleRpcRequest(raw, ctx);
      writeVfsRpcReply(roomDir, query.id, reply);
      fs.unlinkSync(query.filePath);
    })();

    const readReply = await awaitVfsRpcReply<VfsReadReplyData>(roomDir, query.id, { timeoutMs: 2_000, pollMs: 10 });
    await runnerRead;
    expect(readReply.ok).toBe(true);
    if (readReply.ok) {
      expect(readReply.data.content).toBe('CONFIDENTIAL-VFS-CONTENT-12345');
    }

    // Verify ZERO plaintext files remain in live/vfs-reply/ or outbox/ AND plaintext never appears in <roomDir>/vfs/.
    expect(fs.readdirSync(path.join(roomDir, 'live', 'vfs-reply'))).toEqual([]);
    expect(fs.readdirSync(path.join(roomDir, 'outbox'))).toEqual([]);

    const walkFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else if (entry.isFile()) out.push(full);
      }
      return out;
    };
    const vfsFiles = walkFiles(path.join(roomDir, 'vfs'));
    expect(vfsFiles.length).toBeGreaterThan(0);
    for (const file of vfsFiles) {
      const raw = fs.readFileSync(file);
      expect(raw.includes(Buffer.from('CONFIDENTIAL-VFS-CONTENT-12345'))).toBe(false);
      expect(raw.includes(Buffer.from('secret-notes.md'))).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Beta.13 Blockers F1, F2, F5, F6, F7 Regression Coverage
// ---------------------------------------------------------------------------

describe('VFS beta.13 blockers (F1, F2, F5, F6, F7)', () => {
  test('F1: vfs-write enforces baseRev on existing docs and createOnly fails closed on collision', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    await rt.engine.bootstrapEpoch1(await buildSignedRoster(roomId, actor, [actor]));
    const { ctx } = makeRpcCtx();

    // Creating a missing path with `baseRev` fails closed 409 VFS_NOT_FOUND.
    const badMissingUpdate = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'missing.md',
        baseRev: 'f:1234567890abcdef',
        content: 'should not create',
      },
      ctx,
    );
    expect(badMissingUpdate.ok).toBe(false);
    if (!badMissingUpdate.ok) {
      expect(badMissingUpdate.status).toBe(409);
      expect(badMissingUpdate.code).toBe('VFS_NOT_FOUND');
    }

    // Creating a new doc with `createOnly: true` succeeds cleanly.
    const createId = randomUUID().toLowerCase();
    const created = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: createId,
        op: 'vfs-write',
        nodeIdOrPath: 'spec.md',
        createOnly: true,
        content: 'v1 content',
      },
      ctx,
    );
    expect(created.ok).toBe(true);
    const createdData = (created as Extract<VfsRpcReply, { ok: true }>).data as VfsWriteReplyData;
    expect(createdData.created).toBe(true);

    // Retrying the SAME `createOnly` mutation with the SAME `requestId` replays cleanly (F2 before F1).
    const replayedCreate = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: createId,
        op: 'vfs-write',
        nodeIdOrPath: 'spec.md',
        createOnly: true,
        content: 'v1 content',
      },
      ctx,
    );
    expect(replayedCreate.ok).toBe(true);
    if (replayedCreate.ok) {
      expect((replayedCreate.data as VfsWriteReplyData).replayed).toBe(true);
    }

    // Second `createOnly` with a NEW `requestId` -> 409 VFS_ALREADY_EXISTS.
    const duplicateCreate = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'spec.md',
        createOnly: true,
        content: 'v2 clobber',
      },
      ctx,
    );
    expect(duplicateCreate.ok).toBe(false);
    if (!duplicateCreate.ok) {
      expect(duplicateCreate.status).toBe(409);
      expect(duplicateCreate.code).toBe('VFS_ALREADY_EXISTS');
      expect(duplicateCreate.details?.currentRev).toBe(createdData.rev);
    }

    // Blind overwrite of an existing live doc WITHOUT `baseRev` -> 409 VFS_BASE_REV_REQUIRED!
    const blindOverwrite = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'spec.md',
        content: 'blind overwrite attempt',
      },
      ctx,
    );
    expect(blindOverwrite.ok).toBe(false);
    if (!blindOverwrite.ok) {
      expect(blindOverwrite.status).toBe(409);
      expect(blindOverwrite.code).toBe('VFS_BASE_REV_REQUIRED');
      expect(blindOverwrite.details?.currentRev).toBe(createdData.rev);
    }

    // Passing `createOnly` with `targetKind: 'nodeId'` -> 400 VFS_INVALID_REQUEST.
    const badNodeCreate = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: createdData.nodeId,
        targetKind: 'nodeId',
        createOnly: true,
        content: 'invalid',
      },
      ctx,
    );
    expect(badNodeCreate.ok).toBe(false);
    if (!badNodeCreate.ok) {
      expect(badNodeCreate.status).toBe(400);
      expect(badNodeCreate.code).toBe('VFS_INVALID_REQUEST');
    }

    // Updating WITH matching `baseRev` succeeds!
    const updated = await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'spec.md',
        baseRev: createdData.rev,
        content: 'v2 safe update',
      },
      ctx,
    );
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect((updated.data as VfsWriteReplyData).created).toBe(false);
    }
  });

  test('F2: sealed (actor, requestId) receipts persist across reopen, replay exact matches, and reject different op/target/payload with 409 VFS_REQUEST_ID_CONFLICT', async () => {
    const roomId = randomUUID().toLowerCase();
    const roomDir = makeTempDir();
    const actor = await createTestActor('human');
    const missingLib = path.join(roomDir, 'no-native.so');

    const rt1 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: missingLib,
    });
    await rt1.engine.bootstrapEpoch1(await buildSignedRoster(roomId, actor, [actor]));
    const { ctx } = makeRpcCtx();

    const sharedReqId = randomUUID().toLowerCase();
    const first = await rt1.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: sharedReqId,
        op: 'vfs-write',
        nodeIdOrPath: 'receipt-secret-doc.md',
        content: 'SUPER-SECRET-RECEIPT-BODY',
        summary: 'initial',
      },
      ctx,
    );
    expect(first.ok).toBe(true);
    const firstData = (first as Extract<VfsRpcReply, { ok: true }>).data as VfsWriteReplyData;
    await rt1.close();

    // Reopen runtime from disk (`BunFileVfsStore`) and verify sealed receipt hydration!
    const rt2 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: missingLib,
    });
    openRuntimes.push(rt2);

    // 1. Exact retry after reopen -> ok: true, replayed: true with matching commitId.
    const exactRetry = await rt2.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: sharedReqId,
        op: 'vfs-write',
        nodeIdOrPath: 'receipt-secret-doc.md',
        content: 'SUPER-SECRET-RECEIPT-BODY',
        summary: 'initial',
      },
      ctx,
    );
    expect(exactRetry.ok).toBe(true);
    if (exactRetry.ok) {
      const rd = exactRetry.data as VfsWriteReplyData;
      expect(rd.replayed).toBe(true);
      expect(rd.commitId).toBe(firstData.commitId);
    }

    // 2. Reusing the SAME requestId for a DIFFERENT target path -> 409 VFS_REQUEST_ID_CONFLICT!
    const diffTarget = await rt2.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: sharedReqId,
        op: 'vfs-write',
        nodeIdOrPath: 'other-file.md',
        content: 'SUPER-SECRET-RECEIPT-BODY',
        summary: 'initial',
      },
      ctx,
    );
    expect(diffTarget.ok).toBe(false);
    if (!diffTarget.ok) {
      expect(diffTarget.status).toBe(409);
      expect(diffTarget.code).toBe('VFS_REQUEST_ID_CONFLICT');
    }
    expect(rt2.engine.listDocs().some(d => d.path === 'other-file.md')).toBe(false);

    // 3. Reusing the SAME requestId for a DIFFERENT op (`vfs-patch`) -> 409 VFS_REQUEST_ID_CONFLICT!
    const diffOp = await rt2.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: sharedReqId,
        op: 'vfs-patch',
        nodeIdOrPath: 'receipt-secret-doc.md',
        baseRev: firstData.rev,
        edits: [{ op: 'append', text: '\nmore' }],
      },
      ctx,
    );
    expect(diffOp.ok).toBe(false);
    if (!diffOp.ok) {
      expect(diffOp.status).toBe(409);
      expect(diffOp.code).toBe('VFS_REQUEST_ID_CONFLICT');
    }

    // 4. Reusing the SAME requestId for DIFFERENT content -> 409 VFS_REQUEST_ID_CONFLICT!
    const diffContent = await rt2.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: sharedReqId,
        op: 'vfs-write',
        nodeIdOrPath: 'receipt-secret-doc.md',
        content: 'DIFFERENT-CONTENT',
        summary: 'initial',
      },
      ctx,
    );
    expect(diffContent.ok).toBe(false);
    if (!diffContent.ok) {
      expect(diffContent.status).toBe(409);
      expect(diffContent.code).toBe('VFS_REQUEST_ID_CONFLICT');
    }

    // 5. Sealed device-local receipts NEVER store plaintext path/body on disk.
    const vfsDir = path.join(roomDir, 'vfs');
    for (const entry of fs.readdirSync(vfsDir)) {
      const full = path.join(vfsDir, entry);
      if (fs.statSync(full).isFile()) {
        const buf = fs.readFileSync(full);
        expect(buf.includes(Buffer.from('receipt-secret-doc.md'))).toBe(false);
        expect(buf.includes(Buffer.from('SUPER-SECRET-RECEIPT-BODY'))).toBe(false);
      }
    }
  });

  test('F5: persistent monotonic vfs-changes cursor survives reopen and resyncs when afterCursor exceeds head', async () => {
    const roomId = randomUUID().toLowerCase();
    const roomDir = makeTempDir();
    const actor = await createTestActor('human');
    const missingLib = path.join(roomDir, 'no-native.so');

    const rt1 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: missingLib,
    });
    await rt1.engine.bootstrapEpoch1(await buildSignedRoster(roomId, actor, [actor]));
    const { ctx } = makeRpcCtx();

    await rt1.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'one.md', content: '1' },
      ctx,
    );
    await rt1.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'two.md', content: '2' },
      ctx,
    );

    const beforeClose = (await rt1.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes', afterCursor: 0 },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const cBefore = (beforeClose.data as VfsChangesReplyData).cursor;
    expect(cBefore).toBeGreaterThanOrEqual(2);
    await rt1.close();

    // Reopen runtime -> cursor MUST continue from `cBefore`, never reset to 0!
    const rt2 = await openBridgeVfsRuntime({
      roomDir,
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateJwk,
      sign: actor.sign,
      isHost: true,
      libraryPath: missingLib,
    });
    openRuntimes.push(rt2);

    const listAfterReopen = (await rt2.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-list' },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect((listAfterReopen.data as VfsListReplyData).vfsCursor).toBe(cBefore);

    // Writing after reopen advances strictly above `cBefore`.
    await rt2.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'three.md', content: '3' },
      ctx,
    );
    const afterReopen = (await rt2.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes', afterCursor: cBefore },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const cAfterData = afterReopen.data as VfsChangesReplyData;
    expect(cAfterData.resynced).toBeUndefined();
    expect(cAfterData.cursor).toBeGreaterThan(cBefore);
    expect(cAfterData.events.some(e => e.path === 'three.md')).toBe(true);

    // Stale high `afterCursor` > current head -> `resynced: true` + retained events + current head cursor!
    const resynced = (await rt2.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes', afterCursor: 999_999 },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const rData = resynced.data as VfsChangesReplyData;
    expect(rData.resynced).toBe(true);
    expect(rData.cursor).toBe(cAfterData.cursor);
    expect(rData.events.length).toBeGreaterThanOrEqual(3);
  });

  test('F6: vfs-diff strictly caps unified diff and hunks under maxBytes and default 256 KiB cap', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    await rt.engine.bootstrapEpoch1(await buildSignedRoster(roomId, actor, [actor]));
    const { ctx } = makeRpcCtx();

    // Generate two large ~160 KiB revisions whose full unified diff exceeds 320 KiB (> default 256 KiB cap).
    const mkDoc = (tag: string, count: number) =>
      Array.from({ length: count }, (_, i) => `row-${String(i).padStart(4, '0')}-${tag}-${'X'.repeat(64)}`).join('\n') + '\n';
    const w1 = (await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'huge.txt', content: mkDoc('old', 2_000) },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const d1 = w1.data as VfsWriteReplyData;
    const w2 = (await rt.handleRpcRequest(
      {
        type: 'vfs-mutation',
        id: randomUUID().toLowerCase(),
        op: 'vfs-write',
        nodeIdOrPath: 'huge.txt',
        baseRev: d1.rev,
        content: mkDoc('new', 2_000),
      },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect(w2.ok).toBe(true);

    // 1. Default 256 KiB cap truncates BOTH `diff`/`unified` AND `hunks`.
    const defaultDiffReply = (await rt.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-diff', nodeIdOrPath: 'huge.txt', fromRev: d1.commitId },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const dd = defaultDiffReply.data as VfsDiffReplyData;
    expect(dd.truncated).toBe(true);
    expect(dd.totalDiffBytes).toBeGreaterThan(VFS_RPC_DEFAULT_DIFF_MAX_BYTES);
    expect(dd.diffBytes).toBeLessThanOrEqual(VFS_RPC_DEFAULT_DIFF_MAX_BYTES);
    expect(utf8Bytes(dd.diff).byteLength).toBeLessThanOrEqual(VFS_RPC_DEFAULT_DIFF_MAX_BYTES);
    expect(dd.diff).toBe(dd.unified);
    expect(dd.diff).toContain('diff truncated');

    // 2. Explicit small `maxBytes` + custom `contextLines: 0` strictly bounds both `diff` and `hunks`.
    const smallDiffReply = (await rt.handleRpcRequest(
      {
        type: 'vfs-query',
        id: randomUUID().toLowerCase(),
        op: 'vfs-diff',
        nodeIdOrPath: 'huge.txt',
        fromRev: 'prev',
        contextLines: 0,
        maxBytes: 1_024,
      },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const sd = smallDiffReply.data as VfsDiffReplyData;
    expect(sd.truncated).toBe(true);
    expect(sd.contextLines).toBe(0);
    expect(sd.diffBytes).toBeLessThanOrEqual(1_024);
    expect(utf8Bytes(sd.diff).byteLength).toBeLessThanOrEqual(1_024);
    // Bounded hunks must NOT carry the untruncated 320 KiB payload!
    expect(utf8Bytes(JSON.stringify(sd.hunks)).byteLength).toBeLessThan(4_096);
  });

  test('F7: throwing canWrite callback fails closed with 500 VFS_INTERNAL_ERROR instead of unhandled throw', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('agent');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'agent',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    await rt.engine.bootstrapEpoch1(await buildSignedRoster(roomId, actor, [actor]));
    const { ctx } = makeRpcCtx({
      canWrite: () => {
        throw new Error('corrupt floor view');
      },
    });

    const reply = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'a.md', content: 'hi' },
      ctx,
    );
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.status).toBe(500);
      expect(reply.code).toBe('VFS_INTERNAL_ERROR');
      expect(reply.error).toContain('corrupt floor view');
    }
  });

  test('R2-M9: debounced persistChangeFeed coalesces rapid writes into 1 KV write and flushes on vfs-changes and close()', async () => {
    const roomId = randomUUID().toLowerCase();
    const actor = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: actor.memberId,
      selfDeviceId: actor.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: actor.encPrivateKey,
      sign: actor.sign,
      isHost: true,
      useMemoryOnly: true,
      changeFeedDebounceMs: 80,
    });
    openRuntimes.push(rt);
    await rt.engine.bootstrapEpoch1(await buildSignedRoster(roomId, actor, [actor]));
    const { ctx } = makeRpcCtx();

    const kvPutKeys: string[] = [];
    const origKvPut = rt.roomStore.kvPut.bind(rt.roomStore);
    rt.roomStore.kvPut = async (key, value) => {
      kvPutKeys.push(key);
      return origKvPut(key, value);
    };

    const feedPuts = () => kvPutKeys.filter(k => k.includes('change-cursor'));
    expect(feedPuts()).toHaveLength(0);

    // Fire 5 rapid document creations in a burst: debounced persistence must NOT write 5 times synchronously.
    for (let i = 1; i <= 5; i++) {
      const r = await rt.handleRpcRequest(
        { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: `burst-${i}.md`, content: `doc ${i}` },
        ctx,
      );
      expect(r.ok).toBe(true);
    }
    expect(feedPuts()).toHaveLength(0);

    // Wait for debounce window -> coalesced into a SINGLE KV write!
    await Bun.sleep(130);
    expect(feedPuts()).toHaveLength(1);

    // Another write followed immediately by `vfs-changes` flushes dirty feed synchronously before replying.
    await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'burst-6.md', content: 'doc 6' },
      ctx,
    );
    expect(feedPuts()).toHaveLength(1);
    const changes = (await rt.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-changes' },
      ctx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect(changes.ok).toBe(true);
    expect((changes.data as VfsChangesReplyData).events.length).toBeGreaterThanOrEqual(6);
    expect(feedPuts()).toHaveLength(2);

    // One more write followed immediately by `close()` flushes cleanly before teardown.
    await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'burst-7.md', content: 'doc 7' },
      ctx,
    );
    expect(feedPuts()).toHaveLength(2);
    await rt.close();
    expect(feedPuts()).toHaveLength(3);
  });

  test('R2-M9: vfs-revert on deleted doc validates role and target revision BEFORE mutating and converges idempotently on retry', async () => {
    const roomId = randomUUID().toLowerCase();
    const human = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId,
      selfMemberId: human.memberId,
      selfDeviceId: human.deviceId,
      selfRole: 'human',
      selfEncPrivateKey: human.encPrivateKey,
      sign: human.sign,
      isHost: true,
      useMemoryOnly: true,
      changeFeedDebounceMs: 10,
    });
    openRuntimes.push(rt);
    await rt.engine.bootstrapEpoch1(await buildSignedRoster(roomId, human, [human]));
    const { ctx: humanCtx } = makeRpcCtx({ actorMemberId: human.memberId, actorRole: 'human' });
    const { ctx: agentCtx } = makeRpcCtx({ actorMemberId: human.memberId, actorRole: 'agent' });

    // Create v1, update to v2, then soft-delete.
    const w1 = (await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'spec.md', content: 'version-1' },
      humanCtx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const d1 = w1.data as VfsWriteReplyData;

    const w2 = (await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-write', nodeIdOrPath: 'spec.md', baseRev: d1.rev, content: 'version-2' },
      humanCtx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    const d2 = w2.data as VfsWriteReplyData;

    const del = (await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-delete', nodeIdOrPath: 'spec.md', baseRev: d2.rev },
      humanCtx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect(del.ok).toBe(true);
    const delRev = rt.engine.listDocs({ includeDeleted: true }).find(d => d.nodeId === d1.nodeId)!.rev;

    // 1. Agent cannot restore-and-revert a deleted doc -> 403 VFS_UNAUTHORIZED, doc stays deleted.
    const agentAttempt = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-revert', nodeIdOrPath: 'spec.md', toRev: d1.commitId, baseRev: delRev },
      agentCtx,
    );
    expect(agentAttempt.ok).toBe(false);
    if (!agentAttempt.ok) {
      expect(agentAttempt.status).toBe(403);
      expect(agentAttempt.code).toBe('VFS_UNAUTHORIZED');
    }
    expect(rt.engine.listDocs({ includeDeleted: true }).find(d => d.nodeId === d1.nodeId)?.deleted).toBe(true);

    // 2. Human attempting restore-and-revert to an INVALID `toRev` fails BEFORE mutating -> doc MUST stay deleted!
    const badTarget = await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: randomUUID().toLowerCase(), op: 'vfs-revert', nodeIdOrPath: 'spec.md', toRev: randomUUID().toLowerCase(), baseRev: delRev },
      humanCtx,
    );
    expect(badTarget.ok).toBe(false);
    if (!badTarget.ok) expect(badTarget.status).toBe(404);
    expect(rt.engine.listDocs({ includeDeleted: true }).find(d => d.nodeId === d1.nodeId)?.deleted).toBe(true);

    // 3. Human restore-and-revert to valid historical commit `d1.commitId` succeeds and retries idempotently.
    const revertReqId = randomUUID().toLowerCase();
    const okRevert = (await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: revertReqId, op: 'vfs-revert', nodeIdOrPath: 'spec.md', toRev: d1.commitId, baseRev: delRev },
      humanCtx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect(okRevert.ok).toBe(true);
    const rData = okRevert.data as VfsRevertReplyData;
    expect(rData.restored).toBe(true);
    expect(rData.commitId).toBeTruthy();

    const readAfter = (await rt.handleRpcRequest(
      { type: 'vfs-query', id: randomUUID().toLowerCase(), op: 'vfs-read', nodeIdOrPath: 'spec.md' },
      humanCtx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect((readAfter.data as VfsReadReplyData).content).toBe('version-1');

    // Retry with the exact same requestId is cleanly idempotent (returns same commitId without duplicate revert).
    const retryRevert = (await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: revertReqId, op: 'vfs-revert', nodeIdOrPath: 'spec.md', toRev: d1.commitId, baseRev: delRev },
      humanCtx,
    )) as Extract<VfsRpcReply, { ok: true }>;
    expect(retryRevert.ok).toBe(true);
    expect((retryRevert.data as VfsRevertReplyData).commitId).toBe(rData.commitId);
  });
});

// ---------------------------------------------------------------------------
// The desktop page's ops (server/local-vfs.ts): the engine calls a browser's Documents panel makes
// ---------------------------------------------------------------------------

describe('desktop page ops', () => {
  const id = () => randomUUID().toLowerCase();
  const okData = <T>(reply: VfsRpcReply): T => {
    if (!reply.ok) throw new Error(`${reply.code}: ${reply.error}`);
    return reply.data as T;
  };
  const failure = (reply: VfsRpcReply) => (reply.ok ? 'ok' : `${reply.status} ${reply.code}`);
  type Doc = { nodeId: string; path: string; rev: string; text: string; deleted: boolean };
  type Saved = { nodeId: string; rev: string; replayed: boolean };
  type Removed = { nodeId: string; deleted: boolean; replayed: boolean };

  async function personRuntime() {
    const roomId = randomUUID().toLowerCase();
    const host = await createTestActor('human');
    const rt = await openBridgeVfsRuntime({
      roomId, selfMemberId: host.memberId, selfDeviceId: host.deviceId, selfRole: 'human',
      selfEncPrivateKey: host.encPrivateKey, sign: host.sign, isHost: true, useMemoryOnly: true,
    });
    openRuntimes.push(rt);
    return { rt, roomId, roster: await buildSignedRoster(roomId, host, [host]) };
  }

  test('parses the page ops, and refuses them without what they need', () => {
    const accepted = [
      { type: 'vfs-query', id: id(), op: 'vfs-state' },
      { type: 'vfs-query', id: id(), op: 'vfs-doc', nodeIdOrPath: 'notes.md', rev: 'abc' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'notes.md', content: '', createOnly: true, summary: 'new' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'notes.md', content: 'x', baseRev: 'r1' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-remove', nodeIdOrPath: 'notes.md' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-restore', nodeIdOrPath: 'notes.md', summary: 'back' },
    ];
    for (const item of accepted) expect(parseVfsOutboxItem(item).ok).toBe(true);
    const refused = [
      { type: 'vfs-query', id: id(), op: 'vfs-doc' },
      { type: 'vfs-query', id: id(), op: 'vfs-doc', nodeIdOrPath: 'notes.md', rev: '' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'notes.md' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'notes.md', content: 'x', createOnly: 'yes' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-remove', nodeIdOrPath: '' },
      { type: 'vfs-mutation', id: id(), op: 'vfs-restore' },
    ];
    for (const item of refused) expect(parseVfsOutboxItem(item).ok).toBe(false);
  });

  test('state, whole documents, writes, deletes and restores behave as in a browser', async () => {
    const { rt, roomId, roster } = await personRuntime();
    const { ctx, broadcasted, changes } = makeRpcCtx({ actorRole: 'human' });

    expect(okData<{ epoch: number }>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-state' }, ctx)).epoch).toBe(0);
    await rt.engine.bootstrapEpoch1(roster);
    const ready = okData<{ roomId: string; epoch: number; cursor: number }>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-state' }, ctx));
    expect(ready).toMatchObject({ roomId, epoch: 1 });

    // Create only: a second document at the same path is refused.
    const created = okData<Saved>(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'notes/plan.md', content: 'one\n', createOnly: true }, ctx));
    expect(broadcasted.length).toBeGreaterThan(0);
    expect(failure(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'notes/plan.md', content: 'again\n', createOnly: true }, ctx))).toBe('409 VFS_ALREADY_EXISTS');

    // A write with the revision the person edited; a stale one is a conflict.
    const second = okData<Saved>(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: created.nodeId, content: 'two\n', baseRev: created.rev }, ctx));
    expect(failure(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: created.nodeId, content: 'stale\n', baseRev: created.rev }, ctx))).toBe('409 VFS_CONFLICT');
    // Without a revision, as a browser's panel may write: the CLI's vfs-write refuses that, the page's write takes it.
    expect(failure(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-write', nodeIdOrPath: created.nodeId, targetKind: 'nodeId', content: 'cli\n' }, ctx))).toBe('409 VFS_BASE_REV_REQUIRED');
    const third = okData<Saved>(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: created.nodeId, content: 'three\n' }, ctx));

    // The whole document, and an earlier revision of it.
    const head = okData<Doc>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-doc', nodeIdOrPath: created.nodeId }, ctx));
    expect(head).toMatchObject({ nodeId: created.nodeId, path: 'notes/plan.md', rev: third.rev, text: 'three\n', deleted: false });
    expect(okData<Doc>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-doc', nodeIdOrPath: created.nodeId, rev: second.rev }, ctx)).text).toBe('two\n');

    // Deleted: still readable, no longer written to, and back with a restore (whose retry is the same restore).
    const removed = okData<Removed>(await rt.handleRpcRequest({ type: 'vfs-mutation', id: id(), op: 'vfs-remove', nodeIdOrPath: created.nodeId }, ctx));
    expect(removed.deleted).toBe(true);
    expect(okData<Doc>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-doc', nodeIdOrPath: created.nodeId }, ctx)).deleted).toBe(true);
    expect(failure(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: created.nodeId, content: 'ghost\n' }, ctx))).toBe('404 VFS_NOT_FOUND');
    const restoreId = id();
    const restored = okData<Removed>(await rt.handleRpcRequest({ type: 'vfs-mutation', id: restoreId, op: 'vfs-restore', nodeIdOrPath: created.nodeId }, ctx));
    expect(restored).toMatchObject({ nodeId: created.nodeId, deleted: false, replayed: false });
    expect(okData<Removed>(await rt.handleRpcRequest({ type: 'vfs-mutation', id: restoreId, op: 'vfs-restore', nodeIdOrPath: created.nodeId }, ctx)).replayed).toBe(true);

    // Every change reached the change feed and the runner's hook, once each.
    const feed = okData<{ events: { kind: string }[]; cursor: number }>(await rt.handleRpcRequest(
      { type: 'vfs-query', id: id(), op: 'vfs-changes', afterCursor: ready.cursor }, ctx));
    expect(feed.events.map(e => e.kind)).toEqual(expect.arrayContaining(['doc-created', 'doc-updated', 'doc-deleted', 'doc-restored']));
    expect(changes.map(c => c.op)).toEqual(['vfs-upsert', 'vfs-upsert', 'vfs-upsert', 'vfs-remove', 'vfs-restore']);
    expect(okData<{ cursor: number }>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-state' }, ctx)).cursor).toBe(feed.cursor);
  });

  test('the page changes are a person\'s only: an agent keeps the CLI\'s base-revision rule', async () => {
    const { rt, roster } = await personRuntime();
    await rt.engine.bootstrapEpoch1(roster);
    const person = makeRpcCtx({ actorRole: 'human' }).ctx;
    const made = okData<Saved>(await rt.handleRpcRequest(
      { type: 'vfs-mutation', id: id(), op: 'vfs-upsert', nodeIdOrPath: 'a.md', content: 'a\n', createOnly: true }, person));
    const agent = makeRpcCtx({ actorRole: 'agent' });
    // An agent's harness can write raw outbox items: none of the page ops is taken from it, not even on its own document.
    for (const item of [
      { op: 'vfs-upsert', nodeIdOrPath: made.nodeId, content: 'overwritten\n' },
      { op: 'vfs-upsert', nodeIdOrPath: 'mine.md', content: 'new\n', createOnly: true },
      { op: 'vfs-remove', nodeIdOrPath: made.nodeId },
      { op: 'vfs-restore', nodeIdOrPath: made.nodeId },
    ]) expect(failure(await rt.handleRpcRequest({ type: 'vfs-mutation', id: id(), ...item }, agent.ctx))).toBe('403 VFS_UNAUTHORIZED');
    expect(agent.broadcasted).toEqual([]);
    expect(agent.changes).toEqual([]);
    expect(okData<Doc>(await rt.handleRpcRequest({ type: 'vfs-query', id: id(), op: 'vfs-doc', nodeIdOrPath: made.nodeId }, person)).text).toBe('a\n');
  });
});
