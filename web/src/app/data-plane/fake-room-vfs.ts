import { VFS_DOC_SOFT_LIMIT_BYTES as SOFT_LIMIT_BYTES } from '@domain/browser/vfs/constants';
import { buildUnifiedDiff } from '@domain/browser/vfs/engine';
import { foldVfsPath, normalizeVfsPath } from '@domain/browser/vfs/path';
import type {
  RoomVfsApi,
  VfsChangeEvent,
  VfsDiffResult,
  VfsDocSummary,
  VfsErrorCode,
  VfsHistoryEntry,
  VfsReadDocResult,
  VfsRemoved,
  VfsReverted,
  VfsRevisionAttribution,
  VfsRoomState,
  VfsSaved,
} from './protocol.model';

/**
 * An in-memory `RoomVfsApi` for specs and for building the documents UI before the data plane runs a real engine. It
 * keeps the contract's semantics: whole-text writes with `baseRev` conflict checks, newest-first history, the engine's
 * own diff, reverts and deletions as commits, restore, and change events for this device and for `remoteWrite` (a peer's
 * edit). It does no encryption, sync or storage.
 */
type Commit = {
  /** `tree`: a delete or restore, which keeps the text and its revision (as the engine's tree commits do). */
  readonly scope: 'doc' | 'tree';
  readonly commitId: string;
  readonly rev: string;
  readonly text: string;
  readonly deleted: boolean;
  readonly at: number;
  readonly lamport: number;
  readonly memberId: string;
  readonly deviceId: string;
  readonly message?: string;
  readonly revertsCommit?: string;
};
type Doc = { readonly nodeId: string; path: string; readonly createdBy: string; commits: Commit[] };
type Room = { readonly docs: Map<string, Doc>; readonly listeners: Set<(event: VfsChangeEvent) => void>; cursor: number; state: VfsRoomState };
type Author = { readonly memberId: string; readonly deviceId: string };

const encoder = new TextEncoder();

export function vfsError(code: VfsErrorCode, message: string): Error & { readonly code: VfsErrorCode } {
  return Object.assign(new Error(message), { code });
}

export class FakeRoomVfs implements RoomVfsApi {
  private readonly rooms = new Map<string, Room>();
  private next = 0;
  private lamport = 0;

  constructor(
    private readonly self: Author = { memberId: 'm-self', deviceId: 'd-self' },
    private readonly now: () => number = () => Date.now(),
    /** Where a room starts: ready, unless a spec sets otherwise. */
    private readonly initial: VfsRoomState = { status: 'ready', epoch: 1 },
  ) {}

  /** Moves a room's state, and tells its listeners as the engine does (`epoch-updated`). */
  setState(roomId: string, state: VfsRoomState): void {
    const room = this.room(roomId);
    room.state = state;
    this.emit(roomId, { kind: 'epoch-updated', epoch: state.epoch, source: 'remote' });
  }

  /** A peer's whole-text write, arriving as the data plane would deliver it. */
  remoteWrite(roomId: string, nodeIdOrPath: string, text: string, author: Author = { memberId: 'm-peer', deviceId: 'd-peer' }): VfsSaved {
    return this.commitText(roomId, nodeIdOrPath, text, author, 'remote', {});
  }

  state(roomId: string): VfsRoomState {
    return this.room(roomId).state;
  }

  async list(roomId: string, opts?: { readonly includeDeleted?: boolean }): Promise<readonly VfsDocSummary[]> {
    await tick();
    return [...this.room(roomId).docs.values()]
      .filter(doc => opts?.includeDeleted === true || !head(doc).deleted)
      .map(doc => summary(doc))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async read(roomId: string, nodeIdOrPath: string, opts?: { readonly rev?: string }): Promise<VfsReadDocResult> {
    await tick();
    const doc = this.find(roomId, nodeIdOrPath, true);
    const at = opts?.rev === undefined ? head(doc) : doc.commits.find(c => c.rev === opts.rev);
    if (!at) throw vfsError('VFS_NOT_FOUND', `No revision ${opts?.rev ?? ''} of ${doc.path}.`);
    const bytes = encoder.encode(at.text).length;
    return { ...summary(doc), rev: at.rev, text: at.text, bytes, overSoftLimit: bytes > SOFT_LIMIT_BYTES, deleted: at.deleted };
  }

  async write(
    roomId: string,
    nodeIdOrPath: string,
    text: string,
    opts?: { readonly baseRev?: string; readonly message?: string; readonly createOnly?: boolean }
  ): Promise<VfsSaved> {
    await tick();
    return this.commitText(roomId, nodeIdOrPath, text, this.self, 'self', opts ?? {});
  }

  async history(roomId: string, nodeIdOrPath: string, opts?: { readonly limit?: number }): Promise<readonly VfsHistoryEntry[]> {
    await tick();
    const doc = this.find(roomId, nodeIdOrPath, true);
    const entries = [...doc.commits].reverse().map((c): VfsHistoryEntry => ({
      commitId: c.commitId, scope: c.scope, nodeId: doc.nodeId, rev: c.rev, docFrontier: [c.rev], authorMemberId: c.memberId,
      authorDeviceId: c.deviceId, at: c.at, lamport: c.lamport,
      ...(c.message !== undefined ? { message: c.message } : {}),
      ...(c.revertsCommit !== undefined ? { revertsCommit: c.revertsCommit } : {}),
    }));
    return opts?.limit !== undefined && opts.limit > 0 ? entries.slice(0, opts.limit) : entries;
  }

  async attributeRevision(
    roomId: string,
    nodeIdOrPath: string,
    opts?: { readonly sinceRev?: string },
  ): Promise<VfsRevisionAttribution> {
    await tick();
    const doc = this.find(roomId, nodeIdOrPath, true);
    const latest = head(doc);
    const hasCommitForRev = doc.commits.some(c => c.scope === 'doc' && c.rev === latest.rev);
    const latestAt = latest.at > 0 ? latest.at : undefined;
    const collect = (slice: readonly Commit[]): string[] => {
      const seen = new Set<string>();
      const authors: string[] = [];
      for (let i = slice.length - 1; i >= 0; i--) {
        const c = slice[i];
        if (c.scope !== 'doc' || !c.memberId || seen.has(c.memberId)) continue;
        seen.add(c.memberId);
        authors.push(c.memberId);
      }
      return authors;
    };

    if (opts?.sinceRev === undefined) {
      const authors = collect(doc.commits);
      return {
        rev: latest.rev,
        complete: true,
        authorMemberIds: authors.length > 0 ? authors : doc.createdBy ? [doc.createdBy] : [],
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      };
    }

    if (opts.sinceRev === latest.rev) {
      return {
        rev: latest.rev,
        sinceRev: opts.sinceRev,
        complete: true,
        authorMemberIds: [],
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      };
    }

    let sinceIdx = -1;
    for (let i = doc.commits.length - 1; i >= 0; i--) {
      if (doc.commits[i].rev === opts.sinceRev) {
        sinceIdx = i;
        break;
      }
    }
    if (sinceIdx === -1) {
      return {
        rev: latest.rev,
        sinceRev: opts.sinceRev,
        complete: false,
        authorMemberIds: collect(doc.commits),
        hasCommitForRev,
        ...(latestAt !== undefined ? { latestAt } : {}),
      };
    }

    return {
      rev: latest.rev,
      sinceRev: opts.sinceRev,
      complete: true,
      authorMemberIds: collect(doc.commits.slice(sinceIdx + 1)),
      hasCommitForRev,
      ...(latestAt !== undefined ? { latestAt } : {}),
    };
  }

  async diff(roomId: string, nodeIdOrPath: string, fromRev: string, toRev = 'head'): Promise<VfsDiffResult> {
    await tick();
    const doc = this.find(roomId, nodeIdOrPath, true);
    const at = (rev: string) => (rev === 'head' ? head(doc) : doc.commits.find(c => c.rev === rev));
    const from = at(fromRev), to = at(toRev);
    if (!from || !to) throw vfsError('VFS_NOT_FOUND', `No revision ${from ? toRev : fromRev} of ${doc.path}.`);
    return { nodeId: doc.nodeId, path: doc.path, fromRev: from.rev, toRev: to.rev, ...buildUnifiedDiff(doc.path, from.text, to.text) };
  }

  async revert(roomId: string, nodeIdOrPath: string, targetCommitId: string, opts?: { readonly baseRev?: string; readonly message?: string }): Promise<VfsReverted> {
    await tick();
    const doc = this.find(roomId, nodeIdOrPath, true);
    const target = doc.commits.find(c => c.commitId === targetCommitId);
    if (!target) throw vfsError('VFS_NOT_FOUND', `No commit ${targetCommitId} in ${doc.path}.`);
    const noChanges = head(doc).text === target.text;
    const saved = this.commitText(roomId, doc.nodeId, target.text, this.self, 'self', { ...opts, revertsCommit: targetCommitId }, 'doc-reverted');
    return { ...saved, targetCommitId, noChanges, concurrentEditsDuringRevert: [] };
  }

  async remove(roomId: string, nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved> {
    await tick();
    return this.setDeleted(roomId, nodeIdOrPath, true, opts?.message);
  }

  async restore(roomId: string, nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved> {
    await tick();
    return this.setDeleted(roomId, nodeIdOrPath, false, opts?.message);
  }

  changes(roomId: string, listener: (event: VfsChangeEvent) => void): () => void {
    const listeners = this.room(roomId).listeners;
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  private room(roomId: string): Room {
    let room = this.rooms.get(roomId);
    if (!room) this.rooms.set(roomId, (room = { docs: new Map(), listeners: new Set(), cursor: 0, state: this.initial }));
    return room;
  }

  private find(roomId: string, nodeIdOrPath: string, required: true): Doc;
  private find(roomId: string, nodeIdOrPath: string, required: false): Doc | undefined;
  private find(roomId: string, nodeIdOrPath: string, required: boolean): Doc | undefined {
    const docs = this.room(roomId).docs;
    // As the engine resolves a path: normalized and case-folded, live documents before deleted ones.
    let folded: string | undefined;
    try { folded = foldVfsPath(normalizeVfsPath(nodeIdOrPath)); } catch { folded = undefined; }
    const byPath = [...docs.values()].filter(d => folded !== undefined && foldVfsPath(d.path) === folded);
    const doc = docs.get(nodeIdOrPath) ?? byPath.find(d => !head(d).deleted) ?? byPath.at(0);
    if (!doc && required) throw vfsError('VFS_NOT_FOUND', `No document ${nodeIdOrPath} in this room.`);
    return doc;
  }

  private writable(roomId: string): void {
    const state = this.room(roomId).state;
    if (state.status === 'waiting-epoch' || state.status === 'waiting-roster' || state.epoch < 1) throw vfsError('VFS_EPOCH_UNINITIALIZED', 'The room\'s documents are not set up yet.');
    if (state.status !== 'ready') throw vfsError('VFS_STORAGE_CLOSED', state.error ?? 'The room\'s documents are not available.');
  }

  private commitText(
    roomId: string, nodeIdOrPath: string, text: string, author: Author, source: 'self' | 'remote',
    opts: { readonly baseRev?: string; readonly message?: string; readonly revertsCommit?: string; readonly createOnly?: boolean },
    kind?: VfsChangeEvent['kind'],
  ): VfsSaved {
    this.writable(roomId);
    let doc = this.find(roomId, nodeIdOrPath, false);
    // Only live documents take a write (the engine's upsertDoc): a deleted one named by node id is not found, and a
    // path whose only document is deleted makes a new one.
    if (doc && head(doc).deleted) {
      if (this.room(roomId).docs.has(nodeIdOrPath)) throw vfsError('VFS_NOT_FOUND', `${doc.path} is deleted.`);
      doc = undefined;
    }
    if (!doc && opts.baseRev !== undefined) throw vfsError('VFS_NOT_FOUND', `No live document ${nodeIdOrPath} to write over.`);
    if (doc && opts.createOnly) throw vfsError('VFS_ALREADY_EXISTS', `${doc.path} already exists.`);
    const created = !doc;
    if (!doc) {
      // The engine's own path rules: refused with VFS_INVALID_PATH.
      doc = { nodeId: `node-${String(++this.next)}`, path: normalizeVfsPath(nodeIdOrPath), createdBy: author.memberId, commits: [] };
      this.room(roomId).docs.set(doc.nodeId, doc);
    } else if (opts.baseRev !== undefined && opts.baseRev !== head(doc).rev) {
      throw vfsError('VFS_CONFLICT', `${doc.path} changed since revision ${opts.baseRev}.`);
    }
    const commit = this.append(doc, 'doc', text, false, author, opts.message, opts.revertsCommit);
    this.emit(roomId, { kind: kind ?? (created ? 'doc-created' : 'doc-updated'), nodeId: doc.nodeId, path: doc.path, rev: commit.rev, commitId: commit.commitId, authorMemberId: author.memberId, authorDeviceId: author.deviceId, source });
    const bytes = encoder.encode(text).length;
    return { nodeId: doc.nodeId, path: doc.path, rev: commit.rev, commitId: commit.commitId, bytes, overSoftLimit: bytes > SOFT_LIMIT_BYTES, replayed: false };
  }

  private setDeleted(roomId: string, nodeIdOrPath: string, deleted: boolean, message?: string): VfsRemoved {
    this.writable(roomId);
    const doc = this.find(roomId, nodeIdOrPath, true);
    if (head(doc).deleted === deleted) throw vfsError(deleted ? 'VFS_NOT_FOUND' : 'VFS_ALREADY_EXISTS', `${doc.path} is ${deleted ? 'already deleted' : 'not deleted'}.`);
    const commit = this.append(doc, 'tree', head(doc).text, deleted, this.self, message);
    this.emit(roomId, { kind: deleted ? 'doc-deleted' : 'doc-restored', nodeId: doc.nodeId, path: doc.path, rev: commit.rev, commitId: commit.commitId, authorMemberId: this.self.memberId, authorDeviceId: this.self.deviceId, source: 'self' });
    return { nodeId: doc.nodeId, path: doc.path, deleted, commitId: commit.commitId, replayed: false };
  }

  private append(doc: Doc, scope: Commit['scope'], text: string, deleted: boolean, author: Author, message?: string, revertsCommit?: string): Commit {
    const n = ++this.next;
    const rev = scope === 'tree' ? head(doc).rev : `rev-${String(n)}`;
    const commit: Commit = {
      scope, commitId: `commit-${String(n)}`, rev, text, deleted, at: this.now(), lamport: ++this.lamport,
      memberId: author.memberId, deviceId: author.deviceId,
      ...(message !== undefined ? { message } : {}),
      ...(revertsCommit !== undefined ? { revertsCommit } : {}),
    };
    doc.commits = [...doc.commits, commit];
    return commit;
  }

  private emit(roomId: string, event: Omit<VfsChangeEvent, 'cursor' | 'roomId' | 'at'>): void {
    const room = this.room(roomId);
    const full: VfsChangeEvent = { ...event, cursor: ++room.cursor, roomId, at: this.now() };
    for (const listener of [...room.listeners]) listener(full);
  }
}

/** Answers after a tick, as the engine behind the data plane does: nothing returns synchronously. */
const tick = () => Promise.resolve();

function head(doc: Doc): Commit {
  const last = doc.commits.at(-1);
  if (!last) throw vfsError('VFS_NOT_FOUND', `${doc.path} has no revision.`);
  return last;
}

function summary(doc: Doc): VfsDocSummary {
  const last = head(doc), bytes = encoder.encode(last.text).length;
  return {
    nodeId: doc.nodeId, path: doc.path, rawPath: doc.path, hasConflict: false, rev: last.rev, bytes,
    overSoftLimit: bytes > SOFT_LIMIT_BYTES, deleted: last.deleted, createdBy: doc.createdBy, updatedBy: last.memberId, updatedAt: last.at,
  };
}
