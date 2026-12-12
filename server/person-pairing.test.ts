/** The person runner under the real daemon, and pairing the app: pair, add, cancel and unpair. */
import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentCli, appOnly, withLinkFragment } from './agent-cli';
import { daemonDir, runningDaemon } from './agent-daemon';
import { client } from './browser/test-client';
import { processRuns } from './browser/fake-runner';
import { localControlToken, readLocalApi, requestBrowserLink } from './local-api';
import { addRoom, cancelPairing, createRoom, defaultRoomService, initPerson, joinRoom, pairRooms, personAgent, personHome, personIdentity, personRooms, personStatus, recordPersonRoom, roomState, roomTitles, unpairCheck, unpairPerson } from './person';
import { deviceId } from '../src/browser/protocol';
import { addMac, decodeSecret, encodeSecret, pairBindKey, roomSecret } from '../src/browser/pairing';
import { SYNC_KEY, desktopSync, saveDesktopSync } from '../src/browser/desktop-join';
import { verifiedPhoneLink } from '../src/browser/phone-pairing';
import { verifyJoinProof } from '../src/browser/join-proof';
import { cleanups, coordinator, hostedRoom, folders, until, noRunner, deviceIdOf, usePersonSandbox } from './person-test-kit';

usePersonSandbox();

test('the real daemon runs the person\'s runner like an agent\'s, serves the local API, and lets a closed room go', async () => {
  const { dir } = folders(), room = await hostedRoom();
  const registry = join(dir, 'agent-homes.json'), home = join(dir, 'person'), daemon = join(dir, 'daemon');
  await Bun.write(registry, '[]');
  await initPerson(home);
  await joinRoom({ url: room.url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, home);
  const env: Record<string, string | undefined> = { ...process.env, MESHROOMS_AGENT_REGISTRY: registry, MESHROOMS_AGENT_HOME: join(dir, 'agents'), MESHROOMS_LOCAL_PORT: '0' };
  for (const key of ['MESHROOMS_DAEMON_DIR', 'MESHROOMS_PERSON_HOME']) delete env[key];
  expect(personHome(env as Record<string, string>)).toBe(home);
  expect(daemonDir(env as Record<string, string>)).toBe(daemon);
  const cli = join(import.meta.dir, 'agent-cli.ts');
  const child = spawn(process.execPath, [cli, 'daemon', 'run'], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const agent = personAgent(room.roomId, home);
  cleanups.push(() => {
    try { process.kill(child.pid!, 'SIGKILL'); } catch { /* Gone. */ }
    if (!existsSync(join(agent.dir, 'runner.pid'))) return;
    const runner = Number(readFileSync(join(agent.dir, 'runner.pid'), 'utf8'));
    if (runner) try { process.kill(runner, 'SIGKILL'); } catch { /* Gone. */ }
  });
  await until(() => runningDaemon(processRuns, daemon)?.pid === child.pid, 30_000);
  // The daemon starts the room's runner (person-run), which polls while the request waits.
  // The admission request can already be waiting before the child has booted.
  await until(() => roomState(agent).state === 'waiting' && existsSync(join(agent.dir, 'runner.pid'))
    && existsSync(join(agent.dir, 'runner.log')) && readFileSync(join(agent.dir, 'runner.log'), 'utf8').includes('waiting for admission'), 60_000);
  const runnerPid = Number(readFileSync(join(agent.dir, 'runner.pid'), 'utf8'));
  expect(processRuns(runnerPid)).toBe(true);
  expect(readFileSync(join(agent.dir, 'runner.log'), 'utf8')).toContain('waiting for admission');
  await room.host.send('decide', room.roomId, { requestId: (await room.host.status(room.roomId)).requests![0].id, admit: true });
  await until(() => roomState(agent).state === 'joined', 30_000);
  const record = runningDaemon(processRuns, daemon)!;
  expect(record.homes).toContain(home);

  // The local API, served by the daemon: a browser link, and the room as the API shows it.
  const api = await until(() => readLocalApi(daemon), 30_000);
  expect(api.pid).toBe(child.pid!);
  const link = await requestBrowserLink(daemon, processRuns);
  expect(link.url).toStartWith(`http://127.0.0.1:${api.port}/#access=`);
  const rooms = await (await fetch(`http://127.0.0.1:${api.port}/api/local/rooms`, { headers: { Authorization: `Bearer ${localControlToken(api.secret)}` } })).json() as { rooms: { roomId: string; state: string; title: string; connected: boolean }[] };
  expect(rooms.rooms).toEqual([expect.objectContaining({ roomId: room.roomId, state: 'joined', title: 'Design review', connected: true })]);
  // The commands the app runs, against this daemon: the daemon's identity, then the challenge, then a link.
  process.env.MESHROOMS_DAEMON_DIR = daemon; process.env.MESHROOMS_PERSON_HOME = home;
  try {
    expect(await agentCli(['person', 'status'])).toMatchObject({ initialized: true, joined: 1, daemon: { pid: child.pid }, localApi: `http://127.0.0.1:${api.port}` });
    expect((await agentCli(['person', 'open']) as { url: string }).url).toStartWith(`http://127.0.0.1:${api.port}/#access=`);
    expect(await agentCli(['person', 'rooms'])).toEqual([expect.objectContaining({ roomId: room.roomId, state: 'joined', runner: runnerPid })]);
    // A join link's room, once admitted, opens at that room; a room not on the person's list doesn't open.
    expect((await agentCli(['person', 'open', '--room', room.roomId]) as { url: string }).url).toStartWith(`http://127.0.0.1:${api.port}/r/${room.roomId}#access=`);
    await expect(agentCli(['person', 'open', '--room', crypto.randomUUID()])).rejects.toThrow('not in that room');
    await expect(agentCli(['person', 'open', '--room', '../x'])).rejects.toThrow('not in that room');
  } finally { delete process.env.MESHROOMS_DAEMON_DIR; delete process.env.MESHROOMS_PERSON_HOME; }
  // person join is the app's, like pair: refused without the running daemon's control token on stdin; with it, a room
  // already joined asks nothing again.
  const joinCli = (input: string) => spawnSync(process.execPath, [cli, 'person', 'join', room.url, '--name', 'Robin'],
    { env: { ...env, MESHROOMS_DAEMON_DIR: daemon, MESHROOMS_PERSON_HOME: home }, input, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  for (const proof of ['', 'not the token', localControlToken('y'.repeat(43))]) {
    const refused = joinCli(`${proof}\n`);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr + refused.stdout).toContain('Join rooms from the Meshrooms app');
  }
  const joinedAgain = joinCli(`${localControlToken(api.secret)}\n`);
  expect(joinedAgain.status).toBe(0);
  expect(JSON.parse(joinedAgain.stdout.trim().split('\n').at(-1)!)).toMatchObject({ roomId: room.roomId, state: 'joined' });

  // Closed by its host: the runner stops by itself and the daemon lets the room go rather than restarting it.
  await room.host.send('close', room.roomId);
  await until(() => !processRuns(runnerPid), 30_000);
  await until(() => runningDaemon(processRuns, daemon)?.rooms.find(r => r.roomId === room.roomId)?.state === 'closed', 30_000);
  expect(readdirSync(agent.dir)).toContain('retired.json');
}, 180_000);

test('pair asks in every room with a proof of the browser\'s secret, and that secret links each one, host or not', async () => {
  const { home } = folders(), service = coordinator();
  const alex = await client(service.lobby, Date.now, service.origin), robin = await client(service.lobby, Date.now, service.origin);
  const [hosted, own, elsewhere] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  // Robin is a guest in Alex's room and hosts a room of their own.
  await alex.send('create', hosted, { title: 'Hosted by Alex', name: 'Alex', label: 'Desktop' });
  await robin.send('request', hosted, { name: 'Robin', label: 'Laptop', kind: 'person' });
  await alex.send('decide', hosted, { requestId: (await alex.status(hosted)).requests![0].id, admit: true });
  await robin.send('create', own, { title: 'Robin\'s room', name: 'Robin', label: 'Laptop' });
  const secret = crypto.getRandomValues(new Uint8Array(32)), n = Buffer.from(secret).toString('base64url');
  const robinId = (await robin.status(own)).deviceId, alexId = (await alex.status(hosted)).deviceId;
  const pair = (extra: Record<string, unknown> = {}) => pairRooms({ origin: service.origin, rooms: `${hosted},${own},${elsewhere},${hosted}`, name: 'Robin', device: robinId, secret: n, ...extra }, noRunner, home);
  for (const bad of [{ origin: 'http://rooms.example' }, { origin: `${service.origin}/r` }, { rooms: 'nope' }, { rooms: '' }, { secret: n.slice(1) }, { secret: undefined }, { name: '\u0007' },
    { device: undefined }, { device: robinId.toUpperCase() }])
    await expect(pair(bad)).rejects.toThrow('Give');
  expect(existsSync(home)).toBe(false);
  // The person is made when needed; a room that doesn't exist fails alone, and stays off the list.
  const paired = await pair();
  expect(paired.created).toBe(true);
  expect(paired.rooms.map(r => [r.roomId, r.state])).toEqual([[hosted, 'waiting'], [own, 'waiting'], [elsewhere, 'failed']]);
  expect(personRooms(home).map(r => r.roomId)).toEqual([hosted, own]);
  expect(readdirSync(join(home, 'browser-agents')).sort()).toEqual([hosted, own].sort());
  // Asking again changes nothing: the requests already wait under this proof (which the room service shows nobody).
  const first = (await personAgent(hosted, home).command('status', { session: crypto.randomUUID() })).request;
  expect(first.pairing).toBeUndefined();
  expect(first.code).toBeUndefined();
  await pair();
  expect((await personAgent(hosted, home).command('status', { session: crypto.randomUUID() })).request.id).toBe(first.id);
  // Robin's browser links both with the secret: admitted in both, as Robin, without Alex.
  for (const room of [hosted, own]) expect(await robin.send('link', room, { pairing: n })).toEqual({ roomId: room, admitted: true, linked: { id: expect.any(String), publicKey: expect.any(String), requestId: expect.any(String) } });
  for (const room of [hosted, own]) {
    const status = await personAgent(room, home).command('status', { session: crypto.randomUUID() });
    expect(status.memberId).toBe((await robin.status(room)).memberId);
    // What the room's runner writes once it hears it was admitted (no runner runs in this test).
    writeFileSync(join(personAgent(room, home).dir, 'members.json'), JSON.stringify({ memberId: status.memberId, ownerId: status.ownerId, title: status.title, members: [], devices: [] }));
  }
  // Pairing again later from the same browser: rooms already joined are only listed.
  expect((await pair({ rooms: own })).rooms).toEqual([{ roomId: own, state: 'joined', title: 'Robin\'s room' }]);
  // One person per app: another browser device, or another room service, is refused before anything is asked.
  await expect(pair({ device: alexId, name: 'Alex' })).rejects.toThrow('This app is paired with Robin at');
  await expect(pair({ origin: 'https://rooms.example' })).rejects.toThrow('Unpair it first in the app.');
  expect(personStatus(home).pairedWith).toEqual({ name: 'Robin', origin: service.origin });
  // Paired rooms never choose where the person's next room is made.
  expect(defaultRoomService(home, {})).toBe('https://meshrooms.ai');
  // The rooms' public titles, for the app's window.
  expect(await roomTitles({ origin: service.origin, rooms: `${own},${elsewhere}` })).toEqual({ origin: service.origin, rooms: [{ roomId: own, title: 'Robin\'s room' }, { roomId: elsewhere, title: null }] });

  // Unpair: this device leaves both rooms, and the whole person folder goes; then another browser may pair.
  const stopped: string[] = [];
  const result = await unpairPerson(async agent => { stopped.push(agent.roomId); return 'stopped'; }, home);
  expect(result.unpaired).toBe(true);
  expect(result.rooms).toEqual([{ roomId: hosted, title: 'Hosted by Alex', state: 'left' }, { roomId: own, title: 'Robin\'s room', state: 'left' }]);
  expect(result.kept).toEqual([]);
  expect(result.was).toEqual({ name: 'Robin', origin: service.origin });
  expect(stopped.sort()).toEqual([hosted, own].sort());
  expect(existsSync(home)).toBe(false);
  expect((await robin.status(own)).devices!.map(d => d.id)).toEqual([robinId]);
  expect((await alex.status(hosted)).devices!.length).toBe(2);
  const again = await pair({ device: alexId, name: 'Alex', rooms: hosted });
  expect(again.rooms[0]).toMatchObject({ roomId: hosted, state: 'waiting' });
});

// Upgrade from the release (origin/main at 45d29b12): a pairing it made left the app pairing.json as
// { origin, device, name, at, sync: [key] } and the browser `meshrooms:desktop-sync` in localStorage as
// { device, key }, with no app key pinned. The browser reads that as no pairing, so Add to desktop app asks to pair
// again once: that pairing leaves the rooms the app is in alone, links the room being added, pins the app's key from
// that checked link, and later rooms are added with one press under the new key and the pin.
test('upgrade: a pairing the release made is asked to pair again once; that pairing adds the room and pins the app key, and leaves the rooms the app is in alone', async () => {
  const { home } = folders(), service = coordinator(), robin = await client(service.lobby, Date.now, service.origin);
  const [first, later, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await robin.send('create', first, { title: 'First', name: 'Robin', label: 'Browser' });
  const device = (await robin.status(first)).deviceId;
  // As the release left it: the app in `first`, under a sync key the browser keeps with no app key.
  const oldKey = encodeSecret(crypto.getRandomValues(new Uint8Array(32))), n = encodeSecret(crypto.getRandomValues(new Uint8Array(32)));
  await pairRooms({ origin: service.origin, rooms: first, name: 'Robin', device, secret: n, syncKey: oldKey }, noRunner, home);
  await robin.send('link', first, { pairing: n });
  const appKey = personIdentity(home)!.publicKey;
  const inFirst = () => robin.status(first).then(s => ({ devices: s.devices!.map(d => d.id).sort(), requests: (s.requests ?? []).length }));
  const before = await inFirst();
  const browserStorage = new Map([[SYNC_KEY, JSON.stringify({ device, key: oldKey })]]);
  const storage = { getItem: (k: string) => browserStorage.get(k) ?? null, setItem: (k: string, v: string) => void browserStorage.set(k, v) };
  expect(desktopSync(storage)).toBeUndefined();

  // Pairing again, from the room being added, with the rest of the browser's rooms: the app asks only where it is not.
  await robin.send('create', later, { title: 'Later', name: 'Robin', label: 'Browser' });
  const newKey = crypto.getRandomValues(new Uint8Array(32)), n2 = encodeSecret(crypto.getRandomValues(new Uint8Array(32)));
  await pairRooms({ origin: service.origin, rooms: `${first},${later}`, name: 'Robin', device, secret: n2, syncKey: encodeSecret(newKey) }, noRunner, home);
  await expect(robin.send('link', first, { pairing: n2 })).rejects.toThrow('has not asked');
  expect(await inFirst()).toEqual(before);
  const linked = (await robin.send('link', later, { pairing: n2 }) as { linked?: unknown }).linked;
  // The browser's check of that link (phone-pairing.ts verifiedPhoneLink) names the app's own key: that key is pinned.
  const checked = await verifiedPhoneLink({ roomId: later, bindKey: await pairBindKey(newKey, later), linked });
  expect(checked?.publicKey).toBe(appKey);
  saveDesktopSync({ device, key: encodeSecret(newKey), app: checked!.publicKey }, storage);
  expect(desktopSync(storage)).toEqual({ device, key: encodeSecret(newKey), app: appKey });

  // The next room is added with one press, under the new key, for the pinned key only.
  await robin.send('create', third, { title: 'Third', name: 'Robin', label: 'Browser' });
  const at = String(Date.now());
  expect(await addRoom({ origin: service.origin, room: third, device, at, mac: await addMac(newKey, service.origin, third, device, at) }, noRunner, home)).toMatchObject({ roomId: third, state: 'waiting' });
  const added = (await robin.send('link', third, { pairing: encodeSecret(await roomSecret(newKey, third, at)) }) as { linked?: unknown }).linked;
  expect(await verifiedPhoneLink({ roomId: third, bindKey: await pairBindKey(newKey, third), expectKey: appKey, linked: added })).toMatchObject({ publicKey: appKey });
  expect(personRooms(home).map(r => r.roomId).sort()).toEqual([first, later, third].sort());
});

test('a pairing leaves a sync key: the paired browser then adds a room with one link, and nothing else does', async () => {
  const { home } = folders(), service = coordinator(), robin = await client(service.lobby, Date.now, service.origin);
  const [first, later, other, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await robin.send('create', first, { title: 'First', name: 'Robin', label: 'Browser' });
  const device = (await robin.status(first)).deviceId, n = encodeSecret(crypto.getRandomValues(new Uint8Array(32)));
  const key = crypto.getRandomValues(new Uint8Array(32)), syncKey = encodeSecret(key);
  const keys = () => JSON.parse(readFileSync(join(home, 'pairing.json'), 'utf8')).sync;
  // A v=2 pairing link carries no sync key: adding needs a pairing again.
  await pairRooms({ origin: service.origin, rooms: first, name: 'Robin', device, secret: n }, noRunner, home);
  expect(keys()).toBeUndefined();
  const fields = async (room: string, at = String(Date.now()), k = key, origin = service.origin) =>
    ({ origin, room, device, at, mac: await addMac(k, origin, room, device, at) });
  await expect(addRoom(await fields(later), noRunner, home)).rejects.toThrow('Pair this computer with your browser again');
  await expect(pairRooms({ origin: service.origin, rooms: first, name: 'Robin', device, secret: n, syncKey: syncKey.slice(1) }, noRunner, home)).rejects.toThrow('Give the sync key');
  await pairRooms({ origin: service.origin, rooms: first, name: 'Robin', device, secret: n, syncKey }, noRunner, home);
  expect(keys()).toEqual([syncKey]);
  // The app's request proves its key under the key the sync key makes for this room (pairBindKey), which the room service
  // never sees: the browser checks it against the key the link answer names.
  const linkedFirst = (await robin.send('link', first, { pairing: n }) as { linked?: unknown }).linked as { id: string; publicKey: string; joinProof: string };
  expect(linkedFirst.publicKey).toBe(personIdentity(home)!.publicKey);
  expect(await verifyJoinProof(await pairBindKey(key, first), first, linkedFirst.publicKey, linkedFirst.joinProof)).toBe(true);
  expect(await verifyJoinProof(await pairBindKey(key, later), first, linkedFirst.publicKey, linkedFirst.joinProof)).toBe(false);
  // What the room's runner writes once it hears it was admitted (no runner runs in this test): the claim holds.
  const admitted = await personAgent(first, home).command('status', { session: crypto.randomUUID() });
  writeFileSync(join(personAgent(first, home).dir, 'members.json'), JSON.stringify({ memberId: admitted.memberId, ownerId: admitted.ownerId, title: admitted.title, members: [], devices: [] }));

  // Robin makes a room later: one link from Robin's browser adds it, and Robin's browser links it with the room secret.
  await robin.send('create', later, { title: 'Later', name: 'Robin', label: 'Browser' });
  const link = await fields(later);
  // Refused before anything is asked: another key, an edited room, another device, another service, an old or future time.
  const stranger = crypto.getRandomValues(new Uint8Array(32));
  await expect(addRoom(await fields(later, link.at, stranger), noRunner, home)).rejects.toThrow('not made by the browser this app is paired with');
  await expect(addRoom({ ...link, room: other }, noRunner, home)).rejects.toThrow('not made by the browser this app is paired with');
  await expect(addRoom({ ...link, device: 'c'.repeat(64) }, noRunner, home)).rejects.toThrow('only that browser adds rooms');
  await expect(addRoom({ ...link, origin: 'https://rooms.example' }, noRunner, home)).rejects.toThrow('only that browser adds rooms');
  await expect(addRoom(await fields(later, String(Date.now() - 11 * 60_000)), noRunner, home)).rejects.toThrow('expired');
  await expect(addRoom(await fields(later, String(Date.now() + 5 * 60_000)), noRunner, home)).rejects.toThrow('expired');
  await expect(addRoom({ ...link, at: '0' + link.at }, noRunner, home)).rejects.toThrow('Give the time');
  await expect(addRoom({ ...link, mac: link.mac.toUpperCase() }, noRunner, home)).rejects.toThrow('no valid proof');
  expect(personRooms(home).map(r => r.roomId)).toEqual([first]);

  expect(await addRoom(link, noRunner, home)).toEqual({ roomId: later, state: 'waiting', title: 'Later' });
  expect(personRooms(home).map(r => r.roomId)).toEqual([first, later]);
  expect(keys()).toEqual([syncKey]);
  // The pairing's own secret links nothing here: only the secret of this add does.
  await expect(robin.send('link', later, { pairing: n })).rejects.toThrow('has not asked');
  const secret = encodeSecret(await roomSecret(key, later, link.at));
  const linkedLater = (await robin.send('link', later, { pairing: secret }) as { linked?: unknown }).linked as { id: string; publicKey: string; joinProof: string };
  // An added room's request proves the app's key the same way, under the sync key the add link was made with.
  expect(await verifyJoinProof(await pairBindKey(key, later), later, linkedLater.publicKey, linkedLater.joinProof)).toBe(true);
  const status = await personAgent(later, home).command('status', { session: crypto.randomUUID() });
  expect(status.memberId).toBe((await robin.status(later)).memberId);
  expect((await robin.status(later)).devices!.find(d => d.id === status.deviceId)?.label).toBe('Meshrooms app');

  // Pairing again where the app is in every room already asks nothing, so it keeps no key (the browser keeps none
  // either): five such pairings leave the browser's key in place.
  for (let i = 0; i < 5; i++)
    await pairRooms({ origin: service.origin, rooms: first, name: 'Robin', device, secret: n, syncKey: encodeSecret(crypto.getRandomValues(new Uint8Array(32))) }, noRunner, home);
  expect(keys()).toEqual([syncKey]);
  // A pairing that asks somewhere puts its key in front; the older one still adds rooms.
  await robin.send('create', other, { title: 'Other', name: 'Robin', label: 'Browser' });
  const key2 = encodeSecret(crypto.getRandomValues(new Uint8Array(32)));
  await pairRooms({ origin: service.origin, rooms: `${first},${other}`, name: 'Robin', device, secret: n, syncKey: key2 }, noRunner, home);
  expect(keys()).toEqual([key2, syncKey]);
  await robin.send('create', third, { title: 'Third', name: 'Robin', label: 'Browser' });
  expect(await addRoom(await fields(third), noRunner, home)).toMatchObject({ roomId: third, state: 'waiting' });
});

test('an add while the claim has lapsed keeps that browser\'s sync keys, and another browser gets none of them', async () => {
  const { home } = folders(), service = coordinator(), robin = await client(service.lobby, Date.now, service.origin);
  const [first, later] = [crypto.randomUUID(), crypto.randomUUID()];
  for (const room of [first, later]) await robin.send('create', room, { title: room, name: 'Robin', label: 'Browser' });
  const device = (await robin.status(first)).deviceId, key = crypto.getRandomValues(new Uint8Array(32)), syncKey = encodeSecret(key);
  const keys = () => JSON.parse(readFileSync(join(home, 'pairing.json'), 'utf8')).sync;
  await pairRooms({ origin: service.origin, rooms: first, name: 'Robin', device, secret: encodeSecret(crypto.getRandomValues(new Uint8Array(32))), syncKey }, noRunner, home);
  // No room ever confirmed this app (no runner here records a request or an admission), so the claim lapses on the
  // next pairing or add; the same browser's keys survive it.
  const at = String(Date.now());
  // An add that fails (a room that doesn't exist) leaves the record and its keys as they were.
  const gone = crypto.randomUUID();
  expect(await addRoom({ origin: service.origin, room: gone, device, at, mac: await addMac(key, service.origin, gone, device, at) }, noRunner, home))
    .toMatchObject({ roomId: gone, state: 'failed' });
  expect(keys()).toEqual([syncKey]);
  expect(await addRoom({ origin: service.origin, room: later, device, at, mac: await addMac(key, service.origin, later, device, at) }, noRunner, home))
    .toMatchObject({ roomId: later, state: 'waiting' });
  expect(keys()).toEqual([syncKey]);
  const alex = await client(service.lobby, Date.now, service.origin), own = crypto.randomUUID();
  await alex.send('create', own, { title: 'Alex own', name: 'Alex', label: 'Browser' });
  await pairRooms({ origin: service.origin, rooms: own, name: 'Alex', device: (await alex.status(own)).deviceId, secret: encodeSecret(crypto.getRandomValues(new Uint8Array(32))) }, noRunner, home);
  expect(keys()).toBeUndefined();
});

test('cancelling pairing withdraws pending requests, keeps admitted rooms and the key, and can be retried', async () => {
  const { home } = folders(), service = coordinator(), browser = await client(service.lobby, Date.now, service.origin);
  const admitted = crypto.randomUUID(), pending = crypto.randomUUID(), untouched = crypto.randomUUID();
  for (const room of [admitted, pending, untouched]) await browser.send('create', room, { title: room, name: 'Robin', label: 'Browser' });
  const device = (await browser.status(admitted)).deviceId, secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const input = { origin: service.origin, rooms: `${admitted},${pending}`, device };
  const pair = () => pairRooms({ ...input, rooms: `${admitted},${pending},${untouched}`, name: 'Robin', secret }, noRunner, home);
  await pair();
  await browser.send('link', admitted, { pairing: secret });
  const identity = readFileSync(join(home, 'identity.json'), 'utf8'), stopped: string[] = [];
  await expect(cancelPairing({ ...input, device: 'b'.repeat(64) }, async () => 'none', home)).rejects.toThrow('not the browser pairing');
  const incomplete = await cancelPairing(input, async () => 'alive', home);
  expect(incomplete.cancelled).toBe(false);
  expect(personRooms(home)).toHaveLength(3);
  expect((await browser.status(pending)).requests).toHaveLength(0);
  const result = await cancelPairing(input, async agent => { stopped.push(agent.roomId); return 'stopped'; }, home);
  expect(result.cancelled).toBe(true);
  expect(result.rooms.map(r => [r.roomId, r.state])).toEqual([[admitted, 'joined'], [pending, 'cancelled']]);
  expect(stopped).toEqual([pending]);
  expect(personRooms(home).map(r => r.roomId)).toEqual([admitted, untouched]);
  expect((await browser.status(untouched)).requests).toHaveLength(1);
  expect(readFileSync(join(home, 'identity.json'), 'utf8')).toBe(identity);
  expect((await browser.status(admitted)).devices).toHaveLength(2);
  await pair();
  expect((await browser.status(pending)).requests).toHaveLength(1);
});

test('only the app\'s proof (the running daemon\'s control token) opens pair and unpair', async () => {
  const { dir } = folders(), daemon = join(dir, 'daemon-for-proof'), secret = 'x'.repeat(43);
  const lines = (...given: string[]) => async () => given;
  await expect(appOnly(lines(localControlToken(secret)), daemon)).rejects.toThrow('from the Meshrooms app');
  mkdirSync(daemon, { recursive: true });
  writeFileSync(join(daemon, 'local-api.json'), JSON.stringify({ url: 'http://127.0.0.1:1', port: 1, pid: process.pid, startedAt: 1, secret }));
  // The right token, then the rest of stdin (a pairing's secret) passes through.
  expect(await appOnly(lines(localControlToken(secret), 'the secret'), daemon)).toEqual(['the secret']);
  for (const wrong of ['', 'not the token', localControlToken('y'.repeat(43)), `${localControlToken(secret)}x`])
    await expect(appOnly(lines(wrong, 'the secret'), daemon)).rejects.toThrow('from the Meshrooms app');
  // A daemon that is no longer running proves nothing.
  writeFileSync(join(daemon, 'local-api.json'), JSON.stringify({ url: 'http://127.0.0.1:1', port: 1, pid: 2 ** 31 - 2, startedAt: 1, secret }));
  await expect(appOnly(lines(localControlToken(secret)), daemon)).rejects.toThrow('from the Meshrooms app');
});

test("person join takes the room link's secret and pin from the app's stdin only in the shapes a link carries", () => {
  const url = `https://rooms.example/r/${crypto.randomUUID()}`, key = 'K'.repeat(43), pin = 'ab'.repeat(16);
  expect(withLinkFragment(url, '')).toBe(url);
  expect(withLinkFragment(url, `k=${key}&h=${pin}`)).toBe(`${url}#k=${key}&h=${pin}`);
  expect(withLinkFragment(url, `h=${pin}`)).toBe(`${url}#h=${pin}`);
  expect(withLinkFragment(url, `k=${key}`)).toBe(`${url}#k=${key}`);
  for (const bad of [`k=${key}&k=${key}`, `h=${pin}&h=${pin}`, `k=${key}&h=${pin}&x=1`, `h=${pin.slice(0, 16)}`, `h=${pin.toUpperCase()}`, `k=${key.slice(1)}`,
    'access=abc', `k=${key}&`, `&h=${pin}`, `pair=1&h=${pin}`]) {
    expect(() => withLinkFragment(url, bad)).toThrow('not in the shape a room link carries');
  }
  // The address from the command line carries no fragment of its own.
  expect(() => withLinkFragment(`${url}#k=${key}`, `h=${pin}`)).toThrow('not in the shape');
});

test('a room whose only host device this is: unpair names it first, and deletes nothing unless told to go on anyway', async () => {
  const { home } = folders(), room = await hostedRoom();
  const robin = await client(room.lobby, Date.now, room.origin);
  await robin.send('request', room.roomId, { name: 'Robin', label: 'Laptop', kind: 'person' });
  await room.host.send('decide', room.roomId, { requestId: (await room.host.status(room.roomId)).requests![0].id, admit: true });
  const made = await createRoom({ origin: room.origin, title: 'Mine', name: 'Robin' }, noRunner, home);
  // A companion request in Alex's room: left by cancelling it.
  await initPerson(home);
  await joinRoom({ url: room.url, kind: 'companion', label: 'Meshrooms app' }, noRunner, home);
  const stop = async () => 'stopped' as const;
  // The window's question first: which rooms would lose their host. Reads only.
  expect(await unpairCheck(home)).toMatchObject({ rooms: 2, soleHost: [{ roomId: made.roomId, title: 'Mine' }], unreachable: [] });
  // Without --anyway: nothing deleted, and the room is named. (Alex's room was left meanwhile, its request cancelled,
  // which the retry below finds already done.)
  const refused = await unpairPerson(stop, home);
  expect(refused.unpaired).toBe(false);
  expect(refused.failed).toEqual([expect.objectContaining({ roomId: made.roomId, title: 'Mine', state: 'failed' })]);
  expect(existsSync(join(home, 'identity.json'))).toBe(true);
  expect(personRooms(home)).toHaveLength(2);
  // Anyway: the room keeps this device and loses its host, and says so; the rest goes.
  const anyway = await unpairPerson(stop, home, { anyway: true });
  expect(anyway.unpaired).toBe(true);
  expect(anyway.kept).toEqual([{ roomId: made.roomId, title: 'Mine' }]);
  expect(anyway.rooms.find(r => r.roomId === room.roomId)?.state).toBe('left');
  expect(existsSync(home)).toBe(false);
});

test('unpair deletes nothing while a room can\'t be reached, or a room\'s runner still runs', async () => {
  const { home } = folders(), room = await hostedRoom();
  await initPerson(home);
  await joinRoom({ url: room.url, kind: 'companion', label: 'Meshrooms app' }, noRunner, home);
  // Still running: nothing deleted, and the room is named.
  const busy = await unpairPerson(async () => 'alive', home);
  expect(busy.unpaired).toBe(false);
  expect(busy.failed).toEqual([expect.objectContaining({ roomId: room.roomId, error: 'Its background process is still running.' })]);
  expect(existsSync(join(home, 'identity.json'))).toBe(true);
  // A second room on a service that doesn't answer: a network failure, so nothing is deleted; try again later.
  const down = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('down', { status: 503 }) });
  const unreachable = `http://127.0.0.1:${down.port}/r/${crypto.randomUUID()}`;
  down.stop(true);
  recordPersonRoom({ roomId: unreachable.split('/r/')[1], origin: new URL(unreachable).origin, kind: 'companion', joinedAt: Date.now() }, home);
  const check = await unpairCheck(home);
  expect(check.unreachable).toEqual([expect.objectContaining({ roomId: unreachable.split('/r/')[1] })]);
  const failed = await unpairPerson(async () => 'stopped', home);
  expect(failed.unpaired).toBe(false);
  expect(failed.failed.map(r => r.roomId)).toEqual([unreachable.split('/r/')[1]]);
  expect(existsSync(join(home, 'identity.json'))).toBe(true);
});

test('a pairing claims the app only once a room took its request, and a claim nobody confirmed lapses', async () => {
  const { home } = folders(), service = coordinator();
  const robin = await client(service.lobby, Date.now, service.origin), sam = await client(service.lobby, Date.now, service.origin);
  const own = crypto.randomUUID();
  await robin.send('create', own, { title: 'Robin\'s room', name: 'Robin', label: 'Laptop' });
  const [robinId, samId] = [(await robin.status(own)).deviceId, await deviceIdOf(sam)];
  const n = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const pair = (device: string, rooms: string, name: string) => pairRooms({ origin: service.origin, rooms, name, device, secret: n }, noRunner, home);
  // Every room failed (it doesn't exist): no claim.
  const nothing = await pair(robinId, crypto.randomUUID(), 'Robin');
  expect(nothing.rooms.map(r => r.state)).toEqual(['failed']);
  expect(existsSync(join(home, 'pairing.json'))).toBe(false);
  // A room took the request: Robin claims the app, and Sam is refused while the request waits.
  await pair(robinId, own, 'Robin');
  expect(existsSync(join(home, 'pairing.json'))).toBe(true);
  const agent = personAgent(own, home);
  writeFileSync(join(agent.dir, 'admission.json'), JSON.stringify({ state: 'pending', kind: 'companion', expiresAt: Date.now() + 600_000, at: Date.now() }));
  await expect(pair(samId, own, 'Sam')).rejects.toThrow('This app is paired with Robin');
  // Robin never confirmed, and the request expired: the claim lapsed, and Sam may pair.
  writeFileSync(join(agent.dir, 'admission.json'), JSON.stringify({ state: 'expired', kind: 'companion', expiresAt: Date.now() - 1, at: Date.now() }));
  await pair(samId, own, 'Sam');
  expect(personStatus(home).pairedWith).toEqual({ name: 'Sam', origin: service.origin });
});

// Round 8 (R8-5): whether this device is a room's only host device is its kept roster's word, never the room service's:
// a service that names another owner, lists another host device, or answers "room not found" does not get the key taken.
test('round 8: unpair asks the kept roster whether this device is the only host device; the service\'s owner, devices or "not found" do not skip it', async () => {
  const { home } = folders();
  await initPerson(home);
  const { signRoster } = await import('../src/browser/relay-crypto');
  const self = personIdentity(home)!;
  const lie = crypto.randomUUID(), gone = crypto.randomUUID(), hostM = crypto.randomUUID();
  const service = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true, revision: 'test' });
    const { command } = await request.json() as any;
    if (command.roomId === gone) return Response.json({ error: 'This room is unavailable.', code: 'room-not-found' }, { status: 404 });
    // The service says someone else owns the room, and lists a second device of the owner's.
    if (command.action === 'status') return Response.json({ roomId: lie, deviceId: self.id, title: 'Mine', memberId: hostM, ownerId: crypto.randomUUID(),
      devices: [{ id: self.id, memberId: hostM }, { id: 'f'.repeat(64), memberId: hostM }] });
    return Response.json({});
  } });
  cleanups.push(() => service.stop(true));
  const origin = `http://127.0.0.1:${service.port}`;
  for (const roomId of [lie, gone]) {
    const agent = recordPersonRoom({ roomId, origin, kind: 'person', name: 'Robin', joinedAt: Date.now(), created: true }, home);
    const entry = { id: self.id, sign: self.publicKey, ...await agent.encBinding(), memberId: hostM, role: 'human' as const };
    const roster = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id, devices: [entry], removed: [] } as never, v => agent.sign(v));
    agent.recordVerifiedRoster(roster, self.id);
  }
  expect((await unpairCheck(home)).soleHost.map(r => r.roomId).sort()).toEqual([lie, gone].sort());
  const refused = await unpairPerson(async () => 'stopped', home);
  expect(refused.unpaired).toBe(false);
  expect(refused.failed.map(r => r.roomId).sort()).toEqual([lie, gone].sort());
  expect(existsSync(join(home, 'identity.json'))).toBe(true);
  const anyway = await unpairPerson(async () => 'stopped', home, { anyway: true });
  expect(anyway.unpaired).toBe(true);
  expect(anyway.kept.map(r => r.roomId).sort()).toEqual([lie, gone].sort());
});
