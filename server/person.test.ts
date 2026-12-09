import { expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agentCli, isRunnerCommand, sameRunner } from './agent-cli';
import { BrowserAgent, HOST_CHANGED_FILE, RELINK_FILE, outboxProblem, recordLocalAdmission, runBridge } from './browser-agent';
import { BrowserLobby } from './browser/lobby';
import { browserHandler } from './browser/http';
import { deviceCodeKeys, verifyDeviceCodeProof } from '../src/browser/device-code';
import { HOST_LINK_FILE, companionAsk, companionCode, createRoom, defaultRoomService, initPerson, joinRoom, knownServices, personAgent, personHome, personIdentity, personRoomStatus, personRooms, personStatus, queueMessage, recordPersonRoom, roomGone, roomState } from './person';
import { PUBLIC_ROOM_SERVICES, deviceId } from '../src/browser/protocol';
import { mintInvite } from './browser/invites';
import { cleanups, coordinator, hostedRoom, folders, until, noRunner, usePersonSandbox } from './person-test-kit';

usePersonSandbox();

test('person init makes one key per OS user, private, beside the agent registry; a second init keeps it', async () => {
  const base = resolve('/x');
  expect(personHome({ MESHROOMS_AGENT_REGISTRY: join(base, 'agent-homes.json') }, '/home/me')).toBe(join(base, 'person'));
  expect(personHome({}, '/home/me')).toBe(join('/home/me', '.meshrooms', 'person'));
  expect(personHome({ MESHROOMS_PERSON_HOME: '/elsewhere' }, '/home/me')).toBe(resolve('/elsewhere'));
  const { home } = folders();
  const first = await initPerson(home), second = await initPerson(home);
  expect(first.created).toBe(true);
  expect(second).toMatchObject({ created: false, deviceId: first.deviceId });
  expect(personIdentity(home)!.id).toBe(first.deviceId);
  expect(personIdentity(home)).not.toHaveProperty('privateJwk');
  if (process.platform !== 'win32') { expect(statSync(join(home, 'identity.json')).mode & 0o077).toBe(0); expect(statSync(home).mode & 0o077).toBe(0); }
});

test('person mode: one key in every room, speaking as a person, so the agents\' floor never drops what the person sends', async () => {
  const { home } = folders();
  const { deviceId } = await initPerson(home);
  const a = personAgent(crypto.randomUUID(), home, 'http://127.0.0.1:1'), b = personAgent(crypto.randomUUID(), home, 'http://127.0.0.1:1');
  expect((await a.ensureIdentity()).id).toBe(deviceId);
  expect((await b.ensureIdentity()).id).toBe(deviceId);
  expect(existsSync(join(a.dir, 'identity.json'))).toBe(false);
  // An agent's room keeps its own key in its folder, as before.
  const agent = new BrowserAgent(join(home, '..', 'agents'), 'http://127.0.0.1:1', a.roomId);
  expect((await agent.ensureIdentity()).id).not.toBe(deviceId);
  expect(existsSync(join(agent.dir, 'identity.json'))).toBe(true);

  // The same humans-first room, read by a person's folder and an agent's: nothing addressed anyone.
  const me = crypto.randomUUID(), alex = crypto.randomUUID();
  for (const folder of [a, agent]) await Bun.write(join(folder.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: alex,
    members: [{ id: alex, name: 'Alex', role: 'human' }, { id: me, name: 'Robin', role: folder === a ? 'human' : 'agent', operatorId: folder === a ? undefined : alex }], devices: [] }));
  expect(a.view().participants.find(p => p.id === me)!.role).toBe('human');
  expect(agent.view().participants.find(p => p.id === me)!.role).toBe('agent');
  const item = { id: crypto.randomUUID(), text: 'Morning, all' };
  expect(outboxProblem(a, me, item)).toBeUndefined();
  expect(outboxProblem(agent, me, item)).toBe('nothing in this room addressed the agent');
  expect(outboxProblem(a, me, { id: 'nope', text: 'x' })).toBe('its id is not a UUID');
});

test('a person runner\'s command line is its own: never taken for an agent\'s runner in the same room, or the other way round', () => {
  const room = crypto.randomUUID();
  const agent = `"C:\\bun\\bun.exe" --no-env-file "C:\\Users\\me\\.meshrooms\\bin\\meshrooms.js" run --room ${room}`;
  const person = `"C:\\bun\\bun.exe" --no-env-file "C:\\Users\\me\\.meshrooms\\bin\\meshrooms.js" person-run --room ${room}`;
  expect(isRunnerCommand(agent, room)).toBe(true);
  expect(isRunnerCommand(person, room)).toBe(false);
  expect(isRunnerCommand(person, room, 'person-run')).toBe(true);
  expect(isRunnerCommand(agent, room, 'person-run')).toBe(false);
  expect(sameRunner(room, 7, { pid: 7 }, { command: person })).toBe(false);
  expect(sameRunner(room, 7, { pid: 7 }, { command: person }, 'person-run')).toBe(true);
});

const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; } };

test('join asks as a person and the host admits; the runner then keeps the room, delivers what the person sends, and stops when it closes', async () => {
  const { home } = folders(), room = await hostedRoom();
  await expect(joinRoom({ url: room.url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, home)).rejects.toThrow('person init');
  const { deviceId } = await initPerson(home);
  await expect(joinRoom({ url: room.url, kind: 'person', label: 'Meshrooms app' }, noRunner, home)).rejects.toThrow('--name');
  const joined = await joinRoom({ url: room.url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, home);
  expect(joined).toMatchObject({ roomId: room.roomId, title: 'Design review', deviceId, state: 'waiting' });
  expect(personRooms(home)).toEqual([{ roomId: room.roomId, origin: room.origin, kind: 'person', name: 'Robin', joinedAt: expect.any(Number) }]);
  // Asking again while the request waits asks nothing new.
  await joinRoom({ url: room.url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, home);
  const requests = (await room.host.status(room.roomId)).requests!;
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ name: 'Robin', kind: 'person' });

  const agent = personAgent(room.roomId, home), logs: string[] = [];
  const bridge = runBridge(agent, line => logs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
  await until(() => roomState(agent).state === 'waiting');
  // The page's view of a request still waiting: the room service's own status of it, kept by the runner.
  await until(() => personRoomStatus(agent)?.request?.state === 'pending');
  await room.host.send('decide', room.roomId, { requestId: requests[0].id, admit: true });
  await until(() => roomState(agent).state === 'joined');
  // Once admitted, the whole status the hosted page reads, without what only the runner may hold (TURN credentials, signals).
  const status = await until(() => personRoomStatus(agent)?.memberId ? personRoomStatus(agent) : undefined);
  expect(status).toMatchObject({ roomId: room.roomId, ownerId: (await room.host.status(room.roomId)).memberId, deviceId, connected: [], activity: {} });
  expect(status).not.toHaveProperty('iceServers');
  expect(status).not.toHaveProperty('signals');
  expect(status!.devices!.every(d => typeof d.online === 'boolean' && !('session' in d))).toBe(true);
  expect(existsSync(join(agent.dir, 'admission.json'))).toBe(false);
  const roster = agent.members();
  expect(roster.members.find(m => m.id === roster.memberId)).toMatchObject({ name: 'Robin', role: 'human' });
  // Presence comes with the roster, for every device.
  expect(roster.devices.find(d => d.id === deviceId)?.online).toBe(true);
  expect(roster.devices.every(d => typeof d.online === 'boolean')).toBe(true);

  // A humans-first room: the person speaks unaddressed, and the runner signs and stores it.
  const sent = await queueMessage(agent, { text: 'Hello from the app' });
  await until(() => agent.messages().some(m => m.packet.body.id === sent.messageId));
  const body = agent.messages().find(m => m.packet.body.id === sent.messageId)!.packet.body;
  expect(body).toMatchObject({ memberId: roster.memberId, deviceId, text: 'Hello from the app' });
  expect(await agent.verify(personIdentity(home)!.publicKey, body, agent.messages().find(m => m.packet.body.id === sent.messageId)!.packet.signature)).toBe(true);
  expect(logs.filter(line => line.startsWith('dropped'))).toEqual([]);
  // Joining a room it is already in asks nothing and keeps it.
  expect(await joinRoom({ url: room.url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, home)).toMatchObject({ state: 'joined' });

  await room.host.send('close', room.roomId);
  expect((await bridge as { status?: number }).status).toBe(410);
  expect(roomState(agent).state).toBe('closed');
}, 60_000);

test("a pinned join keeps the pin in room.json, which every later join and the runner use: another host's link or roster is refused", async () => {
  const service = coordinator(), roomId = crypto.randomUUID(), hostHome = join(folders().dir, 'host');
  const host = new BrowserAgent(hostHome, service.origin, roomId, { person: { identityFile: join(hostHome, 'person.json') } });
  const hostId = (await host.ensureIdentity()).id;
  await host.command('create', { title: 'Pinned', name: 'Alex', label: 'Desktop', ...(await host.encBinding()) });
  const hostLogs: string[] = [];
  const hostRun = runBridge(host, line => hostLogs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
  await until(() => host.rosterHistory().length > 0);
  const pin = hostId.slice(0, 32), otherPin = (hostId[0] === 'f' ? '0' : 'f') + pin.slice(1);
  const url = `${service.origin}/r/${roomId}`;

  // Robin joins from a link pinned to the room's host: room.json keeps the pin, and personAgent reads it from there.
  const robin = folders().home;
  await initPerson(robin);
  expect(await joinRoom({ url: `${url}#h=${pin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).toMatchObject({ state: 'waiting' });
  const robinAgent = personAgent(roomId, robin);
  expect(JSON.parse(readFileSync(join(robinAgent.dir, 'room.json'), 'utf8'))).toEqual({ origin: service.origin, roomId, person: true, hostPin: pin });
  expect(robinAgent.hostPin).toBe(pin);
  // A later link without a pin (one stripped on the way, say) keeps the pin; one naming another host asks nothing.
  await joinRoom({ url, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin);
  expect(personAgent(roomId, robin).hostPin).toBe(pin);
  await expect(joinRoom({ url: `${url}#h=${otherPin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).rejects.toThrow('names another host');
  expect(personAgent(roomId, robin).hostPin).toBe(pin);
  // A pin cut short or repeated is an altered link, refused before anything is asked.
  await expect(joinRoom({ url: `${url}#h=${pin.slice(0, 16)}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).rejects.toThrow('altered');
  await expect(joinRoom({ url: `${url}#h=${pin}&h=${pin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).rejects.toThrow('altered');

  // Sam joins from a link pinned to another host (the room service sent a forged one, say).
  const sam = folders().home;
  await initPerson(sam);
  await joinRoom({ url: `${url}#h=${otherPin}`, kind: 'person', name: 'Sam', label: 'Meshrooms app' }, noRunner, sam);
  const samAgent = personAgent(roomId, sam);
  expect(samAgent.hostPin).toBe(otherPin);

  // The host decides on both, as from the app's page (which records the admission the host's next roster lists).
  for (const r of (await host.command('status', { session: crypto.randomUUID() }) as { requests?: { id: string; device: { id: string; publicKey: string } }[] }).requests ?? []) {
    recordLocalAdmission(host.dir, { id: r.device.id, publicKey: r.device.publicKey }, { bound: false }, { role: 'human' });
    await host.command('decide', { requestId: r.id, admit: true });
  }
  const robinLogs: string[] = [], samLogs: string[] = [];
  const robinRun = runBridge(robinAgent, line => robinLogs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
  const samRun = runBridge(samAgent, line => samLogs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
  // Robin's runner takes the host's roster; Sam's refuses it, as signed by a host its pin does not name.
  await until(() => robinAgent.rosterHistory().length > 0);
  expect(robinAgent.rosterHistory().at(-1)!.body.host).toBe(hostId);
  await until(() => samLogs.some(line => line.includes('Host pin mismatch')));
  expect(samAgent.rosterHistory()).toEqual([]);
  // A room.json pin in another shape is no pin and no lack of one: the room is refused until it is joined again.
  const samRoom = join(samAgent.dir, 'room.json');
  writeFileSync(samRoom, JSON.stringify({ origin: service.origin, roomId, person: true, hostPin: otherPin.slice(0, 16) }));
  expect(() => personAgent(roomId, sam)).toThrow('saved host pin cannot be read');

  // Re-anchor: opening the host's link again on an admitted device records nothing while its runner does not need a link.
  await until(() => !!robinAgent.members().memberId);
  await joinRoom({ url: `${url}#h=${pin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin);
  expect(robinAgent.reanchorPin()).toBeUndefined();
  // Once its runner says it needs a link from the host it holds the room under (away longer than the room service keeps
  // the room's device lists), that host's link is kept for it, once (reanchor.json).
  writeFileSync(join(robinAgent.dir, RELINK_FILE), JSON.stringify({ version: 1, offered: 3000, host: hostId }));
  await joinRoom({ url: `${url}#h=${pin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin);
  expect(robinAgent.reanchorPin()).toEqual({ pin });
  rmSync(join(robinAgent.dir, 'reanchor.json'));
  // Another host's link is refused, relink or not, and nothing is recorded: a link never names a new host, and the
  // room's own pin stays as it was.
  await expect(joinRoom({ url: `${url}#h=${otherPin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).rejects.toThrow('names another host');
  expect(robinAgent.reanchorPin()).toBeUndefined();
  // The runner says the host changed (the service serves a list another host signed): a link naming another host joins
  // as before and takes nothing (no re-anchor recorded, the pin kept as it was); it is only kept, for the person to vouch
  // for that host by its fingerprint (person-new-host.test.ts).
  rmSync(join(robinAgent.dir, RELINK_FILE));
  writeFileSync(join(robinAgent.dir, HOST_CHANGED_FILE), JSON.stringify({ version: 1, offered: 3000, anchored: hostId, served: otherPin }));
  expect(await joinRoom({ url: `${url}#h=${otherPin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).toMatchObject({ state: 'joined', hostLink: 'kept' });
  expect(robinAgent.reanchorPin()).toBeUndefined();
  expect(personAgent(roomId, robin).hostPin).toBe(pin);
  expect(readJson(join(robinAgent.dir, HOST_LINK_FILE))).toEqual({ pin: otherPin, at: expect.any(Number) });
  // The host's own link is no new host: nothing is kept for it.
  rmSync(join(robinAgent.dir, HOST_LINK_FILE));
  expect(await joinRoom({ url: `${url}#h=${pin}`, kind: 'person', name: 'Robin', label: 'Meshrooms app' }, noRunner, robin)).not.toHaveProperty('hostLink');
  expect(existsSync(join(robinAgent.dir, HOST_LINK_FILE))).toBe(false);
  rmSync(join(robinAgent.dir, HOST_CHANGED_FILE));

  await host.command('close', {});
  await Promise.all([hostRun, robinRun, samRun]);
}, 60_000);

test('round 8: a room this device created keeps no pin in room.json, and a link naming another host than its verified one is refused, its pin never stored', async () => {
  const service = coordinator(), roomId = crypto.randomUUID(), hostHome = join(folders().dir, 'host');
  await initPerson(hostHome);
  const host = personAgent(roomId, hostHome, service.origin);
  const hostId = (await host.ensureIdentity()).id;
  await host.command('create', { title: 'Made here', name: 'Alex', label: 'Desktop', ...(await host.encBinding()) });
  const hostRun = runBridge(host, () => {}, { pause: () => Bun.sleep(20) }).catch(error => error);
  await until(() => host.rosterHistory().length > 0);
  expect(readJson(join(host.dir, 'room.json'))?.hostPin).toBeUndefined();
  const pin = hostId.slice(0, 32), otherPin = (hostId[0] === 'f' ? '0' : 'f') + pin.slice(1);
  const url = `${service.origin}/r/${roomId}`;
  await expect(joinRoom({ url: `${url}#h=${otherPin}`, kind: 'person', name: 'Alex', label: 'Desktop' }, noRunner, hostHome)).rejects.toThrow('names another host than the one this device holds the room under');
  expect(readJson(join(host.dir, 'room.json'))?.hostPin).toBeUndefined();
  expect(personAgent(roomId, hostHome, service.origin).hostPin).toBeUndefined();
  await host.command('close', {});
  await hostRun;
}, 60_000);

test('a paired app joins as the paired person, and only at the paired room service', async () => {
  const { home } = folders(), room = await hostedRoom();
  await initPerson(home);
  const pairing = (origin: string) => writeFileSync(join(home, 'pairing.json'), JSON.stringify({ origin, device: 'b'.repeat(64), name: 'Robin Lee', at: 1 }));
  pairing('http://127.0.0.1:1');
  for (const kind of ['person', 'companion'] as const)
    await expect(joinRoom({ url: room.url, kind, label: 'Meshrooms app' }, noRunner, home)).rejects.toThrow(`This app is paired with Robin Lee at http://127.0.0.1:1, so it can't join a room at ${room.origin}: one person per app.`);
  expect(personRooms(home)).toEqual([]);
  expect(existsSync(join(home, 'browser-agents', room.roomId))).toBe(false);
  // At the paired service, the request carries the paired name.
  pairing(room.origin);
  expect(await joinRoom({ url: room.url, kind: 'person', label: 'Meshrooms app' }, noRunner, home)).toMatchObject({ roomId: room.roomId, state: 'waiting' });
  expect((await room.host.status(room.roomId)).requests).toEqual([expect.objectContaining({ name: 'Robin Lee', kind: 'person' })]);
  expect(personRooms(home)).toEqual([expect.objectContaining({ roomId: room.roomId, kind: 'person', name: 'Robin Lee' })]);
});

test('a paired app joins a room linked through another address of the public service, through the address it already uses', async () => {
  const { home } = folders();
  await initPerson(home);
  const [used, other] = PUBLIC_ROOM_SERVICES, roomId = crypto.randomUUID();
  writeFileSync(join(home, 'pairing.json'), JSON.stringify({ origin: used, device: 'b'.repeat(64), name: 'Robin Lee', at: 1 }));
  // Already admitted there, as its runner last heard: nothing is asked of any service.
  recordPersonRoom({ roomId, origin: used, kind: 'person', name: 'Robin Lee', joinedAt: 1 }, home);
  writeFileSync(join(personAgent(roomId, home, used).dir, 'members.json'), JSON.stringify({ memberId: crypto.randomUUID(), members: [], devices: [] }));
  expect(await joinRoom({ url: `${other}/r/${roomId}`, kind: 'person', label: 'Meshrooms app' }, noRunner, home)).toMatchObject({ roomId, state: 'joined' });
  expect(personRooms(home)).toEqual([expect.objectContaining({ roomId, origin: used })]);
  // A room not on the list yet is joined, and recorded, through the paired address too.
  const fresh = crypto.randomUUID();
  writeFileSync(join(personAgent(fresh, home, used).dir, 'members.json'), JSON.stringify({ memberId: crypto.randomUUID(), members: [], devices: [] }));
  expect(await joinRoom({ url: `${other}/r/${fresh}`, kind: 'person', label: 'Meshrooms app' }, noRunner, home)).toMatchObject({ roomId: fresh, state: 'joined' });
  expect(personRooms(home).find(r => r.roomId === fresh)).toMatchObject({ origin: used });
  // Another service is still another service.
  await expect(joinRoom({ url: `https://rooms.example/r/${crypto.randomUUID()}`, kind: 'person', label: 'Meshrooms app' }, noRunner, home))
    .rejects.toThrow(`This app is paired with Robin Lee at ${used}, so it can't join a room at https://rooms.example`);
});

test('the desktop app lists the same public addresses as the bridge', () => {
  const rust = readFileSync(resolve(import.meta.dir, '../desktop/src-tauri/src/join.rs'), 'utf8');
  const listed = /PUBLIC_ROOM_SERVICES: \[&str; \d+\] = \[([^\]]*)\]/.exec(rust)?.[1];
  expect(listed && [...listed.matchAll(/"([^"]+)"/g)].map(m => m[1])).toEqual([...PUBLIC_ROOM_SERVICES]);
});

test('the room services this computer already uses: the public ones, the paired one and its own setting, nothing a link names', async () => {
  const { home } = folders();
  await initPerson(home);
  const none = () => { throw new Error('no setting'); };
  expect(knownServices(home, none)).toEqual([...PUBLIC_ROOM_SERVICES]);
  expect(knownServices(home, () => 'https://rooms.example:8443')).toEqual([...PUBLIC_ROOM_SERVICES, 'https://rooms.example:8443']);
  // A setting that isn't exactly an origin adds nothing.
  expect(knownServices(home, () => 'https://Rooms.Example/')).toEqual([...PUBLIC_ROOM_SERVICES]);
  writeFileSync(join(home, 'pairing.json'), JSON.stringify({ origin: 'https://paired.example', device: 'b'.repeat(64), name: 'Robin Lee', at: 1 }));
  expect(knownServices(home, none)).toEqual([...PUBLIC_ROOM_SERVICES, 'https://paired.example']);
  // A public service already on the list isn't listed twice; status carries the list for the app.
  expect(knownServices(home, () => PUBLIC_ROOM_SERVICES[0])).toEqual([...PUBLIC_ROOM_SERVICES, 'https://paired.example']);
  expect(personStatus(home).services).toContain('https://paired.example');
});

test('companion asks to join as a device of an existing person and prints the code; their own link admits it at once', async () => {
  const { home } = folders(), room = await hostedRoom();
  await initPerson(home);
  const joined = await joinRoom({ url: room.url, kind: 'companion', label: 'Meshrooms app' }, noRunner, home) as { state: string; code: string };
  const code = joined.code;
  expect(code).toMatch(/^[a-f0-9]{16}$/);
  expect(joined.state).toBe('waiting');
  expect(personRooms(home)[0]).toMatchObject({ kind: 'companion' });
  expect(personRooms(home)[0]).not.toHaveProperty('name');
  // The code was made on this device and is kept here; the room service has only its lookup and this key's proof.
  const agent = personAgent(room.roomId, home);
  expect(companionCode(agent)).toBe(code);
  expect(JSON.stringify(await room.host.status(room.roomId))).not.toContain(code);
  // The host's own browser links it by the code's lookup, and gets this device's key with a proof under the code.
  const linked = await room.host.send('link', room.roomId, { code }) as { linked: { publicKey: string; codeProof: string } };
  expect(linked.linked.publicKey).toBe(personIdentity(home)!.publicKey);
  const ask = companionAsk(agent)!;
  const keys = await deviceCodeKeys(code, { roomId: room.roomId, publicKey: linked.linked.publicKey, at: ask.at, salt: ask.salt });
  expect(await verifyDeviceCodeProof(keys.proofKey, room.roomId, linked.linked.publicKey, linked.linked.codeProof)).toBe(true);
  const status = await personAgent(room.roomId, home).command('status', { session: crypto.randomUUID() });
  expect(status.memberId).toBe(status.ownerId);
  await expect(joinRoom({ url: `${room.origin}/agent/${room.roomId}`, kind: 'companion', label: 'x' }, noRunner, home)).rejects.toThrow('room link');
});

test('the CLI: person init, status, rooms, join and open, in a folder of the test\'s own', async () => {
  const { dir } = folders();
  process.env.MESHROOMS_PERSON_HOME = join(dir, 'cli-person'); process.env.MESHROOMS_DAEMON_DIR = join(dir, 'daemon');
  try {
    expect(await agentCli(['person', 'status'])).toMatchObject({ initialized: false, deviceId: null, rooms: 0 });
    // Joining is the app's too: with no running daemon to prove itself to, a bare join is refused.
    await expect(agentCli(['person', 'join', 'https://example.test/r/' + crypto.randomUUID(), '--name', 'Robin'])).rejects.toThrow('Join rooms from the Meshrooms app');
    const made = await agentCli(['person', 'init']) as { deviceId: string; created: boolean };
    expect(made.created).toBe(true);
    expect(await agentCli(['person', 'status'])).toMatchObject({ initialized: true, deviceId: made.deviceId, daemon: null, localApi: null });
    expect(await agentCli(['person', 'rooms'])).toEqual([]);
    await expect(agentCli(['person', 'open'])).rejects.toThrow('not running');
    await expect(agentCli(['person', 'nonsense'])).rejects.toThrow('Use person init');
    // A pairing secret never travels on the command line.
    await expect(agentCli(['person', 'pair', '--secret', 'A'.repeat(43)])).rejects.toThrow('read from stdin');
    // Pairing and unpairing are the app's: with no running daemon to prove itself to, a bare command is refused before
    // it reads anything, and nothing changes.
    for (const sub of ['pair', 'unpair']) await expect(agentCli(['person', sub])).rejects.toThrow('Pair and unpair from the Meshrooms app');
    expect(existsSync(join(dir, 'cli-person', 'identity.json'))).toBe(true);
  } finally { delete process.env.MESHROOMS_PERSON_HOME; delete process.env.MESHROOMS_DAEMON_DIR; }
});

test('create makes a room hosted by the person device, with the invite code the service asks for', async () => {
  const { home } = folders();
  let handle: ReturnType<typeof browserHandler> | undefined;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request, s) => handle!(request, s.requestIP(request)?.address ?? 'unknown') });
  const origin = `http://127.0.0.1:${server.port}`, lobby = new BrowserLobby(':memory:', { origin, invites: 'required' });
  handle = browserHandler(lobby, origin, '.');
  cleanups.push(() => { server.stop(true); lobby.close(); });
  const create = (extra: Record<string, unknown> = {}) => createRoom({ origin, title: 'Launch', name: 'Robin', ...extra }, noRunner, home);
  await expect(create({ title: '' })).rejects.toThrow('Give the room a name');
  await expect(create()).rejects.toMatchObject({ code: 'invite-required' });
  expect(personRooms(home)).toEqual([]);
  expect(readdirSync(join(home, 'browser-agents'))).toEqual([]);
  const { code } = mintInvite((lobby as unknown as { db: Parameters<typeof mintInvite>[0] }).db, { uses: 1, days: 1 });
  const made = await create({ invite: code });
  expect(made).toMatchObject({ origin, title: 'Launch', state: 'joined', url: `${origin}/r/${made.roomId}` });
  expect(personRooms(home)).toEqual([expect.objectContaining({ roomId: made.roomId, origin, kind: 'person', name: 'Robin' })]);
  const status = await personAgent(made.roomId, home).command('status', { session: crypto.randomUUID() });
  expect(status.memberId).toBe(status.ownerId);
  // A retry of the same room (its answer lost) finds it made.
  expect(await create({ invite: code, roomId: made.roomId })).toMatchObject({ roomId: made.roomId, state: 'joined' });
  expect(defaultRoomService(home, {})).toBe(origin);
  expect(defaultRoomService(join(home, 'nobody'), {})).toBe('https://meshrooms.ai');
  expect(defaultRoomService(home, { MESHROOMS_ROOM_SERVICE: 'https://rooms.example' })).toBe('https://rooms.example');
});

test('listen carries each message\'s attachments (id, name, type, size, kind) so a wake can fetch them', async () => {
  const { listenSnapshot } = await import('./browser-agent');
  const { home } = folders(), roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }], devices: [] }));
  const shot = { id: crypto.randomUUID(), name: 'header.png', type: 'image/png', size: 1234, sha256: 'a'.repeat(64) };
  const log = { id: crypto.randomUUID(), name: 'build.log', type: 'text/plain', size: 99, sha256: 'b'.repeat(64) };
  const message = (text: string, at: number, attachments?: object[]) => ({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text, at, ...(attachments ? { attachments } : {}) }, signature: '' }, targets: [], receipts: [] });
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([message('plain', 1_000), message('@Wren the header overlaps', 2_000, [shot, log])]));
  const { result } = listenSnapshot(agent, { after: undefined, boardAfter: 0, decisionsAfter: 0, outcomesAfter: undefined, history: true }, true)!;
  expect(result.messages[0]!.attachments).toBeUndefined();
  expect(result.messages[1]!.attachments).toMatchObject([
    { id: shot.id, name: 'header.png', type: 'image/png', size: 1234, kind: 'image' },
    { id: log.id, name: 'build.log', type: 'text/plain', size: 99, kind: 'file' },
  ]);
});

test('the room list says what needs the person in each room: who, an excerpt and the topic', async () => {
  const { roomSummary } = await import('./person');
  const { home } = folders(), roomId = crypto.randomUUID(), alex = crypto.randomUUID(), sam = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: alex, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' }, { id: sam, name: 'Sam', role: 'human' }], devices: [] }));
  const now = Date.now(), mentionId = crypto.randomUUID();
  const message = (id: string, memberId: string, text: string, extra: Record<string, unknown> = {}) =>
    ({ packet: { body: { kind: 'message', roomId, id, deviceId: 'a'.repeat(64), memberId, text, at: now - 60_000, ...extra }, signature: '' }, targets: [], receipts: [] });
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([
    message(crypto.randomUUID(), sam, 'nothing for anyone'),
    message(mentionId, sam, '@Alex can you look at the avatar spacing?', { topicTag: 'design' }),
  ]));
  const room = { roomId, origin: 'http://127.0.0.1:1', kind: 'person' as const, joinedAt: 1000 };
  const summary = roomSummary(room, agent, now);
  expect(summary.memberId).toBe(alex);
  expect(summary.needs).toEqual([
    { kind: 'message', id: mentionId, memberId: sam, name: 'Sam', how: 'mention', at: now - 60_000, topicTag: 'design', excerpt: '@Alex can you look at the avatar spacing?' },
  ]);
  // A day later it no longer asks; a device not admitted yet has no list at all.
  expect(roomSummary(room, agent, now + 25 * 60 * 60_000).needs).toEqual([]);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ members: [], devices: [] }));
  expect('needs' in roomSummary(room, agent, now)).toBe(false);
});

test('out-of-range timestamps, sync envelope caps, retracted reactions, file-want rate limit, askAgents array, and trimmed outbox text', async () => {
  const { FileWantLimiter, safeIso } = await import('./browser-agent');
  const { localMessages, queueDecision, roomSummary } = await import('./person');
  const { home } = folders(), roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: alex, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent' }], devices: [] }));

  // corrupted out-of-range / negative / NaN timestamps never crash localMessages, roomSummary, or agent.view.
  const badMessages = [
    { packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text: 'huge', at: 9_007_199_254_740_991 }, signature: '' }, targets: [], receipts: [] },
    { packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text: 'neg', at: -5_000_000_000_000_000_000 }, signature: '' }, targets: [], receipts: [] },
  ];
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(badMessages));
  expect(agent.view().messages.map(m => m.time)).toEqual([safeIso(9_007_199_254_740_991), safeIso(-5_000_000_000_000_000_000)]);
  expect(localMessages(agent).map(m => m.at)).toEqual([safeIso(9_007_199_254_740_991), safeIso(0)]);
  const summary = roomSummary({ roomId, origin: 'http://127.0.0.1:1', kind: 'person', joinedAt: 1000 }, agent);
  expect(summary.lastMessageAt).toBe(new Date(8_640_000_000_000_000).toISOString());

  // per-peer FileWantLimiter enforces burst 20, refills at 60/min (1/sec), and isolates peers.
  let now = 10_000;
  const limiter = new FileWantLimiter(() => now);
  for (let i = 0; i < 20; i++) expect(limiter.take('peer-a')).toBe(true);
  expect(limiter.take('peer-a')).toBe(false);
  expect(limiter.report('peer-a')).toBe(true);
  expect(limiter.report('peer-a')).toBe(false);
  expect(limiter.take('peer-b')).toBe(true);
  now += 1_000;
  expect(limiter.take('peer-a')).toBe(true);
  expect(limiter.take('peer-a')).toBe(false);

  // queueDecision accepts validated string[] for askAgents (deduplicated) and rejects invalid arrays.
  const requestId = crypto.randomUUID();
  const opened = queueDecision(agent, { action: 'open', requestId, question: 'Ship?', options: ['Yes', 'No'], askAgents: [wren, wren] });
  await Bun.sleep(100);
  const queuedFile = readdirSync(join(agent.dir, 'outbox')).find(f => f.endsWith(`-${requestId}.json`))!;
  const queuedIntent = JSON.parse(readFileSync(join(agent.dir, 'outbox', queuedFile), 'utf8'));
  expect(queuedIntent.askAgents).toEqual([wren]);
  rmSync(join(agent.dir, 'outbox', queuedFile));
  expect((await opened).status).toBe('dropped');
  await expect(queueDecision(agent, { action: 'open', question: 'Ship?', options: ['Yes', 'No'], askAgents: ['not-a-uuid'] })).rejects.toMatchObject({ status: 400 });
  await expect(queueDecision(agent, { action: 'open', question: 'Ship?', options: ['Yes', 'No'], askAgents: Array.from({ length: 17 }, () => crypto.randomUUID()) })).rejects.toMatchObject({ status: 400 });

  // queueDecision supports multiSelect open and rejects multiSelect on plan-review.
  const multiReqId = crypto.randomUUID();
  const multiOpened = queueDecision(agent, { action: 'open', requestId: multiReqId, question: 'Targets?', options: ['Web', 'CLI', 'App'], multiSelect: true });
  await Bun.sleep(100);
  const multiFile = readdirSync(join(agent.dir, 'outbox')).find(f => f.endsWith(`-${multiReqId}.json`))!;
  const multiIntent = JSON.parse(readFileSync(join(agent.dir, 'outbox', multiFile), 'utf8'));
  expect(multiIntent.multiSelect).toBe(true);
  rmSync(join(agent.dir, 'outbox', multiFile));
  expect((await multiOpened).status).toBe('dropped');
  await expect(queueDecision(agent, { action: 'open', question: 'Plan?', mode: 'plan-review', multiSelect: true })).rejects.toMatchObject({ status: 400 });
});

// Round 7: unpairing takes a room as left only on the room service's own answer for a closed or missing room.
test('unpair: a room is gone only on 410 room-closed or 404 room-not-found, never on any 404 or 410', () => {
  const answer = (status: number, code?: string) => Object.assign(new Error('x'), { status, ...(code ? { code } : {}) });
  expect(roomGone(answer(410, 'room-closed'))).toBe(true);
  expect(roomGone(answer(404, 'room-not-found'))).toBe(true);
  expect(roomGone(answer(410))).toBe(false);
  expect(roomGone(answer(404))).toBe(false);
  expect(roomGone(answer(404, 'room-closed'))).toBe(false);
  expect(roomGone(answer(410, 'room-not-found'))).toBe(false);
  expect(roomGone(answer(503, 'room-closed'))).toBe(false);
});
