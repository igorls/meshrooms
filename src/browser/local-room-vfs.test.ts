import { expect, test } from 'bun:test';
import { localRoomVfs, type LocalApiCall } from './local-room-vfs';
import type { VfsChangeEvent } from './vfs/engine';

const roomId = 'b3c1a1f0-0000-4000-8000-000000000001';
const settle = async (times = 4) => { for (let i = 0; i < times; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const event = (cursor: number, kind: VfsChangeEvent['kind'], extra: Partial<VfsChangeEvent> = {}): VfsChangeEvent =>
  ({ cursor, kind, roomId, at: cursor, source: 'remote', ...extra });

/** A local API whose answers the test sets per call, recording what the page asked. */
function fakeApi() {
  const asked: { path: string; init?: { method?: string; json?: unknown } }[] = [];
  const answers = new Map<string, (path: string, json?: unknown) => unknown>();
  const call: LocalApiCall = async <T>(path: string, init?: { method?: 'POST'; json?: unknown; timeout?: number }) => {
    asked.push({ path, ...(init ? { init } : {}) });
    const name = path.replace(`/api/local/rooms/${roomId}/vfs/`, '').split('?')[0];
    const answer = answers.get(name);
    if (!answer) throw Object.assign(new Error(`no answer for ${name}`), { code: 'test-unset', status: 500 });
    return answer(path, init?.json) as T;
  };
  /** A runner's change feed: only what came after the cursor asked for. */
  const feed = (events: () => VfsChangeEvent[], cursor: () => number) => answers.set('changes', path => {
    const after = Number(new URL(path, 'http://x').searchParams.get('after'));
    return { events: events().filter(e => e.cursor > after), cursor: cursor() };
  });
  const paths = (name: string) => asked.filter(a => a.path.includes(`/vfs/${name}`)).map(a => a.path.split('?')[1] ?? '');
  return { asked, answers, call, feed, paths };
}
/** Timers the test runs by hand. */
function manualTimers() {
  const due: { run: () => void; ms: number }[] = [];
  return {
    due,
    timers: { now: () => 42, setTimer: (run: () => void, ms: number) => { const t = { run, ms }; due.push(t); return t; }, clearTimer: (t: unknown) => { const i = due.indexOf(t as never); if (i >= 0) due.splice(i, 1); } },
    fire: () => { for (const t of due.splice(0)) t.run(); },
  };
}

test('nothing is asked until the documents are used; then loading, and ready, told as an epoch update', async () => {
  const api = fakeApi();
  api.answers.set('state', () => ({ roomId, epoch: 1, cursor: 7 }));
  api.feed(() => [], () => 7);
  const vfs = localRoomVfs(roomId, api.call, { now: () => 42 });
  vfs.refresh();
  await settle();
  expect(api.asked).toEqual([]);
  const told: VfsChangeEvent[] = [];
  vfs.changes(e => told.push(e));
  expect(vfs.state()).toEqual({ status: 'loading', epoch: 0 });
  await settle();
  expect(vfs.state()).toEqual({ status: 'ready', epoch: 1 });
  expect(told).toEqual([{ cursor: 7, kind: 'epoch-updated', roomId, epoch: 1, at: 42, source: 'remote' }]);
  vfs.dispose();
});

test('a room whose host has not set the documents up waits for its epoch, and a new epoch makes it ready', async () => {
  const api = fakeApi();
  let epoch = 0;
  api.answers.set('state', () => ({ roomId, epoch, cursor: epoch }));
  api.feed(() => (epoch ? [event(1, 'epoch-updated', { epoch: 1 })] : []), () => epoch);
  const vfs = localRoomVfs(roomId, api.call);
  vfs.state();
  await settle();
  expect(vfs.state()).toEqual({ status: 'waiting-epoch', epoch: 0 });
  epoch = 1;
  vfs.refresh();
  await settle(6);
  expect(vfs.state()).toEqual({ status: 'ready', epoch: 1 });
  vfs.dispose();
});

test('a device the host has not confirmed waits for the roster when the service says so', async () => {
  const api = fakeApi();
  let epochState = 'waiting-for-roster';
  api.answers.set('state', () => ({ roomId, epoch: 0, cursor: 0, epochState }));
  api.feed(() => [], () => 0);
  const vfs = localRoomVfs(roomId, api.call);
  vfs.state();
  await settle();
  expect(vfs.state()).toEqual({ status: 'waiting-roster', epoch: 0 });
  epochState = 'waiting-for-host';
  vfs.refresh();
  await settle(6);
  expect(vfs.state()).toEqual({ status: 'waiting-epoch', epoch: 0 });
  vfs.dispose();
});

test('a change in the feed reads what changed since the cursor and tells it in order; refreshes asked meanwhile run once after', async () => {
  const api = fakeApi();
  api.answers.set('state', () => ({ roomId, epoch: 1, cursor: 3 }));
  let events: VfsChangeEvent[] = [], cursor = 3;
  api.feed(() => events, () => cursor);
  const vfs = localRoomVfs(roomId, api.call);
  const told: VfsChangeEvent[] = [];
  vfs.changes(e => told.push(e));
  await settle();
  events = [event(4, 'doc-created', { nodeId: 'n1' }), event(5, 'doc-updated', { nodeId: 'n1', authorMemberId: 'm1' })];
  cursor = 5;
  vfs.refresh(); vfs.refresh(); vfs.refresh();
  await settle(6);
  expect(told.filter(e => e.kind !== 'epoch-updated').map(e => [e.cursor, e.kind, e.authorMemberId])).toEqual([[4, 'doc-created', undefined], [5, 'doc-updated', 'm1']]);
  // The first read when the documents were first used, the one asked, and one more for the refreshes asked while it ran.
  expect(api.paths('changes')).toEqual(['after=3', 'after=3', 'after=5']);
  vfs.dispose();
});

test('this page\'s own changes stay `self`; the runner\'s other `self` changes (another page of this device) are someone else\'s', async () => {
  const api = fakeApi();
  api.answers.set('state', () => ({ roomId, epoch: 1, cursor: 0 }));
  const events: VfsChangeEvent[] = [];
  api.feed(() => events, () => events.length);
  api.answers.set('write', () => {
    events.push(event(events.length + 1, 'doc-updated', { nodeId: 'n1', commitId: 'mine', source: 'self' }));
    return { nodeId: 'n1', rev: 'r2', commitId: 'mine', replayed: false };
  });
  const vfs = localRoomVfs(roomId, api.call);
  const told: VfsChangeEvent[] = [];
  vfs.changes(e => told.push(e));
  await settle();
  // A save of this page's: what it changed is read at once, without waiting for the feed.
  await vfs.write('n1', 'text', { baseRev: 'r1' });
  await settle();
  expect(told.filter(e => e.kind === 'doc-updated').map(e => [e.commitId, e.source])).toEqual([['mine', 'self']]);
  // Another page of this device saves: the runner calls it `self` too.
  events.push(event(events.length + 1, 'doc-updated', { nodeId: 'n1', commitId: 'theirs', source: 'self' }));
  vfs.refresh();
  await settle();
  expect(told.filter(e => e.kind === 'doc-updated').map(e => [e.commitId, e.source])).toEqual([['mine', 'self'], ['theirs', 'remote']]);
  vfs.dispose();
});

test('unavailable with the reason when the person device can\'t be asked; asked again after a while, and ready once it answers', async () => {
  const api = fakeApi(), clock = manualTimers();
  let up = false;
  api.answers.set('state', () => {
    if (!up) throw Object.assign(new Error('Meshrooms on this computer isn’t connected to this room right now.'), { code: 'runner-stopped', status: 503 });
    return { roomId, epoch: 2, cursor: 9 };
  });
  api.feed(() => [], () => 9);
  const vfs = localRoomVfs(roomId, api.call, clock.timers);
  vfs.state();
  await settle();
  expect(vfs.state()).toEqual({ status: 'unavailable', epoch: 0, error: 'Meshrooms on this computer isn’t connected to this room right now.' });
  expect(clock.due.map(t => t.ms)).toEqual([2_000]);
  clock.fire();
  await settle();
  expect(clock.due.map(t => t.ms)).toEqual([4_000]);
  up = true;
  clock.fire();
  await settle(6);
  expect(vfs.state()).toEqual({ status: 'ready', epoch: 2 });
  expect(clock.due).toEqual([]);
  vfs.dispose();
});

test("what asking again won't mend (documents turned off) is not asked again on a timer, only at the next event", async () => {
  const api = fakeApi(), clock = manualTimers();
  let off = true;
  api.answers.set('state', () => {
    if (off) throw Object.assign(new Error('Shared documents are turned off on this computer.'), { code: 'VFS_DISABLED', status: 403 });
    return { roomId, epoch: 1, cursor: 0 };
  });
  api.feed(() => [], () => 0);
  const vfs = localRoomVfs(roomId, api.call, clock.timers);
  vfs.state();
  await settle();
  expect(vfs.state().status).toBe('unavailable');
  expect(clock.due).toEqual([]);
  off = false;
  vfs.refresh();
  await settle(6);
  expect(vfs.state()).toEqual({ status: 'ready', epoch: 1 });
  vfs.dispose();
});

test('a failed read of the changes keeps the state, and is tried again', async () => {
  const api = fakeApi(), clock = manualTimers();
  api.answers.set('state', () => ({ roomId, epoch: 1, cursor: 0 }));
  let fail = true;
  api.answers.set('changes', () => {
    if (fail) throw Object.assign(new Error('took too long'), { code: 'VFS_TIMEOUT', status: 504 });
    return { events: [event(1, 'doc-created', { nodeId: 'n1' })], cursor: 1 };
  });
  const vfs = localRoomVfs(roomId, api.call, clock.timers);
  const told: VfsChangeEvent[] = [];
  vfs.changes(e => told.push(e));
  await settle();
  expect(vfs.state()).toEqual({ status: 'ready', epoch: 1 });
  expect(clock.due.length).toBe(1);
  fail = false;
  clock.fire();
  await settle();
  expect(told.filter(e => e.kind === 'doc-created').length).toBe(1);
  vfs.dispose();
});

test('the calls name the room\'s routes, and a change carries its own request id', async () => {
  const api = fakeApi();
  api.answers.set('state', () => ({ roomId, epoch: 1, cursor: 0 }));
  api.feed(() => [], () => 0);
  for (const name of ['list', 'doc', 'history', 'diff']) api.answers.set(name, () => (name === 'list' ? { docs: [] } : name === 'history' ? { entries: [] } : {}));
  for (const name of ['write', 'revert', 'remove', 'restore']) api.answers.set(name, () => ({ nodeId: 'n1' }));
  const vfs = localRoomVfs(roomId, api.call);
  vfs.state();
  await settle();
  api.asked.length = 0;
  await vfs.list({ includeDeleted: true });
  await vfs.read('notes/a b.md', { rev: 'r1' });
  await vfs.history('n1', { limit: 5 });
  await vfs.diff('n1', 'c1');
  await vfs.write('notes/new.md', 'text', { createOnly: true });
  await vfs.revert('n1', 'c1', { baseRev: 'r2' });
  await vfs.remove('n1');
  await vfs.restore('n1', { message: 'back' });
  await settle();
  const at = `/api/local/rooms/${roomId}/vfs`;
  expect(api.asked.map(a => a.path).filter(p => !p.includes('/changes') && !p.includes('/state'))).toEqual([
    `${at}/list?deleted=1`, `${at}/doc?target=notes%2Fa%20b.md&rev=r1`, `${at}/history?target=n1&limit=5`, `${at}/diff?target=n1&from=c1`,
    `${at}/write`, `${at}/revert`, `${at}/remove`, `${at}/restore`,
  ]);
  const bodies = api.asked.filter(a => a.init?.method === 'POST').map(a => a.init?.json as Record<string, unknown>);
  expect(bodies.map(({ requestId: _, ...rest }) => rest)).toEqual([
    { target: 'notes/new.md', text: 'text', createOnly: true }, { target: 'n1', commitId: 'c1', baseRev: 'r2' }, { target: 'n1' }, { target: 'n1', message: 'back' },
  ]);
  for (const body of bodies) expect(body.requestId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(new Set(bodies.map(b => b.requestId)).size).toBe(4);
  vfs.dispose();
});

test('after dispose nothing more is read, told or retried', async () => {
  const api = fakeApi(), clock = manualTimers();
  api.answers.set('state', () => ({ roomId, epoch: 1, cursor: 0 }));
  api.answers.set('changes', () => { throw Object.assign(new Error('busy'), { code: 'VFS_TIMEOUT', status: 504 }); });
  const vfs = localRoomVfs(roomId, api.call, clock.timers);
  const told: VfsChangeEvent[] = [];
  vfs.changes(e => told.push(e));
  await settle();
  expect(clock.due.length).toBe(1);
  vfs.dispose();
  expect(clock.due).toEqual([]);
  const before = api.asked.length, toldBefore = told.length;
  vfs.refresh();
  await settle();
  expect(api.asked.length).toBe(before);
  expect(told.length).toBe(toldBefore);
});
