import { FakeRoomVfs } from './fake-room-vfs';
import type { VfsChangeEvent } from './protocol.model';

const ROOM = '11111111-1111-4111-8111-111111111111';

describe('FakeRoomVfs (the RoomVfsApi contract)', () => {
  it('creates on a new path, then writes over a base revision and refuses a stale one', async () => {
    let t = 1_000;
    const vfs = new FakeRoomVfs(undefined, () => t++);
    const events: VfsChangeEvent[] = [];
    const stop = vfs.changes(ROOM, e => events.push(e));

    const created = await vfs.write(ROOM, 'notes/plan.md', 'one\n');
    expect(created.path).toBe('notes/plan.md');
    expect('outbound' in created).toBe(false);
    const read = await vfs.read(ROOM, created.nodeId);
    expect([read.text, read.rev, read.deleted]).toEqual(['one\n', created.rev, false]);

    const second = await vfs.write(ROOM, 'notes/plan.md', 'one\ntwo\n', { baseRev: created.rev, message: 'add two' });
    await expect(vfs.write(ROOM, created.nodeId, 'lost\n', { baseRev: created.rev })).rejects.toMatchObject({ code: 'VFS_CONFLICT' });
    expect((await vfs.read(ROOM, created.nodeId)).text).toBe('one\ntwo\n');
    // An earlier revision, from history.
    expect((await vfs.read(ROOM, created.nodeId, { rev: created.rev })).text).toBe('one\n');

    const history = await vfs.history(ROOM, created.nodeId);
    expect(history.map(h => h.commitId)).toEqual([second.commitId, created.commitId]);
    expect(history[0]?.message).toBe('add two');
    expect(await vfs.history(ROOM, created.nodeId, { limit: 1 })).toHaveLength(1);

    const diff = await vfs.diff(ROOM, created.nodeId, created.rev);
    expect([diff.identical, diff.addedLines, diff.removedLines]).toEqual([false, 1, 0]);
    expect(diff.unified).toContain('+two');

    expect(events.map(e => [e.kind, e.source])).toEqual([['doc-created', 'self'], ['doc-updated', 'self']]);
    stop();
    await vfs.write(ROOM, created.nodeId, 'three\n');
    expect(events).toHaveLength(2);
  });

  it('reverts, deletes and restores as commits, and lists deleted documents only when asked', async () => {
    const vfs = new FakeRoomVfs();
    const first = await vfs.write(ROOM, 'a.md', 'v1');
    await vfs.write(ROOM, 'a.md', 'v2');
    const reverted = await vfs.revert(ROOM, first.nodeId, first.commitId);
    expect([reverted.targetCommitId, reverted.noChanges]).toEqual([first.commitId, false]);
    expect((await vfs.read(ROOM, 'a.md')).text).toBe('v1');
    expect((await vfs.history(ROOM, 'a.md'))[0]?.revertsCommit).toBe(first.commitId);

    expect(await vfs.remove(ROOM, 'a.md')).toMatchObject({ deleted: true });
    expect(await vfs.list(ROOM)).toEqual([]);
    expect((await vfs.list(ROOM, { includeDeleted: true })).map(d => [d.path, d.deleted])).toEqual([['a.md', true]]);
    await expect(vfs.remove(ROOM, first.nodeId)).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
    expect(await vfs.restore(ROOM, first.nodeId)).toMatchObject({ deleted: false });
    expect((await vfs.list(ROOM)).map(d => d.path)).toEqual(['a.md']);
  });

  it('writes nothing before the room is set up, and says when its state moves', async () => {
    const vfs = new FakeRoomVfs(undefined, undefined, { status: 'waiting-epoch', epoch: 0 });
    const events: VfsChangeEvent[] = [];
    vfs.changes(ROOM, e => events.push(e));
    await expect(vfs.write(ROOM, 'a.md', 'x')).rejects.toMatchObject({ code: 'VFS_EPOCH_UNINITIALIZED' });
    vfs.setState(ROOM, { status: 'ready', epoch: 1 });
    expect(vfs.state(ROOM)).toEqual({ status: 'ready', epoch: 1 });
    expect(events.map(e => [e.kind, e.epoch])).toEqual([['epoch-updated', 1]]);
    await expect(vfs.write(ROOM, 'a.md', 'x')).resolves.toMatchObject({ path: 'a.md' });
    // A peer's edit arrives as a remote change.
    vfs.remoteWrite(ROOM, 'a.md', 'y');
    expect(events.at(-1)).toMatchObject({ kind: 'doc-updated', source: 'remote', authorMemberId: 'm-peer' });
    await expect(vfs.read(ROOM, 'missing.md')).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
  });

  it('writes only live documents: a deleted path makes a new one, a deleted node id or a base revision with nothing live is not found', async () => {
    const vfs = new FakeRoomVfs();
    const old = await vfs.write(ROOM, 'a.md', 'old');
    await vfs.remove(ROOM, old.nodeId);
    await expect(vfs.write(ROOM, old.nodeId, 'x')).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
    await expect(vfs.write(ROOM, 'a.md', 'x', { baseRev: old.rev })).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
    await expect(vfs.write(ROOM, 'never.md', 'x', { baseRev: 'rev-0' })).rejects.toMatchObject({ code: 'VFS_NOT_FOUND' });
    const fresh = await vfs.write(ROOM, 'A.md', 'new', { createOnly: true });
    expect(fresh.nodeId).not.toBe(old.nodeId);
    expect((await vfs.read(ROOM, 'a.md')).text).toBe('new');
    const listed = await vfs.list(ROOM, { includeDeleted: true });
    expect(listed.filter(d => d.deleted).map(d => d.nodeId)).toEqual([old.nodeId]);
    expect(listed.filter(d => !d.deleted).map(d => d.nodeId)).toEqual([fresh.nodeId]);
    await expect(vfs.write(ROOM, 'a.md', 'again', { createOnly: true })).rejects.toMatchObject({ code: 'VFS_ALREADY_EXISTS' });
  });
});
