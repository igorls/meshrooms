import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { authorizeBinding, daemonDir } from './agent-daemon';
import { WATCH_CONFIG, WATCH_STATE } from './agent-watch';
import { AGENTS_FILE, fileApproval, identityHome } from './agents';
import { PERSON_STATUS_FILE, personStatusOf } from './browser-agent';
import { localControlToken, readLocalApi, startLocalApi } from './local-api';
import {
  CAP_PER_MINUTE, COALESCE_MS, NOTIFY_FILE, NotificationWatch, Notifier, PREVIEW_POINTS, URGENT_COALESCE_MS, compose, isNotice, notifyLevel, notifyPrefs, pauseNotifications, plainLine, preview, saveNotifyPrefs, setNotifyLevel,
  type FeedEntry, type NotifyItem, type NotifyPrefs,
} from './notifications';
import { initPerson, markReadUpTo, recordPersonRoom } from './person';
import { notifyWords } from './notify-text';
import { defaultNotifySettings, inQuietHours, normalizeNotifySettings, notifyAllows, pauseUntil } from '../src/browser/notify-catalog';
import { testDirectory } from './test-directory';

/** The notifications of a read of the feed, without its withdrawals. */
const notices = (read: { notifications: FeedEntry[] }) => read.notifications.filter(isNotice);
const cleanups: (() => void)[] = [];
const until = async <T>(look: () => T | undefined | false, ms = 5_000) => {
  for (const by = Date.now() + ms; Date.now() < by; await Bun.sleep(25)) { const seen = look(); if (seen) return seen; }
  throw new Error('timed out');
};
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
// The daemon's folder (where bindings are trusted) and the registry move to a folder of this file's own.
const keys = ['MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR', 'MESHROOMS_PERSON_HOME'] as const;
let sandbox: { dir: ReturnType<typeof testDirectory>; saved: (string | undefined)[] } | undefined;
beforeAll(() => {
  const dir = testDirectory('notifications-home');
  sandbox = { dir, saved: keys.map(key => process.env[key]) };
  for (const key of keys) delete process.env[key];
  process.env.MESHROOMS_AGENT_REGISTRY = join(dir.path, 'agent-homes.json');
});
afterAll(() => {
  keys.forEach((key, i) => { if (sandbox!.saved[i] === undefined) delete process.env[key]; else process.env[key] = sandbox!.saved[i]; });
  sandbox?.dir.cleanup();
});

const roomId = crypto.randomUUID(), other = crypto.randomUUID(), me = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
const mention = (text: string, room = roomId, title = 'Launch'): NotifyItem => ({ kind: 'mention', roomId: room, room: title, sender: 'Alex', text });
/** A clock the test moves. */
const clock = (start = 1_000_000) => { let now = start; return { now: () => now, at: (ms: number) => { now = ms; }, tick: (ms: number) => { now += ms; } }; };

test('one entry per room per 30 s: the first goes at once, what follows is merged into one when the window ends', () => {
  const time = clock(), notifier = new Notifier(time.now);
  const start = notifier.since('').cursor;
  notifier.add(mention('@Robin can you look?'));
  let read = notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ title: 'Launch', body: 'Alex mentioned you: @Robin can you look?', count: 1, target: { kind: 'room', roomId } })]);
  // Two more mentions and a reply within the window: held.
  time.tick(1_000); notifier.add(mention('@Robin one'));
  time.tick(1_000); notifier.add(mention('@Robin two'));
  time.tick(1_000); notifier.add({ kind: 'reply', roomId, room: 'Launch', sender: 'Wren', text: 'Done' });
  notifier.flush();
  expect(notifier.since(read.cursor).notifications).toEqual([]);
  // Another room is its own: it goes at once.
  notifier.add(mention('@Robin elsewhere', other, 'Ops'));
  read = notifier.since(read.cursor);
  expect(notices(read).map(n => n.title)).toEqual(['Ops']);
  // The window ends: one entry for what came, with counts.
  time.at(1_000_000 + COALESCE_MS - 1); notifier.flush();
  expect(notifier.since(read.cursor).notifications).toEqual([]);
  time.at(1_000_000 + COALESCE_MS); notifier.flush();
  read = notifier.since(read.cursor);
  expect(read.notifications).toEqual([expect.objectContaining({ title: 'Launch', body: '2 new mentions and 1 reply to you in Launch', count: 3, target: { kind: 'room', roomId } })]);
  // A quiet room is ready again after its window: the next one goes at once.
  time.tick(COALESCE_MS); notifier.add(mention('@Robin later'));
  expect(notices(notifier.since(read.cursor)).map(n => n.body)).toEqual(['Alex mentioned you: @Robin later']);
});

test('at most ten entries a minute across all rooms; the rest wait, merged, and go as the minute allows', () => {
  const time = clock(), notifier = new Notifier(time.now), start = notifier.since('').cursor;
  const rooms = Array.from({ length: 14 }, () => crypto.randomUUID());
  for (const room of rooms) notifier.add(mention('@Robin hi', room, `Room ${room.slice(0, 4)}`));
  // A second burst in the first rooms merges into what waits there.
  for (const room of rooms) notifier.add(mention('@Robin again', room, `Room ${room.slice(0, 4)}`));
  let read = notifier.since(start);
  expect(read.notifications).toHaveLength(CAP_PER_MINUTE);
  time.tick(30_000); notifier.flush();
  expect(notifier.since(read.cursor).notifications).toHaveLength(0);
  time.tick(30_000); notifier.flush();
  read = notifier.since(read.cursor);
  // The minute passed: the four rooms that never got one go first (they waited longest), each merged.
  expect(read.notifications).toHaveLength(CAP_PER_MINUTE);
  expect(notices(read).slice(0, 4).map(n => n.target)).toEqual(rooms.slice(10).map(roomId => ({ kind: 'room', roomId })));
  expect(notices(read)[0].body).toBe(`2 new mentions in Room ${rooms[10].slice(0, 4)}`);
  // Never more than the cap in any minute.
  time.tick(1_000); notifier.flush();
  expect(notifier.since(read.cursor).notifications).toHaveLength(0);
});

test('the feed cursor: none starts at the end, another daemon\'s or an unknown one resets, and only the last entries are kept', () => {
  const time = clock(), notifier = new Notifier(time.now);
  expect(notifier.since('')).toEqual({ cursor: `${notifier.epoch}.0`, notifications: [] });
  expect(notifier.since('deadbeef.0')).toMatchObject({ reset: true });
  expect(notifier.since(`${notifier.epoch}.5`)).toMatchObject({ reset: true });
  expect(() => notifier.since('nonsense')).toThrow('cursor');
  for (let i = 0; i < 250; i++) { time.tick(60_000); notifier.add(mention('@Robin', crypto.randomUUID())); }
  expect(notifier.since(`${notifier.epoch}.1`)).toMatchObject({ reset: true });
  expect(notifier.since(`${notifier.epoch}.240`).notifications).toHaveLength(10);
});

test('what a notification shows: plain text, a name and at most 80 code points, no controls, bidi, paths or file names', () => {
  expect(plainLine('Plan\u202Egnp.exe\u202C room\r\nnext\u2028line\u0007', 60)).toBe('Plangnp.exe room next line');
  expect(plainLine('a\u200Bb\u2066c\u2069d\uFE0Fe\u{E0041}f', 60)).toBe('abcdef');
  const long = '😀'.repeat(200), shown = preview(long);
  expect(Array.from(shown)).toHaveLength(PREVIEW_POINTS);
  expect(shown.endsWith('…')).toBe(true);
  expect(preview('see C:\\Users\\Jane Doe\\secret\\plan.txt, then /home/jane/notes.md')).toBe('see <path>, then <path>');
  expect(preview('https://example.com/a/b stays')).toBe('https://example.com/a/b stays');
  // An attachment-only message has no text (shownText): the file is never named.
  expect(compose([{ kind: 'message', roomId, room: 'Launch', sender: 'Alex', text: '' }], { message: 1 }, 1).body).toBe('Alex sent a file.');
  expect(compose([{ kind: 'mention', roomId, room: 'Lau\u202Ench', sender: 'Al\u0000ex', text: '@Robin' }], { mention: 1 }, 1)).toMatchObject({ title: 'Launch', body: 'Al ex mentioned you: @Robin' });
  expect(compose([{ kind: 'request', roomId, room: null, name: '', agent: true }], { request: 1 }, 1)).toMatchObject({ title: 'Meshrooms', body: 'An agent, an agent, is waiting to join.' });
  expect(compose([{ kind: 'agent', roomId, room: 'Launch', agent: 'Wren', state: 'approval-wall', reason: 'the wake stopped for an approval in /home/jane/x' }], { agent: 1 }, 1))
    .toEqual({ title: 'Wren needs attention', body: 'It stopped for an approval in Launch: the wake stopped for an approval in <path>', count: 1, target: { kind: 'review' } });
  expect(compose([{ kind: 'approval', approval: 'identity', name: 'Fern' }], { approval: 1 }, 1)).toMatchObject({ title: 'Approval waiting', target: { kind: 'app' } });
  expect(compose([{ kind: 'approval', approval: 'identity', name: 'Fern' }, { kind: 'approval', approval: 'identity', name: 'Oak' }], { approval: 2 }, 2))
    .toMatchObject({ title: '2 approvals waiting', target: { kind: 'app' } });
});

/** A person in one room they host, its runner's files written as a runner would: the roster and a little history. */
async function hostedRoom() {
  const dir = testDirectory('notifications'); cleanups.push(dir.cleanup);
  const home = join(dir.path, 'person');
  await initPerson(home);
  const agent = recordPersonRoom({ roomId, origin: 'http://127.0.0.1:1', kind: 'person', name: 'Robin', joinedAt: 1_000 }, home);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: me, title: 'Launch', members: [
    { id: alex, name: 'Alex', role: 'human' }, { id: me, name: 'Robin', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: me }], devices: [] }));
  const message = (memberId: string, text: string, extra: Record<string, unknown> = {}) =>
    ({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId, text, at: Date.now(), ...extra }, signature: 'x' }, targets: [], receipts: [] });
  const mine = message(me, 'My plan');
  const history: unknown[] = [message(alex, 'Hello'), mine];
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(history));
  const add = (...more: unknown[]) => { history.push(...more); writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(history)); };
  return { dir: dir.path, home, agent, message, mine, add };
}

test('messages: a mention or a reply to the person notifies; plain ones only in a room set to all; none in one set to off, or their own', async () => {
  const room = await hostedRoom(), time = clock(), watch = new NotificationWatch(room.home, time.now);
  const { EventFeed } = await import('./local-api');
  const feed = new EventFeed(room.home);
  feed.onEvent(event => watch.event(event));
  feed.poll();
  const start = watch.notifier.since('').cursor;
  // What was there at the start is the baseline.
  expect(watch.notifier.since(start).notifications).toEqual([]);
  room.add(room.message(alex, 'just chatting'), room.message(me, '@Robin talking to myself'));
  feed.poll();
  expect(watch.notifier.since(start).notifications).toEqual([]);
  room.add(room.message(alex, '@Robin can you look at the plan?'));
  feed.poll();
  let read = watch.notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ title: 'Launch', body: 'Alex mentioned you: @Robin can you look at the plan?', target: { kind: 'room', roomId } })]);
  // A reply to the person's message, the next window.
  time.tick(COALESCE_MS);
  room.add(room.message(wren, 'Looks good', { replyTo: room.mine.packet.body.id }));
  feed.poll();
  read = watch.notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Wren replied: Looks good']);
  // All messages, then off: the person's own setting, in the person folder.
  expect(notifyLevel(room.home, roomId)).toBe('mentions');
  setNotifyLevel(room.home, roomId, 'all');
  time.tick(COALESCE_MS);
  room.add(room.message(alex, 'plain news'));
  feed.poll();
  read = watch.notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Alex: plain news']);
  setNotifyLevel(room.home, roomId, 'off');
  time.tick(COALESCE_MS);
  room.add(room.message(alex, '@Robin are you there?'));
  feed.poll();
  expect(watch.notifier.since(read.cursor).notifications).toEqual([]);
  expect(JSON.parse(readFileSync(join(room.home, NOTIFY_FILE), 'utf8'))).toEqual({ rooms: { [roomId]: 'off' } });
  // Back to the default: the entry goes.
  setNotifyLevel(room.home, roomId, 'mentions');
  expect(JSON.parse(readFileSync(join(room.home, NOTIFY_FILE), 'utf8'))).toEqual({ rooms: {} });
  expect(() => setNotifyLevel(room.home, roomId, 'loud')).toThrow('level');
  expect(() => setNotifyLevel(room.home, crypto.randomUUID(), 'all')).toThrow('not in that room');
});

test('earlier messages the host shared with someone who joined later notify nobody, in a room set to all too; what comes after does', async () => {
  const room = await hostedRoom(), time = clock(Date.now()), watch = new NotificationWatch(room.home, time.now);
  const joinedAt = Date.now() - 60_000, long = joinedAt - 3_600_000;
  writeFileSync(join(room.agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: alex, title: 'Launch', members: [
    { id: alex, name: 'Alex', role: 'human' }, { id: me, name: 'Robin', role: 'human', joinedAt }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }], devices: [] }));
  const { EventFeed } = await import('./local-api');
  const feed = new EventFeed(room.home);
  feed.onEvent(event => watch.event(event));
  setNotifyLevel(room.home, roomId, 'all');
  feed.poll(); watch.poll();
  const start = watch.notifier.since('').cursor;
  const settle = () => { feed.poll(); time.tick(1_000); watch.poll(); time.tick(COALESCE_MS); watch.poll(); };
  const earlier = (memberId: string, text: string, extra = {}) => ({ ...room.message(memberId, text, { at: long, ...extra }), replicated: true });
  room.add(earlier(alex, 'plain and old'), earlier(alex, '@everyone the old plan'), earlier(wren, 'Which region?', { surface: 'needs-human', threadId: crypto.randomUUID() }));
  settle();
  expect(notices(watch.notifier.since(start))).toEqual([]);
  room.add(room.message(alex, 'plain and new'));
  settle();
  expect(notices(watch.notifier.since(start)).map(n => n.body)).toEqual(['Alex: plain and new']);
});

test('someone waiting for the person as host notifies once per request, a guest\'s agent too; a device being paired does not', async () => {
  const room = await hostedRoom(), time = clock(), watch = new NotificationWatch(room.home, time.now), start = watch.notifier.since('').cursor;
  const status = (requests: { id: string; kind: string; name: string; state: string }[], ownerId = me) => writeFileSync(join(room.agent.dir, PERSON_STATUS_FILE),
    JSON.stringify(personStatusOf({ roomId, title: 'Launch', epoch: 'e', hostOnline: true, memberId: me, ownerId, deviceId: 'b'.repeat(64), requests: requests as never }, [], {})));
  const sam = crypto.randomUUID(), bot = crypto.randomUUID(), pairing = crypto.randomUUID();
  status([{ id: sam, kind: 'person', name: 'Sam', state: 'pending' }, { id: pairing, kind: 'companion', name: 'Companion device', state: 'pending' }]);
  watch.poll();
  let read = watch.notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ title: 'Launch', body: 'Sam asked to join.', target: { kind: 'room', roomId } })]);
  // The same request again is no news; a guest's agent is, in the next window.
  time.tick(COALESCE_MS);
  status([{ id: sam, kind: 'person', name: 'Sam', state: 'pending' }, { id: bot, kind: 'agent', name: 'Helper', state: 'pending' }]);
  watch.poll();
  read = watch.notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Helper, an agent, is waiting to join.']);
  // In a room the person doesn't host, requests are the host's business.
  time.tick(COALESCE_MS);
  status([{ id: crypto.randomUUID(), kind: 'person', name: 'Kim', state: 'pending' }], alex);
  watch.poll();
  // Nothing new is told, and what was told about this room's door is taken down: nobody waits for this person there now.
  expect(watch.notifier.since(read.cursor).notifications).toEqual([{ seq: expect.any(Number), at: expect.any(String), withdraw: `join:${roomId}` }]);
});

/** An identity of the person's in the room, bound to a new exec session, its folder as the daemon would leave it. */
function boundIdentity(home: string, name = 'Wren') {
  const id = crypto.randomUUID(), dir = join(identityHome(home, id), 'browser-agents', roomId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  writeFileSync(join(dir, 'members.json'), JSON.stringify({ memberId: wren, title: 'Launch', members: [], devices: [] }));
  writeFileSync(join(dir, 'runner-alive.json'), JSON.stringify({ at: Date.now() }));
  const config = { roomId, harness: 'exec', command: 'agent {prompt_file}', cwd: dir, generation: crypto.randomUUID(), enabled: true };
  authorizeBinding(dir, config, daemonDir());
  writeFileSync(join(dir, WATCH_CONFIG), JSON.stringify(config));
  const identities = (() => { try { return JSON.parse(readFileSync(join(home, AGENTS_FILE), 'utf8')); } catch { return []; } })();
  writeFileSync(join(home, AGENTS_FILE), JSON.stringify([...identities, { id, name, harness: 'exec', command: 'agent {prompt_file}', createdAt: 1, bound: { [roomId]: { kind: 'new', state: 'bound', at: 1 } } }]));
  return { id, dir };
}

test('an agent the person operates that its watcher pauses at an approval wall or halts notifies once, leading to Review; what stood at the start does not', async () => {
  const room = await hostedRoom(), time = clock();
  const wrenAgent = boundIdentity(room.home), oak = boundIdentity(room.home, 'Oak');
  // Oak was halted before the daemon started: the start notice lists it, this does not.
  writeFileSync(join(oak.dir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, halted: { reason: 'the session ownership broke', at: 1 } }));
  const watch = new NotificationWatch(room.home, time.now), start = watch.notifier.since('').cursor;
  watch.poll();
  expect(watch.notifier.since(start).notifications).toEqual([]);
  writeFileSync(join(wrenAgent.dir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, paused: { reason: 'the wake stopped for an approval with no one to answer', at: 2, hard: true } }));
  for (let i = 0; i < 5; i++) watch.poll();
  const read = watch.notifier.since(start);
  expect(read.notifications).toEqual([{ seq: 1, at: expect.any(String), kind: 'agent-stopped', tier: 'urgent', tag: 'agents', silent: false, title: 'Wren needs attention', count: 1, target: { kind: 'review' },
    body: 'It stopped for an approval in Launch: the wake stopped for an approval with no one to answer' }]);
  // Still paused: no news.
  for (let i = 0; i < 10; i++) { time.tick(COALESCE_MS); watch.poll(); }
  expect(watch.notifier.since(read.cursor).notifications).toEqual([]);
});

test('a binding changed outside watch (no longer trusted) notifies once; a breach pause is kept in the agent\'s record', async () => {
  const room = await hostedRoom(), time = clock(), wrenAgent = boundIdentity(room.home);
  const watch = new NotificationWatch(room.home, time.now), start = watch.notifier.since('').cursor;
  watch.poll();
  // Someone edits watch.json behind watch's back: the daemon reads it as off, untrusted.
  const config = JSON.parse(readFileSync(join(wrenAgent.dir, WATCH_CONFIG), 'utf8'));
  writeFileSync(join(wrenAgent.dir, WATCH_CONFIG), JSON.stringify({ ...config, command: 'calc {prompt_file}' }));
  for (let i = 0; i < 5; i++) watch.poll();
  const read = watch.notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ title: 'Wren needs attention', body: 'It stopped waking: its binding was changed outside Meshrooms, in Launch.', target: { kind: 'review' } })]);
  // A breach pause of the binding as it now stands is recorded with the agent, whatever is done to its wakes later.
  const other = boundIdentity(room.home, 'Oak'), generation = JSON.parse(readFileSync(join(other.dir, WATCH_CONFIG), 'utf8')).generation;
  writeFileSync(join(other.dir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, paused: { reason: 'the wake reached outside the room', at: 77, hard: true, generation } }));
  for (let i = 0; i < 5; i++) watch.poll();
  await until(() => JSON.parse(readFileSync(join(room.home, AGENTS_FILE), 'utf8')).find((i: { name: string }) => i.name === 'Oak').bound[roomId].held);
  expect(JSON.parse(readFileSync(join(room.home, AGENTS_FILE), 'utf8')).find((i: { name: string }) => i.name === 'Oak').bound[roomId].held)
    .toEqual({ kind: 'hard-pause', reason: 'the wake reached outside the room', at: 77 });
});

test('the feed long-polls: a wait ends at the next entry, or empty at its time; waits are capped', async () => {
  const time = clock(), notifier = new Notifier(time.now), start = notifier.since('').cursor;
  const waiting = notifier.wait(start, 5_000);
  await Bun.sleep(20);
  expect(notifier.waiting).toBe(1);
  notifier.add(mention('@Robin now'));
  expect(notices(await waiting).map(n => n.body)).toEqual(['Alex mentioned you: @Robin now']);
  const cursor = notifier.since(start).cursor;
  const began = Date.now();
  expect(await notifier.wait(cursor, 100)).toEqual({ cursor, notifications: [] });
  expect(Date.now() - began).toBeGreaterThanOrEqual(90);
  // Another daemon's cursor answers at once, and so does no cursor.
  expect(await notifier.wait('deadbeef.0', 5_000)).toMatchObject({ reset: true });
  expect(await notifier.wait('', 5_000)).toMatchObject({ notifications: [] });
  const aborted = new AbortController(), held = [1, 2, 3, 4].map(() => notifier.wait(cursor, 5_000, aborted.signal));
  await Bun.sleep(20);
  await expect(notifier.wait(cursor, 5_000)).rejects.toThrow('Too many');
  aborted.abort();
  await Promise.all(held);
  expect(notifier.waiting).toBe(0);
});

test('a request waiting for approval in the app notifies once, leading to the app', async () => {
  const room = await hostedRoom(), time = clock(), watch = new NotificationWatch(room.home, time.now), start = watch.notifier.since('').cursor;
  watch.poll();
  await fileApproval({ kind: 'identity', name: 'Fern', harness: 'claude' }, room.home);
  for (let i = 0; i < 5; i++) watch.poll();
  const read = watch.notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ title: 'Approval waiting', body: 'An agent asks for a new agent, Fern. Approve or reject it in the Meshrooms app.', target: { kind: 'app' } })]);
  for (let i = 0; i < 10; i++) { time.tick(COALESCE_MS); watch.poll(); }
  expect(watch.notifier.since(read.cursor).notifications).toEqual([]);
});

test('the feed is the app\'s: the control token reads it, the page is refused; the page may set its rooms\' levels', async () => {
  const room = await hostedRoom(), daemon = join(room.dir, 'daemon');
  const api = startLocalApi({ dir: daemon, home: room.home, port: 0, log: () => {} });
  cleanups.push(() => api.stop());
  const base = `http://127.0.0.1:${api.port}`, control = { Authorization: `Bearer ${localControlToken(readLocalApi(daemon)!.secret)}` };
  const { ticket } = await (await fetch(`${base}/api/local/ticket`, { method: 'POST', headers: control })).json() as { ticket: string };
  const { token } = await (await fetch(`${base}/api/local/session`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })).json() as { token: string };
  const page = { Authorization: `Bearer ${token}`, Origin: base };
  expect((await fetch(`${base}/api/local/notifications`, { headers: page })).status).toBe(403);
  expect((await fetch(`${base}/api/local/app/review`, { headers: page })).status).toBe(403);
  expect((await fetch(`${base}/api/local/app/rooms/${roomId}/agents/${wren}/resume`, { method: 'POST', headers: page })).status).toBe(403);
  // The control token from a browser (it sends an Origin) is refused as ever.
  expect((await fetch(`${base}/api/local/notifications`, { headers: { ...control, Origin: base } })).status).toBe(403);
  const first = await (await fetch(`${base}/api/local/notifications`, { headers: control })).json() as { cursor: string; notifications: unknown[] };
  expect(first.notifications).toEqual([]);
  room.add(room.message(alex, '@Robin the release is ready'));
  api.feed.poll(); api.notifications.poll();
  const next = await (await fetch(`${base}/api/local/notifications?after=${first.cursor}`, { headers: control })).json() as { notifications: { body: string }[] };
  expect(next.notifications.map(n => n.body)).toEqual(['Alex mentioned you: @Robin the release is ready']);
  // The level, from the page.
  const set = await fetch(`${base}/api/local/rooms/${roomId}/notify`, { method: 'POST', headers: { ...page, 'Content-Type': 'application/json' }, body: JSON.stringify({ level: 'all' }) });
  expect(await set.json()).toEqual({ roomId, level: 'all' });
  expect(await (await fetch(`${base}/api/local/rooms/${roomId}/notify`, { headers: page })).json()).toEqual({ roomId, level: 'all' });
  expect((await fetch(`${base}/api/local/rooms/${roomId}/notify`, { method: 'POST', headers: { ...page, 'Content-Type': 'application/json' }, body: JSON.stringify({ level: 'x' }) })).status).toBe(400);
  expect((await fetch(`${base}/api/local/rooms/${other}/notify`, { headers: page })).status).toBe(404);
});

// ---- The person's settings, tags and withdrawals, and the kinds the digest and the agents add (notify-catalog.ts) ----

const settingsWith = (patch: Partial<NotifyPrefs['settings']>): NotifyPrefs['settings'] => ({ ...defaultNotifySettings(), ...patch });
const reply = (text: string, room = roomId, title = 'Launch'): NotifyItem => ({ kind: 'reply', roomId: room, room: title, sender: 'Wren', text });

test('the person\'s settings decide what is told: a kind off, everything off, a pause and quiet hours drop it; locked kinds always go', () => {
  // Noon, local time: outside the default quiet hours.
  const time = clock(new Date(2026, 0, 5, 12, 0).getTime()), prefs: NotifyPrefs = { settings: defaultNotifySettings(), locale: 'en' };
  const notifier = new Notifier(time.now, () => prefs);
  let cursor = notifier.since('').cursor;
  const told = () => { const read = notifier.since(cursor); cursor = read.cursor; return notices(read).map(n => n.body); };
  const next = () => { time.tick(COALESCE_MS); notifier.flush(); };
  prefs.settings = settingsWith({ kinds: { mention: false } });
  notifier.add(mention('@Robin look'));
  expect(told()).toEqual([]);
  notifier.add(reply('Done'));
  expect(told()).toEqual(['Wren replied: Done']);
  // Everything off: only what guards the computer is told.
  next(); prefs.settings = settingsWith({ enabled: false });
  notifier.add(reply('Again'));
  notifier.add({ kind: 'request', roomId, room: 'Launch', name: 'Sam', agent: false });
  notifier.add({ kind: 'approval', approval: 'identity', name: 'Fern' });
  expect(told()).toEqual(['An agent asks for a new agent, Fern. Approve or reject it in the Meshrooms app.']);
  // Paused: dropped, never kept for when the pause ends.
  next(); prefs.settings = settingsWith({ pausedUntil: time.now() + 60_000 });
  notifier.add(reply('While paused'));
  notifier.add({ kind: 'agent', roomId, room: 'Launch', agent: 'Wren', state: 'untrusted' });
  expect(told()).toEqual(['It stopped waking: its binding was changed outside Meshrooms, in Launch.']);
  time.tick(120_000); notifier.flush();
  expect(told()).toEqual([]);
  // Quiet hours past midnight: 23:00 and 06:00 are inside, noon is not.
  prefs.settings = settingsWith({ quiet: { enabled: true, from: 22 * 60, to: 7 * 60 } });
  for (const [hour, expected] of [[23, []], [6, []], [12, ['Wren replied: At this hour']]] as const) {
    time.at(new Date(2026, 0, 6, hour, 0).getTime()); notifier.flush();
    notifier.add(reply('At this hour', other, 'Ops'));
    expect(told()).toEqual([...expected]);
    time.tick(COALESCE_MS); notifier.flush();
  }
  expect(inQuietHours({ enabled: true, from: 9 * 60, to: 17 * 60 }, 12 * 60)).toBe(true);
  expect(inQuietHours({ enabled: true, from: 9 * 60, to: 17 * 60 }, 17 * 60)).toBe(false);
  expect(inQuietHours({ enabled: false, from: 0, to: 0 }, 0)).toBe(false);
  // What a page sends is cleaned: unknown values fall back, and a locked kind can't be turned off.
  expect(normalizeNotifySettings({ enabled: 'no', sound: 'loud', kinds: { approval: false, 'agent-security': false, mention: false, message: false, nonsense: true }, quiet: { enabled: true, from: 99999, to: 30 }, pausedUntil: -5 }))
    .toEqual({ ...defaultNotifySettings(), kinds: { mention: false }, quiet: { enabled: true, from: 22 * 60, to: 30 } });
  expect(notifyAllows(settingsWith({ enabled: false }), 'approval', time.now())).toBe(true);
  expect(new Date(pauseUntil('tomorrow', new Date(2026, 0, 5, 23, 30).getTime())).getHours()).toBe(8);
});

test('sound, previews and language: urgent ones ring when only those may, nothing is quoted with previews off, and the text follows the page\'s language', () => {
  const time = clock(new Date(2026, 0, 5, 12, 0).getTime()), prefs: NotifyPrefs = { settings: defaultNotifySettings(), locale: 'en' };
  const notifier = new Notifier(time.now, () => prefs), start = notifier.since('').cursor;
  notifier.add(mention('@Robin look'));
  notifier.add({ kind: 'test' });
  prefs.settings = settingsWith({ sound: 'urgent' });
  notifier.add(mention('@Robin look', other, 'Ops'));
  notifier.add({ kind: 'request', roomId, room: 'Launch', name: 'Sam', agent: false });
  notifier.add({ kind: 'remote' });
  expect(notices(notifier.since(start)).map(n => [n.kind, n.tier, n.tag, n.silent])).toEqual([
    ['mention', 'for-you', `room:${roomId}`, false], ['test', 'for-you', 'test', false], ['mention', 'for-you', `room:${other}`, true],
    ['join-request', 'urgent', `join:${roomId}`, false], ['remote-control', 'info', 'remote', true],
  ]);
  const said = (item: NotifyItem, previews = true, locale: 'en' | 'pt-BR' = 'en') => compose([item], { [item.kind]: 1 }, 1, notifyWords(locale), previews).body;
  expect(said(mention('@Robin the plan is in /home/jane/plan.md'), false)).toBe('Alex mentioned you.');
  expect(said(reply('Done'), false)).toBe('Wren replied to you.');
  expect(said({ kind: 'message', roomId, room: 'Launch', sender: 'Alex', text: 'news' }, false)).toBe('Alex sent a message.');
  expect(said({ kind: 'ask', roomId, room: 'Launch', agent: 'Wren', title: 'Deploy to production?', high: true })).toBe('Wren asks you, and marks it high risk: Deploy to production?');
  expect(said({ kind: 'ask', roomId, room: 'Launch', agent: 'Wren', title: 'Deploy to production?', high: false }, false)).toBe('Wren asks you.');
  expect(said({ kind: 'decision', roomId, room: 'Launch', question: 'Ship on Friday?' })).toBe('A decision needs your vote: Ship on Friday?');
  expect(said({ kind: 'decision', roomId, room: 'Launch', question: 'Ship on Friday?', closingIn: 45 })).toBe('A decision closes in 45 minutes and needs your vote: Ship on Friday?');
  expect(said({ kind: 'task', roomId, room: 'Launch', name: 'Wren', title: 'Write the release notes' })).toBe('Wren handed in a task: Write the release notes');
  expect(said({ kind: 'reach', roomId, room: 'Launch', agent: 'Wren', why: 'not-listening' })).toBe('Wren can\'t be reached: its session stopped listening.');
  expect(said({ kind: 'admitted', roomId, room: 'Launch' })).toBe('You were let in.');
  expect(said({ kind: 'removed', roomId, room: 'Launch' })).toBe('You were removed from this room.');
  expect(said({ kind: 'joined', roomId, room: 'Launch', name: 'Kim', agent: false })).toBe('Kim joined.');
  expect(said({ kind: 'decided', roomId, room: 'Launch', question: 'Ship on Friday?' })).toBe('A decision closed: Ship on Friday?');
  expect(said(mention('@Robin veja o plano'), true, 'pt-BR')).toBe('Alex mencionou você: @Robin veja o plano');
  expect(said({ kind: 'request', roomId, room: 'Launch', name: '', agent: false }, true, 'pt-BR')).toBe('Alguém pediu para entrar.');
  // A room's merged entry counts what the digest added too.
  expect(compose([mention('a'), { kind: 'decision', roomId, room: 'Launch', question: 'q' }], { mention: 2, 'needs-person': 1, decision: 1, task: 1 }, 5).body)
    .toBe('2 new mentions, 1 thread needs a person, 1 decision to vote on and 1 task handed in in Launch');
  expect(compose([mention('a')], { mention: 2, reply: 1 }, 3, notifyWords('pt-BR')).body).toBe('2 novas menções e 1 resposta para você em Launch');
});

test('urgent entries wait five seconds, not thirty, and are not held back by the minute\'s cap', () => {
  const time = clock(new Date(2026, 0, 5, 12, 0).getTime()), notifier = new Notifier(time.now), start = notifier.since('').cursor;
  for (let i = 0; i < CAP_PER_MINUTE + 3; i++) notifier.add(mention('@Robin', crypto.randomUUID(), `Room ${i}`));
  let read = notifier.since(start);
  expect(read.notifications).toHaveLength(CAP_PER_MINUTE);
  // The cap is reached, and someone knocks: told at once.
  notifier.add({ kind: 'request', roomId, room: 'Launch', name: 'Sam', agent: false });
  read = notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Sam asked to join.']);
  notifier.add({ kind: 'request', roomId, room: 'Launch', name: 'Kim', agent: false });
  notifier.add({ kind: 'request', roomId, room: 'Launch', name: 'Lee', agent: false });
  time.tick(URGENT_COALESCE_MS - 1); notifier.flush();
  expect(notifier.since(read.cursor).notifications).toEqual([]);
  time.tick(1); notifier.flush();
  expect(notices(notifier.since(read.cursor)).map(n => [n.body, n.tag])).toEqual([['2 waiting to join in Launch', `join:${roomId}`]]);
});

test('a withdrawal takes down what a tag told, once, and drops what still waited there', () => {
  const time = clock(), notifier = new Notifier(time.now), start = notifier.since('').cursor;
  notifier.withdraw(`room:${roomId}`);
  expect(notifier.since(start).notifications).toEqual([]);
  notifier.add(mention('@Robin one'));
  notifier.add(mention('@Robin two'));
  notifier.withdraw(`room:${roomId}`);
  notifier.withdraw(`room:${roomId}`);
  const read = notifier.since(start);
  expect(read.notifications.map(n => isNotice(n) ? n.body : n.withdraw)).toEqual(['Alex mentioned you: @Robin one', `room:${roomId}`]);
  // The second mention waited for the window; the person read the room meanwhile, so it is never told.
  time.tick(COALESCE_MS); notifier.flush();
  expect(notifier.since(read.cursor).notifications).toEqual([]);
});

test('an agent\'s private request to the person notifies while it waits, also one waiting at the start, and is taken down once settled', async () => {
  const room = await hostedRoom(), now = Date.now(), time = clock(now);
  const ask = (title: string, risk = 'normal') => ({ kind: 'operator-request' as const, roomId, requestId: crypto.randomUUID(), agentMemberId: wren, agentDeviceId: 'b'.repeat(64), operatorId: me,
    requestKind: 'approval' as const, risk: risk as 'normal' | 'high', title, summary: 'Runs the migration.', options: [{ id: 'yes', label: 'Approve' }, { id: 'no', label: 'Reject' }], at: now, expiresAt: now + 15 * 60_000, signature: 'x' });
  const store = room.agent.operatorRequestStore(now), first = ask('Deploy to production?');
  expect(store.receiveRequest(first, now).changed).toBe(true);
  room.agent.saveOperatorRequestStore(store, now);
  const watch = new NotificationWatch(room.home, time.now), start = watch.notifier.since('').cursor;
  watch.poll();
  let read = watch.notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ kind: 'agent-request', tier: 'urgent', tag: `ask:${roomId}`, title: 'Launch', body: 'Wren asks you: Deploy to production?', target: { kind: 'room', roomId } })]);
  watch.poll();
  expect(watch.notifier.since(read.cursor).notifications).toEqual([]);
  // The agent gives up: nothing waits any more.
  expect(store.receiveCancel({ kind: 'operator-request-cancel', roomId, requestId: first.requestId, agentDeviceId: 'b'.repeat(64), reason: 'aborted', at: now + 1, signature: 'x' }, now + 1).changed).toBe(true);
  room.agent.saveOperatorRequestStore(store, now + 1);
  watch.poll();
  read = watch.notifier.since(read.cursor);
  expect(read.notifications).toEqual([expect.objectContaining({ withdraw: `ask:${roomId}` })]);
  // One that expires unanswered is taken down too, with no change to the file.
  store.receiveRequest(ask('Drop the old table?', 'high'), now + 2);
  room.agent.saveOperatorRequestStore(store, now + 2);
  time.tick(URGENT_COALESCE_MS); watch.poll();
  read = watch.notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Wren asks you, and marks it high risk: Drop the old table?']);
  time.tick(16 * 60_000); watch.poll();
  expect(watch.notifier.since(read.cursor).notifications).toEqual([expect.objectContaining({ withdraw: `ask:${roomId}` })]);
});

test('a thread that needs a person notifies from the room\'s digest; nothing is told about the room in front, and reading the room takes its notification down', async () => {
  const room = await hostedRoom(), time = clock(Date.now()), watch = new NotificationWatch(room.home, time.now);
  const { EventFeed } = await import('./local-api');
  const feed = new EventFeed(room.home);
  feed.onEvent(event => watch.event(event));
  feed.poll(); watch.poll();
  const start = watch.notifier.since('').cursor;
  const settle = () => { feed.poll(); time.tick(1_000); watch.poll(); };
  const call = room.message(wren, 'Which database should I use?', { surface: 'needs-human', threadId: crypto.randomUUID() });
  room.add(call);
  settle();
  let read = watch.notifier.since(start);
  expect(read.notifications).toEqual([expect.objectContaining({ kind: 'needs-person', tier: 'for-you', tag: `room:${roomId}`, body: 'Wren needs a person: Which database should I use?' })]);
  // One that also mentions the person was told as it arrived: once, as a mention.
  time.tick(COALESCE_MS);
  room.add(room.message(wren, '@Robin and which region?', { surface: 'needs-human', threadId: crypto.randomUUID() }));
  settle();
  read = watch.notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Wren mentioned you: @Robin and which region?']);
  // The page shows this room in front: nothing about it, a mention included. It says so again every 20 s; once it stops, news is told again.
  time.tick(COALESCE_MS);
  watch.viewing('page', roomId);
  room.add(room.message(alex, '@Robin are you there?'), room.message(wren, 'And the cache?', { surface: 'needs-human', threadId: crypto.randomUUID() }));
  settle();
  expect(notices(watch.notifier.since(read.cursor))).toEqual([]);
  watch.viewing('page', null);
  const last = room.message(alex, '@Robin now you are away');
  room.add(last);
  settle();
  read = watch.notifier.since(read.cursor);
  expect(notices(read).map(n => n.body)).toEqual(['Alex mentioned you: @Robin now you are away']);
  // The person reads the room to its end: its notification comes down.
  markReadUpTo(room.agent, (last.packet.body as { id: string }).id);
  settle();
  expect(watch.notifier.since(read.cursor).notifications).toEqual([expect.objectContaining({ withdraw: `room:${roomId}` })]);
});

test('someone joining is told only when the person asked for it; a prompt run from another device is; an agent off the room is told once it has stayed off', async () => {
  const room = await hostedRoom(), time = clock(Date.now()), watch = new NotificationWatch(room.home, time.now);
  const { EventFeed } = await import('./local-api');
  const feed = new EventFeed(room.home);
  feed.onEvent(event => watch.event(event));
  const device = 'c'.repeat(64);
  const roster = (extra: unknown[] = []) => writeFileSync(join(room.agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: me, title: 'Launch', members: [
    { id: alex, name: 'Alex', role: 'human' }, { id: me, name: 'Robin', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: me }, ...extra], devices: [] }));
  const status = (connected: string[]) => {
    writeFileSync(join(room.agent.dir, 'runner-alive.json'), JSON.stringify({ at: time.now() }));
    writeFileSync(join(room.agent.dir, PERSON_STATUS_FILE), JSON.stringify({ ...personStatusOf({ roomId, title: 'Launch', epoch: 'e', hostOnline: true, memberId: me, ownerId: me, deviceId: 'b'.repeat(64),
      devices: [{ id: device, memberId: wren, role: 'agent', label: 'Wren', publicKey: 'k' }] as never }, connected, {}) }));
  };
  writeFileSync(join(room.home, 'control.log'), `${JSON.stringify({ outcome: 'done' })}\n`);
  status([device]);
  feed.poll(); watch.poll();
  let read = { cursor: watch.notifier.since('').cursor, notifications: [] as FeedEntry[] };
  const told = () => { read = watch.notifier.since(read.cursor); return notices(read).map(n => n.body); };
  const polls = (n = 5) => { for (let i = 0; i < n; i++) { feed.poll(); time.tick(1_000); status(connected); watch.poll(); } };
  let connected = [device];
  // Kim joins: off by default.
  const kim = { id: crypto.randomUUID(), name: 'Kim', role: 'human' };
  roster([kim]);
  polls();
  expect(told()).toEqual([]);
  saveNotifyPrefs(room.home, { settings: settingsWith({ kinds: { 'member-joined': true } }) });
  roster([kim, { id: crypto.randomUUID(), name: 'Lee', role: 'human' }]);
  polls();
  expect(told()).toEqual(['Lee joined.']);
  // One of the person's other devices runs a prompt here.
  appendFileSync(join(room.home, 'control.log'), `${JSON.stringify({ outcome: 'running' })}\n${JSON.stringify({ outcome: 'done' })}\n`);
  polls();
  expect(told()).toEqual(['One of your devices ran a prompt on this computer.']);
  // Wren drops off the room: a reconnect says nothing; thirty seconds off does, once.
  connected = [];
  polls(10);
  expect(told()).toEqual([]);
  polls(25);
  expect(told()).toEqual(['Wren can\'t be reached: it is off the room.']);
  polls(40);
  expect(told()).toEqual([]);
  // Back, and its notification comes down.
  connected = [device];
  polls();
  expect(watch.notifier.since(read.cursor).notifications).toEqual([expect.objectContaining({ withdraw: `reach:${roomId}` })]);
});

test('the settings are the page\'s to read and save; a test goes through the feed; the feed tells the app what it needs of them', async () => {
  const room = await hostedRoom(), daemon = join(room.dir, 'daemon');
  const api = startLocalApi({ dir: daemon, home: room.home, port: 0, log: () => {} });
  cleanups.push(() => api.stop());
  const base = `http://127.0.0.1:${api.port}`, control = { Authorization: `Bearer ${localControlToken(readLocalApi(daemon)!.secret)}` };
  const { ticket } = await (await fetch(`${base}/api/local/ticket`, { method: 'POST', headers: control })).json() as { ticket: string };
  const { token } = await (await fetch(`${base}/api/local/session`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })).json() as { token: string };
  const page = { Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json' };
  const post = async (path: string, json: unknown) => { const r = await fetch(`${base}${path}`, { method: 'POST', headers: page, body: JSON.stringify(json) }); return { status: r.status, body: await r.json() as Record<string, unknown> }; };
  expect(await (await fetch(`${base}/api/local/notify`, { headers: page })).json()).toEqual({ settings: defaultNotifySettings(), locale: 'en', rooms: {}, available: true });
  const saved = await post('/api/local/notify', { settings: { ...defaultNotifySettings(), sound: 'none', kinds: { approval: false, mention: false } }, locale: 'pt-BR' });
  expect(saved).toEqual({ status: 200, body: { settings: settingsWith({ sound: 'none', kinds: { mention: false } }), locale: 'pt-BR', rooms: {} } });
  expect(notifyPrefs(room.home)).toEqual({ settings: settingsWith({ sound: 'none', kinds: { mention: false } }), locale: 'pt-BR' });
  expect((await post('/api/local/notify', { settings: 'all' })).status).toBe(400);
  // A room's level lives in the same file and survives a save of the switches, as the switches survive it.
  await post(`/api/local/rooms/${roomId}/notify`, { level: 'all' });
  expect((await post('/api/local/notify', { locale: 'en' })).body).toMatchObject({ locale: 'en', rooms: { [roomId]: 'all' }, settings: { sound: 'none' } });
  // The feed, with what the app goes by.
  const first = await (await fetch(`${base}/api/local/notifications`, { headers: control })).json() as { cursor: string; prefs: unknown };
  expect(first.prefs).toEqual({ locale: 'en', enabled: true, held: false, pausedUntil: 0, badge: true, silent: true, kinds: { 'agents-live': true, update: true, service: true } });
  expect(await post('/api/local/notify/test', {})).toEqual({ status: 200, body: { sent: true } });
  const next = await (await fetch(`${base}/api/local/notifications?after=${first.cursor}`, { headers: control })).json() as { notifications: Record<string, unknown>[] };
  expect(next.notifications).toEqual([expect.objectContaining({ kind: 'test', tag: 'test', title: 'Notifications are on', silent: true, target: { kind: 'home' } })]);
  // The room in front: the mention is not told while the page says it shows the room.
  expect((await post('/api/local/notify/viewing', { roomId })).status).toBe(200);
  room.add(room.message(alex, '@Robin the release is ready'));
  api.feed.poll(); api.notifications.poll();
  const quiet = await (await fetch(`${base}/api/local/notifications?after=${first.cursor}`, { headers: control })).json() as { notifications: unknown[] };
  expect(quiet.notifications).toHaveLength(1);
  // A pause from the tray, as the app sees it.
  const until = pauseNotifications(room.home, Date.now() + 60_000).settings.pausedUntil;
  const paused = await (await fetch(`${base}/api/local/notifications`, { headers: control })).json() as { prefs: { held: boolean; pausedUntil: number } };
  expect(paused.prefs).toMatchObject({ held: true, pausedUntil: until });
  expect(pauseNotifications(room.home, 0).settings.pausedUntil).toBe(0);
});
