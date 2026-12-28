import { afterEach, expect, test } from 'bun:test';
import type { WebSocketHandler } from 'bun';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserLobby } from './browser/lobby';
import { browserHandler } from './browser/http';
import { ControlService } from './browser/control';
import { serviceWebsocket, type ServiceSocketData } from './browser/sockets';
import { MachineControl } from './control-socket';
import { MACHINES_FILE, readMachines } from './control-machines';
import { CONTROLLERS_FILE, POLICY_FILE, SWITCH_FILE, readControllers, readPolicy, readRemoteSwitch, removeController, setRemoteSwitch, type TurnResult } from './remote-control';
import { PERSON_IDENTITY } from './person';
import { testDirectory } from './test-directory';
import {
  CONTROL_SINGLE_BYTES, ControlClient, ControlSendError, controlCode, controlLink, controlWords, enrolMac, openEnrolled, type ControlKeys, type ControlSelf, type EnrolledMachine,
} from '../src/browser/control-client';
import { base64, controlRoom, deviceId, encode } from '../src/browser/protocol';
import { encodeSecret, newSecret } from '../src/browser/pairing';
import { PAIR_WORDS } from '../src/browser/pair-word-list';
import { encryptRelayEnvelope, exportRawPublicKey, generateEncKeyPair, signEncBinding, type RelayEnvelope, type RosterEntry } from '../src/browser/relay-crypto';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const until = async (check: () => boolean, ms = 5_000) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await Bun.sleep(10); return check(); };
const fast = { minMs: 20, maxMs: 100, refusedMs: 100 };
/** A code as the app's enrolment window makes one when it opens (control.rs new_code): four random pairing words. */
const appCode = () => [...crypto.getRandomValues(new Uint8Array(4))].map(b => PAIR_WORDS[b]).join(' ');

/** A device's keys: signing, and encryption bound to it for every room. `jwk` for the machine's identity.json. */
async function keys() {
  const sign = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const enc = await generateEncKeyPair(true);
  const publicKey = base64(await crypto.subtle.exportKey('raw', sign.publicKey)), id = await deviceId(publicKey);
  const signWith = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, sign.privateKey, encode(value)));
  const encPublicKey = await exportRawPublicKey(enc.publicKey);
  const encSig = await signEncBinding(signWith, { room: '*', deviceId: id, enc: encPublicKey, encVersion: 1 });
  const self: ControlSelf = { id, publicKey, sign: signWith, encPrivateKey: enc.privateKey, encVersion: 1 };
  return { id, publicKey, encPublicKey, encSig, self, entry: { device: id, sign: publicKey, enc: encPublicKey, encVersion: 1 } satisfies ControlKeys,
    identityJson: async () => JSON.stringify({ id, publicKey, privateJwk: await crypto.subtle.exportKey('jwk', sign.privateKey), encPublicKey,
      encPrivateJwk: await crypto.subtle.exportKey('jwk', enc.privateKey), encVersion: 1, encSig }) };
}
type Keys = Awaited<ReturnType<typeof keys>>;

/** The control service on a real server, with `admitted` standing in for room admission. */
async function service() {
  let handle!: ReturnType<typeof browserHandler>, hub!: WebSocketHandler<ServiceSocketData>;
  const server = Bun.serve<ServiceSocketData>({
    hostname: '127.0.0.1', port: 0,
    fetch: (req, srv) => handle(req, '127.0.0.1', (r, data) => srv.upgrade(r, { data })),
    websocket: { open: ws => hub.open!(ws), message: (ws, m) => hub.message!(ws, m), close: (ws, code, reason) => hub.close?.(ws, code, reason) },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const lobby = new BrowserLobby(':memory:', { origin });
  const admitted = new Set<string>();
  const control = new ControlService({ lobby: { verifySignedCommand: (s, a) => lobby.verifySignedCommand(s, a), participantDevice: id => admitted.has(id) }, heartbeatMs: 60_000 });
  hub = serviceWebsocket(undefined, control);
  handle = browserHandler(lobby, origin, '.', { control });
  cleanups.push(() => { control.close(); server.stop(true); lobby.close(); });
  return { origin, url: `ws://127.0.0.1:${server.port}/api/control/v1`, admitted, control };
}

/** A machine: its person folder with an identity, and its control socket with a fake turn runner and listing. */
async function machine(origin: string, admitted: Set<string>, options: { runTurn?: (input: any, deps: any) => Promise<TurnResult>; turns?: any; pollMs?: number; name?: string; off?: boolean } = {}) {
  const dir = testDirectory('control-socket'); cleanups.push(dir.cleanup);
  const home = join(dir.path, 'person'); mkdirSync(home, { recursive: true });
  // The person turned remote control on in the app, unless the test is about it being off (a new install's default).
  if (!options.off) setRemoteSwitch(home, true);
  const me = await keys();
  writeFileSync(join(home, PERSON_IDENTITY), await me.identityJson());
  admitted.add(me.id);
  const logs: string[] = [], turns: unknown[] = [];
  const runTurn = options.runTurn ?? (async (input: any, deps: any): Promise<TurnResult> => {
    turns.push(input);
    deps.onRunning?.('11111111-1111-4111-8111-111111111111');
    return { state: 'done', turnId: '11111111-1111-4111-8111-111111111111', sessionId: input.sessionId, reply: `Echo: ${input.text}`, truncated: false };
  });
  const make = () => new MachineControl({
    home, log: line => logs.push(line), backoff: fast, pollMs: options.pollMs ?? 50, machine: { name: options.name ?? 'Synthetic machine', platform: 'test' }, service: () => origin,
    scan: async () => [{ harness: 'claude', label: 'Claude Code', detected: true, sessionsAvailable: true }],
    remote: { home, locks: join(dir.path, 'locks'), machine: {} as never, scanner: { sessions: async harness => ({ harness, sessionsAvailable: true, sessions: [{ id: 's1', title: 'Synthetic session', folder: 'project', lastActiveAt: null }], truncated: false }) } },
    runTurn, ...(options.turns ? { turns: options.turns } : {}),
  });
  const m = { home, me, control: make(), logs, turns,
    /** The daemon starting again: a new socket on the same person folder. */
    restart: async () => { m.control.stop(); m.control = make(); cleanups.push(() => m.control.stop()); await m.control.start(); } };
  cleanups.push(() => m.control.stop());
  await m.control.start();
  return m;
}

/**
 * A browser as the web app will be: its control client, linking the machines it knows and, while it enrols, every
 * machine offered to it; a frame from an unknown machine is opened as an enrolment answer.
 */
async function browser(origin: string, url: string, admitted: Set<string>) {
  const me = await keys();
  admitted.add(me.id);
  const machines = new Map<string, EnrolledMachine>(), replies: any[] = [];
  let enrolling: Uint8Array | undefined, offered: string[] = [];
  const client = new ControlClient({
    url, origin, self: me.self, backoff: fast,
    links: () => [...new Set([...machines.keys(), ...(enrolling ? offered : [])])],
    keysOf: device => { const m = machines.get(device); return m && { device: m.device, sign: m.sign, enc: m.enc, encVersion: m.encVersion }; },
    domain: peer => controlRoom(peer),
    onPacket: (_from, packet) => replies.push(packet),
    onPeers: (_peers, offers) => { if (enrolling && offers.some(o => !offered.includes(o))) { offered = [...new Set([...offered, ...offers])]; client.relink(); } },
    onUnknown: envelope => { if (enrolling) void openEnrolled(envelope, me.self, enrolling).then(m => { machines.set(m.device, m); enrolling = undefined; offered = []; client.relink(); }).catch(() => {}); },
  });
  cleanups.push(() => client.stop());
  client.start();
  await until(() => client.state === 'ready');
  /**
   * The fields of this browser's enrolment link and its secret; the app's window then shows its `code`, which the person
   * types here, and `words` are what this browser shows for it.
   */
  const startEnrolment = async (code = appCode()) => {
    enrolling = newSecret();
    const fields = { origin, name: 'Laptop browser', device: me.id, sign: me.publicKey, enc: me.encPublicKey, encVersion: 1, encSig: me.encSig, secret: enrolling };
    return { fields, link: controlLink(fields), code, words: await controlWords(enrolling, fields, code), secret: encodeSecret(enrolling) };
  };
  const request = async (to: string, body: Record<string, unknown>, at = Date.now(), expiresAt = at + 60_000, id: string = crypto.randomUUID()) => {
    await client.send(to, { v: 1, t: 'request', id, at, expiresAt, ...body });
    return id;
  };
  const replyTo = async (id: string, done = (r: any) => true) => { expect(await until(() => replies.some(r => r.id === id && done(r)))).toBe(true); return replies.filter(r => r.id === id); };
  return { me, client, machines, replies, startEnrolment, request, replyTo };
}

async function enrolled(trusted = true, options: Parameters<typeof machine>[2] = {}) {
  const s = await service();
  const m = await machine(s.origin, s.admitted, options);
  const b = await browser(s.origin, s.url, s.admitted);
  const { fields, code, words, secret } = await b.startEnrolment();
  await m.control.enrol({ ...fields, secret, code, words, trusted });
  expect(await until(() => b.machines.has(m.me.id))).toBe(true);
  return { s, m, b };
}

test('enrolment: the person types the browser\'s words, the machine answers with its keys under the link\'s secret, and the two then talk', async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  // No controller yet: the machine isn't on the service.
  expect(m.control.status()).toMatchObject({ device: m.me.id, connections: [], enrolling: 0 });
  const b = await browser(s.origin, s.url, s.admitted);
  const { fields, link, code, words, secret } = await b.startEnrolment();
  expect(link).toStartWith('meshrooms://control?v=2&');
  expect(words.split(' ')).toHaveLength(5);
  // Other words, or none, or no code, add nothing.
  await expect(m.control.enrol({ ...fields, secret, code, words: 'not the words' })).rejects.toMatchObject({ status: 400 });
  await expect(m.control.enrol({ ...fields, secret: 'short', code, words })).rejects.toMatchObject({ status: 400 });
  await expect(m.control.enrol({ ...fields, secret, words })).rejects.toMatchObject({ status: 400 });
  await expect(m.control.enrol({ ...fields, secret, code: 'not a code', words })).rejects.toMatchObject({ status: 400 });
  expect(readControllers(m.home)).toEqual([]);
  // Typed with other case and spacing, as a person might.
  const answer = await m.control.enrol({ ...fields, secret, code, words: `  ${words.toUpperCase().replace(/ /g, ',  ')} `, trusted: true }) as any;
  expect(answer).toMatchObject({ controller: { device: b.me.id, name: 'Laptop browser', origin: s.origin }, machine: { device: m.me.id } });
  expect(readPolicy(m.home).trusted).toEqual([b.me.id]);
  expect(await until(() => b.machines.has(m.me.id))).toBe(true);
  expect(b.machines.get(m.me.id)).toMatchObject({ device: m.me.id, sign: m.me.publicKey, enc: m.me.encPublicKey, name: 'Synthetic machine', platform: 'test' });
  // The first request ends the enrolment, and its answer comes back.
  const id = await b.request(m.me.id, { op: 'hello' });
  const [hello] = await b.replyTo(id);
  expect(hello).toMatchObject({ t: 'reply', ok: true, machine: { name: 'Synthetic machine' }, harnesses: [{ harness: 'claude', detected: true }], capabilities: ['sessions', 'prompt', 'cancel'],
    policy: { enabled: false, harnesses: [] }, trusted: true });
  expect(m.control.status()).toMatchObject({ connections: [{ origin: s.origin, state: 'ready', peers: [{ device: b.me.id, online: true }] }], enrolling: 0 });
});

test('a browser trusts an enrolment answer only from the machine whose key signed it and that holds the link\'s secret', async () => {
  const b = await keys(), machineKeys = await keys(), stranger = await keys();
  const secret = newSecret();
  const machineInfo = { device: machineKeys.id, sign: machineKeys.publicKey, enc: machineKeys.encPublicKey, encVersion: 1, encSig: machineKeys.encSig, name: 'Machine', platform: 'test' };
  const seal = (from: Keys, packet: unknown) => encryptRelayEnvelope(packet, { room: controlRoom(from.id), from: from.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 1, lane: 'primary',
    recipients: [{ id: b.id, enc: b.encPublicKey, encVersion: 1 } as RosterEntry], sign: from.self.sign });
  const good = await seal(machineKeys, { v: 1, t: 'enrolled', machine: machineInfo, mac: await enrolMac(secret, b.id, machineInfo) });
  expect(await openEnrolled(good, b.self, secret)).toMatchObject({ device: machineKeys.id, name: 'Machine' });
  // Another secret, a MAC for another browser, a stranger claiming the machine's keys, keys that aren't its own.
  await expect(openEnrolled(good, b.self, newSecret())).rejects.toThrow(/secret/);
  await expect(openEnrolled(await seal(machineKeys, { v: 1, t: 'enrolled', machine: machineInfo, mac: await enrolMac(secret, stranger.id, machineInfo) }), b.self, secret)).rejects.toThrow(/secret/);
  await expect(openEnrolled(await seal(stranger, { v: 1, t: 'enrolled', machine: machineInfo, mac: await enrolMac(secret, b.id, machineInfo) }), b.self, secret)).rejects.toThrow(/signature/);
  const theirs = { ...machineInfo, device: stranger.id, sign: stranger.publicKey };
  await expect(openEnrolled(await seal(stranger, { v: 1, t: 'enrolled', machine: theirs, mac: await enrolMac(secret, b.id, theirs) }), b.self, secret)).rejects.toThrow(/bound/);
  // A tampered envelope.
  await expect(openEnrolled({ ...good, ct: good.ct.slice(0, -4) + 'AAAA' } as RelayEnvelope, b.self, secret)).rejects.toThrow(/authentication or decryption failed/);
});

test('requests: sessions and prompts only while remote control is on, running then the result, and a cancel only of the browser\'s own turns', async () => {
  const { m, b } = await enrolled();
  const sessions = async () => (await b.replyTo(await b.request(m.me.id, { op: 'sessions', harness: 'claude' })))[0];
  expect(await sessions()).toMatchObject({ ok: false, code: 'disabled' });
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [b.me.id] }));
  expect(await sessions()).toMatchObject({ ok: true, harness: 'claude', sessions: [{ id: 's1', title: 'Synthetic session' }], truncated: false });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'sessions', harness: 'codex' })))[0]).toMatchObject({ ok: false, code: 'not-allowed' });
  const prompt = await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'Synthetic prompt' });
  const answers = await b.replyTo(prompt, r => r.state === 'done');
  expect(answers.map(r => r.state)).toEqual(['running', 'done']);
  expect(answers[1]).toMatchObject({ reply: 'Echo: Synthetic prompt', sessionId: 's1' });
  expect(m.turns).toEqual([{ requestId: prompt, controller: b.me.id, harness: 'claude', sessionId: 's1', text: 'Synthetic prompt' }]);
  expect((await b.replyTo(await b.request(m.me.id, { op: 'cancel', turnId: '22222222-2222-4222-8222-222222222222' })))[0]).toMatchObject({ ok: true, cancelled: false });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'launch-missiles' })))[0]).toMatchObject({ ok: false, code: 'unsupported' });
});

test('a request runs once, only within its time, and a browser the person didn\'t trust is told so before any prompt runs', async () => {
  const { m, b } = await enrolled(false);
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [] }));
  const untrusted = (await b.replyTo(await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'x' })))[0];
  expect(untrusted).toMatchObject({ state: 'failed', code: 'not-allowed', message: expect.stringMatching(/trusted/) });
  expect(m.turns).toEqual([]);
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [b.me.id] }));
  const now = Date.now();
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' }, now - 10_000, now - 5_000)))[0]).toMatchObject({ ok: false, code: 'expired' });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' }, now + 5 * 60_000, now + 5 * 60_000 + 1_000)))[0]).toMatchObject({ ok: false, code: 'invalid' });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' }, now, now + 10 * 60_000)))[0]).toMatchObject({ ok: false, code: 'invalid' });
  // The same request id twice (in two envelopes): it runs once, and is answered once.
  const id = crypto.randomUUID();
  await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'once' }, now, now + 60_000, id);
  await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'once' }, now, now + 60_000, id);
  await b.replyTo(id, r => r.state === 'done');
  await Bun.sleep(150);
  expect(m.turns).toHaveLength(1);
  expect(b.replies.filter(r => r.id === id && r.state === 'done')).toHaveLength(1);
});

test('a long reply travels in parts and arrives whole; malformed parts are dropped', async () => {
  const long = 'Lorem ipsum dolor sit amet, "quoted" and\nnew lines. '.repeat(4_000);
  const s = await service();
  const m = await machine(s.origin, s.admitted, { runTurn: async (input: any) => ({ state: 'done', turnId: crypto.randomUUID(), sessionId: input.sessionId, reply: long, truncated: false }) });
  const b = await browser(s.origin, s.url, s.admitted);
  const { fields, code, words, secret } = await b.startEnrolment();
  await m.control.enrol({ ...fields, secret, code, words, trusted: true });
  expect(await until(() => b.machines.has(m.me.id))).toBe(true);
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [b.me.id] }));
  expect(JSON.stringify({ reply: long }).length).toBeGreaterThan(10 * CONTROL_SINGLE_BYTES);
  const [answer] = await b.replyTo(await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'long' }), r => r.state === 'done');
  expect(answer.reply).toBe(long);

  // Two plain clients: parts that don't add up are dropped, never delivered.
  const x = await keys(), y = await keys();
  s.admitted.add(x.id); s.admitted.add(y.id);
  const drops: string[] = [], got: unknown[] = [];
  const make = (me: Keys, other: Keys, sink?: { drops: string[]; got: unknown[] }) => {
    const c = new ControlClient({ url: s.url, origin: s.origin, self: me.self, backoff: fast, links: () => [other.id], keysOf: d => d === other.id ? other.entry : undefined,
      domain: () => controlRoom(y.id), onPacket: (_f, p) => sink?.got.push(p), onDrop: why => sink?.drops.push(why) });
    cleanups.push(() => c.stop()); c.start(); return c;
  };
  const sender = make(x, y), receiver = make(y, x, { drops, got });
  await until(() => sender.state === 'ready' && receiver.state === 'ready' && sender.peers.peers.some(p => p.online));
  const msg = crypto.randomUUID();
  await sender.send(y.id, { v: 1, t: 'part', msg, i: 0, n: 1, data: 'AAAA' });
  await sender.send(y.id, { v: 1, t: 'part', msg, i: 5, n: 2, data: 'AAAA' });
  await sender.send(y.id, { v: 1, t: 'part', msg, i: 0, n: 500, data: 'AAAA' });
  await sender.send(y.id, { v: 1, t: 'part', msg: 'not-a-uuid', i: 0, n: 2, data: 'AAAA' });
  await sender.send(y.id, { v: 1, t: 'part', msg, i: 0, n: 2, data: btoa('{"t":"pa') });
  await sender.send(y.id, { v: 1, t: 'part', msg, i: 1, n: 2, data: btoa('rt"}') });
  expect(await until(() => drops.length >= 5)).toBe(true);
  expect(drops.every(d => d === 'bad-part')).toBe(true);
  // At most four packets half sent at once from one sender.
  for (let k = 0; k < 5; k++) await sender.send(y.id, { v: 1, t: 'part', msg: crypto.randomUUID(), i: 0, n: 2, data: 'AAAA' });
  expect(await until(() => drops.includes('too-many-partial'))).toBe(true);
  expect(got).toEqual([]);
  // Too large for anyone to send.
  await expect(sender.send(y.id, { text: 'x'.repeat(800 * 1024) })).rejects.toBeInstanceOf(ControlSendError);
});

test('a controller removed on the machine is unlinked, and with none left the machine leaves the service', async () => {
  const { s, m, b } = await enrolled();
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' })))[0]).toMatchObject({ ok: true });
  removeController(m.home, b.me.id);
  // The browser no longer reaches it.
  expect(await until(() => m.control.status().connections.length === 0)).toBe(true);
  await expect(b.request(m.me.id, { op: 'hello' })).rejects.toMatchObject({ reason: expect.stringMatching(/not-linked|offline/) });
  expect(readControllers(m.home)).toEqual([]);
  // A machine that isn't a participant is refused by the service, and keeps trying later.
  const lone = await machine(s.origin, s.admitted);
  s.admitted.delete(lone.me.id);
  const other = await keys();
  writeFileSync(join(lone.home, CONTROLLERS_FILE), JSON.stringify({ version: 1, controllers: [{ device: other.id, sign: other.publicKey, enc: other.encPublicKey, encVersion: 1, encSig: other.encSig, name: 'Browser', origin: s.origin, addedAt: 1 }] }));
  expect(await until(() => lone.logs.some(line => /closed \(4003\)/.test(line)))).toBe(true);
  expect(lone.control.status().connections).toMatchObject([{ origin: s.origin }]);
});

test("the words bind the link and the app's code: another service, name, device, key or code gives other words, and the machine refuses them", async () => {
  const secret = newSecret(), a = await keys(), b = await keys(), code = appCode();
  const fields = { origin: 'https://rooms.example', name: 'Laptop browser', device: a.id, sign: a.publicKey };
  const words = await controlWords(secret, fields, code);
  for (const changed of [{ origin: 'https://elsewhere.example' }, { name: 'Laptop browser ' }, { device: b.id }, { sign: b.publicKey }])
    expect(await controlWords(secret, { ...fields, ...changed }, code)).not.toBe(words);
  expect(await controlWords(newSecret(), fields, code)).not.toBe(words);
  // The same link with another window's code: other words.
  let other = appCode();
  while (other === code) other = appCode();
  expect(await controlWords(secret, fields, other)).not.toBe(words);
  // The machine checks the words against the fields it is given: a link changed on its way is refused.
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  const br = await browser(s.origin, s.url, s.admitted);
  const start = await br.startEnrolment();
  await expect(m.control.enrol({ ...start.fields, name: 'Someone else', secret: start.secret, code: start.code, words: start.words })).rejects.toMatchObject({ status: 400 });
  await expect(m.control.enrol({ ...start.fields, origin: 'https://elsewhere.example', secret: start.secret, code: start.code, words: start.words })).rejects.toMatchObject({ status: 403 });
  expect(readControllers(m.home)).toEqual([]);
});

test("a page that made the link but never saw the app's code can't produce words the machine takes", async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  // The page: its own keys and secret, a link naming the service this machine uses, and words it computes itself.
  const page = await browser(s.origin, s.url, s.admitted);
  const minted = await page.startEnrolment();
  // The app's window opened and made its own code, which only the window shows.
  const shown = appCode();
  // Words the page shows without the code (none, or any it guesses): refused, nothing added.
  const guesses = ['', ...Array.from({ length: 20 }, appCode)].filter(guess => guess !== shown);
  for (const guess of guesses) {
    const words = await controlWords(minted.fields.secret, minted.fields, guess);
    await expect(m.control.enrol({ ...minted.fields, secret: minted.secret, code: shown, words })).rejects.toMatchObject({ status: 400 });
  }
  expect(readControllers(m.home)).toEqual([]);
  // Only with the code the window showed, copied by the person into the page, do the words match.
  const words = await controlWords(minted.fields.secret, minted.fields, shown);
  await m.control.enrol({ ...minted.fields, secret: minted.secret, code: shown, words });
  expect(readControllers(m.home).map(c => c.device)).toEqual([page.me.id]);
});

test('a code from an earlier window does not finish a later enrolment, and words typed for one window fail in the next', async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  const br = await browser(s.origin, s.url, s.admitted);
  // The first window's code and the words for it; the window closed, a new link opened a new window with a new code.
  const first = await br.startEnrolment();
  let later = appCode();
  while (later === first.code) later = appCode();
  await expect(m.control.enrol({ ...first.fields, secret: first.secret, code: later, words: first.words })).rejects.toMatchObject({ status: 400 });
  // A new link (new secret) with the old window's code and words: refused too.
  const second = await br.startEnrolment(first.code);
  await expect(m.control.enrol({ ...second.fields, secret: second.secret, code: later, words: first.words })).rejects.toMatchObject({ status: 400 });
  await expect(m.control.enrol({ ...second.fields, secret: second.secret, code: later, words: second.words })).rejects.toMatchObject({ status: 400 });
  expect(readControllers(m.home)).toEqual([]);
  // The second link, with the code its own window shows and the words for it: let in.
  const words = await controlWords(second.fields.secret, second.fields, later);
  await m.control.enrol({ ...second.fields, secret: second.secret, code: later, words });
  expect(readControllers(m.home).map(c => c.device)).toEqual([br.me.id]);
});

test("a link naming a room service this person doesn't use is refused, even with the right words", async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  const br = await browser(s.origin, s.url, s.admitted);
  const start = await br.startEnrolment();
  for (const origin of ['https://evil.example', 'https://meshrooms.ai.evil.example', 'https://meshrooms.ai:8443', 'http://127.0.0.2:1']) {
    const fields = { ...start.fields, origin };
    const words = await controlWords(start.fields.secret, fields, start.code);
    await expect(m.control.enrol({ ...fields, secret: start.secret, code: start.code, words })).rejects.toMatchObject({ status: 403 });
  }
  expect(readControllers(m.home)).toEqual([]);
  expect(m.control.status().connections).toEqual([]);
});

test("enrolment refuses bad input, never replaces a policy it can't read, and a second enrolment can take trust back", async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  const br = await browser(s.origin, s.url, s.admitted);
  const start = await br.startEnrolment();
  const enrol = (extra: Record<string, unknown>) => m.control.enrol({ ...start.fields, secret: start.secret, code: start.code, words: start.words, ...extra });
  await expect(enrol({ sign: 'not a key' })).rejects.toMatchObject({ status: 400 });
  await expect(enrol({ trusted: 'yes' })).rejects.toMatchObject({ status: 400 });
  writeFileSync(join(m.home, POLICY_FILE), 'not json');
  await expect(enrol({ trusted: true })).rejects.toMatchObject({ status: 409 });
  expect(readControllers(m.home)).toEqual([]);
  expect(readFileSync(join(m.home, POLICY_FILE), 'utf8')).toBe('not json');
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [] }));
  await enrol({ trusted: true });
  expect(readPolicy(m.home)).toEqual({ enabled: true, harnesses: ['claude'], trusted: [br.me.id] });
  await enrol({ trusted: false });
  expect(readPolicy(m.home)).toEqual({ enabled: true, harnesses: ['claude'], trusted: [] });
  // Without trusted, trust is left as it is.
  await enrol({ trusted: true });
  await enrol({});
  expect(readPolicy(m.home).trusted).toEqual([br.me.id]);
});

test("a cancel stops only the browser's own turn, and cancel and hello are answered while eight prompts run", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const started: string[] = [], cancelled: string[] = [];
  const list = [{ turnId: 'turn-mine', controller: '', requestId: '', harness: 'claude', sessionId: 's1', state: 'running', startedAt: '' },
    { turnId: 'turn-theirs', controller: 'f'.repeat(64), requestId: '', harness: 'claude', sessionId: 's1', state: 'running', startedAt: '' }];
  const turns = { running: () => list, cancel: (id: string) => { cancelled.push(id); return true; } };
  const { m, b } = await enrolled(true, { turns, runTurn: async (input: any) => { started.push(input.requestId); await gate; return { state: 'done', turnId: crypto.randomUUID(), sessionId: 's1', reply: 'ok', truncated: false }; } });
  list[0].controller = b.me.id;
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [b.me.id] }));
  for (let i = 0; i < 8; i++) await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: `p${i}` });
  expect(await until(() => started.length === 8)).toBe(true);
  expect((await b.replyTo(await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'ninth' })))[0]).toMatchObject({ ok: false, code: 'busy' });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' })))[0]).toMatchObject({ ok: true });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'cancel', turnId: 'turn-theirs' })))[0]).toMatchObject({ ok: true, cancelled: false });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'cancel', turnId: 'turn-mine' })))[0]).toMatchObject({ ok: true, cancelled: true });
  expect(cancelled).toEqual(['turn-mine']);
  release();
});

test('a controller removed on the machine is answered nothing at once, before the machine unlinks it', async () => {
  const { m, b } = await enrolled(true, { pollMs: 60_000 });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' })))[0]).toMatchObject({ ok: true });
  removeController(m.home, b.me.id);
  // The service still passes the frame (the machine hasn't relinked): the machine itself answers nothing.
  const id = await b.request(m.me.id, { op: 'hello' });
  await Bun.sleep(400);
  expect(b.replies.some(r => r.id === id)).toBe(false);
});

test("a request made before the machine's app started again is not run", async () => {
  const { m, b } = await enrolled();
  const before = Date.now();
  await Bun.sleep(20);
  await m.restart();
  expect(await until(() => b.client.peers.peers.some(p => p.device === m.me.id && p.online))).toBe(true);
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' }, before, before + 60_000)))[0]).toMatchObject({ ok: false, code: 'expired', message: expect.stringMatching(/started again/) });
  expect((await b.replyTo(await b.request(m.me.id, { op: 'hello' })))[0]).toMatchObject({ ok: true });
});

test('a broken identity never breaks the control loop: it is reported, and nothing connects', async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  const other = await keys();
  const id = JSON.parse(await m.me.identityJson());
  writeFileSync(join(m.home, PERSON_IDENTITY), JSON.stringify({ ...id, privateJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad', d: 'bad' } }));
  writeFileSync(join(m.home, CONTROLLERS_FILE), JSON.stringify({ version: 1, controllers: [{ device: other.id, sign: other.publicKey, enc: other.encPublicKey, encVersion: 1, encSig: other.encSig, name: 'Browser', origin: s.origin, addedAt: 1 }] }));
  await m.restart();
  await Bun.sleep(200);
  expect(m.control.status()).toMatchObject({ device: null, problem: expect.stringMatching(/can't be read/), connections: [] });
  expect(m.logs.some(line => /can't be read/.test(line))).toBe(true);
});

test('the enrolment window\'s choice of harnesses turns remote control on with them, or off with none; a bad one leaves nothing', async () => {
  const s = await service();
  const m = await machine(s.origin, s.admitted);
  const br = await browser(s.origin, s.url, s.admitted);
  const start = await br.startEnrolment();
  const enrol = (extra: Record<string, unknown>) => m.control.enrol({ ...start.fields, secret: start.secret, code: start.code, words: start.words, ...extra });
  await expect(enrol({ harnesses: 'claude' })).rejects.toMatchObject({ status: 400 });
  await expect(enrol({ harnesses: ['exec'] })).rejects.toMatchObject({ status: 400 });
  // Refused after the controller was added: it is taken back out.
  expect(readControllers(m.home)).toEqual([]);
  await enrol({ trusted: true, harnesses: ['codex', 'claude'] });
  expect(readPolicy(m.home)).toEqual({ enabled: true, harnesses: ['claude', 'codex'], trusted: [br.me.id] });
  await enrol({ harnesses: [] });
  expect(readPolicy(m.home)).toEqual({ enabled: false, harnesses: [], trusted: [br.me.id] });
  // Trust left behind for a browser no longer enrolled doesn't fail an enrolment: it is dropped on the way.
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: false, harnesses: [], trusted: [br.me.id, 'e'.repeat(64)] }));
  await enrol({ trusted: true });
  expect(readPolicy(m.home)).toEqual({ enabled: false, harnesses: [], trusted: [br.me.id] });
  // A bad list for a browser already enrolled changes nothing: not its record, not the policy.
  const before = readFileSync(join(m.home, CONTROLLERS_FILE), 'utf8');
  await expect(enrol({ harnesses: ['exec'], trusted: false })).rejects.toMatchObject({ status: 400 });
  expect(readFileSync(join(m.home, CONTROLLERS_FILE), 'utf8')).toBe(before);
  expect(readPolicy(m.home)).toEqual({ enabled: false, harnesses: [], trusted: [br.me.id] });
});

// ---------------------------------------------------------------------------
// The controller's side: a desktop app that controls other computers
// ---------------------------------------------------------------------------

type Machine = Awaited<ReturnType<typeof machine>>;
/** The fields of a `meshrooms://control` link, as the other computer's app reads them. */
const linkFields = (url: string) => {
  const q = new URL(url.replace(/^meshrooms:\/\/control/, 'http://link/')).searchParams;
  return { origin: q.get('origin')!, name: q.get('name')!, device: q.get('device')!, sign: q.get('sign')!, enc: q.get('enc')!, encVersion: Number(q.get('encVersion')), encSig: q.get('encSig')!, secret: q.get('secret')! };
};
/** One computer enrols another as the person would: the link from `from`, `to`'s code typed at `from`, its words typed at `to`. */
async function controls(from: Machine, to: Machine, name: string) {
  const { url } = await from.control.machines.enrol({ name });
  const code = appCode(), { words } = await from.control.machines.words({ code });
  await to.control.enrol({ ...linkFields(url), code, words, trusted: true, harnesses: ['claude'] });
  expect(await until(() => from.control.machines.view().machines.some(m => m.device === to.me.id))).toBe(true);
}
const ask = async (from: Machine, to: string, body: Record<string, unknown>) => {
  const id = crypto.randomUUID(), at = Date.now();
  await from.control.machines.send({ to, packet: { v: 1, t: 'request', id, at, expiresAt: at + 60_000, ...body } });
  return id;
};
/** The replies `m` has kept for its page to request `id`. */
const heard = async (m: Machine, id: string, done: (r: any) => boolean = () => true) => {
  let found: any[] = [];
  expect(await until(() => { void m.control.machines.events(undefined).then(e => { found = e.packets.map(p => p.packet as any).filter(p => p.id === id); }); return found.some(done); })).toBe(true);
  return found;
};

test('a desktop app controls another computer over its own socket: it enrols it, asks, and keeps the answers for its page', async () => {
  const s = await service();
  const a = await machine(s.origin, s.admitted, { name: 'Laptop' }), b = await machine(s.origin, s.admitted, { name: 'Office desktop' });
  // Nothing enrolled either way: neither is on the service.
  expect(a.control.machines.view()).toEqual({ enabled: true, origin: s.origin, state: 'closed', peers: [], machines: [], offers: [] });
  expect(a.control.status().connections).toEqual([]);
  await expect(a.control.machines.enrol({ name: '   ' })).rejects.toMatchObject({ status: 400 });

  // No words before there is an enrolment.
  await expect(a.control.machines.words({ code: appCode() })).rejects.toMatchObject({ status: 409 });
  const { url, origin, expiresAt } = await a.control.machines.enrol({ name: 'Laptop app' });
  const fields = linkFields(url);
  expect(origin).toBe(s.origin);
  expect(fields).toMatchObject({ origin: s.origin, name: 'Laptop app', device: a.me.id, sign: a.me.publicKey, enc: a.me.encPublicKey, encVersion: 1, encSig: a.me.encSig });
  // The other computer's window shows its code; typed here, it gives the words to type there. A typo is caught here.
  const code = appCode();
  await expect(a.control.machines.words({ code: 'not the code' })).rejects.toMatchObject({ status: 400, code: 'control-enrol-code' });
  const { words } = await a.control.machines.words({ code: `  ${code.toUpperCase()} ` });
  expect(words.split(' ')).toHaveLength(5);
  expect(controlCode(code)).toBe(code);
  expect(a.control.machines.view()).toMatchObject({ enrolling: { expiresAt }, machines: [] });
  // Enrolling puts it on the service, where the other computer's offer will find it.
  expect(await until(() => a.control.machines.view().state === 'ready')).toBe(true);
  // At the other computer, the person types the words; it answers with its keys under the link's secret.
  await b.control.enrol({ ...fields, code, words, trusted: true, harnesses: ['claude'] });
  expect(await until(() => a.control.machines.view().machines.length === 1)).toBe(true);
  const view = a.control.machines.view();
  expect(view).toMatchObject({ state: 'ready', machines: [{ device: b.me.id, name: 'Office desktop', platform: 'test' }], offers: [] });
  expect(view.enrolling).toBeUndefined();
  // The keys stay with the device: the file has them, the page's picture none.
  expect(readMachines(a.home)).toMatchObject([{ device: b.me.id, sign: b.me.publicKey, enc: b.me.encPublicKey, origin: s.origin }]);
  expect(JSON.stringify(view)).not.toContain(b.me.publicKey);
  expect(JSON.stringify(view)).not.toContain(b.me.encPublicKey);
  expect(await until(() => a.control.machines.view().peers.some(p => p.device === b.me.id && p.online))).toBe(true);

  // A page that waits hears a reply as it comes.
  const before = await a.control.machines.events(undefined);
  const waiting = a.control.machines.events(before.cursor, 5_000);
  const helloId = await ask(a, b.me.id, { op: 'hello' });
  expect((await waiting).cursor).not.toBe(before.cursor);
  const [hello] = await heard(a, helloId);
  expect(hello).toMatchObject({ t: 'reply', ok: true, machine: { name: 'Office desktop' }, policy: { enabled: true, harnesses: ['claude'] }, trusted: true });
  // A prompt runs there as this device's, and both of its answers come back in order.
  const promptId = await ask(a, b.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'Are the tests green?' });
  const turn = await heard(a, promptId, r => r.state === 'done');
  expect(turn.map(r => r.state)).toEqual(['running', 'done']);
  expect(turn[1]).toMatchObject({ reply: 'Echo: Are the tests green?', sessionId: 's1' });
  expect(b.turns).toMatchObject([{ controller: a.me.id, harness: 'claude', sessionId: 's1', text: 'Are the tests green?' }]);
  // Read once, a cursor gives only what came after it; another daemon's cursor reads everything again.
  const now = await a.control.machines.events(undefined);
  expect((await a.control.machines.events(now.cursor)).packets).toEqual([]);
  expect(await a.control.machines.events('other.0.0')).toMatchObject({ reset: true, packets: now.packets });

  // The page may only make a controller's requests, and only to a machine on the list.
  const packet = { v: 1, t: 'request', id: crypto.randomUUID(), at: Date.now(), expiresAt: Date.now() + 60_000, op: 'hello' };
  await expect(a.control.machines.send({ to: 'f'.repeat(64), packet })).rejects.toMatchObject({ status: 404, code: 'control-unknown-recipient' });
  await expect(a.control.machines.send({ to: b.me.id, packet: { ...packet, t: 'enrolled' } })).rejects.toMatchObject({ status: 400 });
  await expect(a.control.machines.send({ to: b.me.id, packet: { ...packet, op: 'enrol' } })).rejects.toMatchObject({ status: 400 });
  // The other computer never asked to control this one: a request from it is not run.
  expect(a.turns).toEqual([]);

  // After the daemon starts again the machine is still there, from the file alone.
  await a.restart();
  expect(await until(() => a.control.machines.view().state === 'ready' && a.control.machines.view().peers.some(p => p.online))).toBe(true);
  const [again] = await heard(a, await ask(a, b.me.id, { op: 'hello' }));
  expect(again).toMatchObject({ ok: true });
  // Removed: nothing more is sent to it, and with nothing left to control the socket closes.
  expect(await a.control.machines.remove(b.me.id)).toEqual({ removed: true });
  expect(await a.control.machines.remove(b.me.id)).toEqual({ removed: false });
  await expect(ask(a, b.me.id, { op: 'hello' })).rejects.toMatchObject({ status: 404 });
  expect(a.control.machines.view()).toMatchObject({ state: 'closed', machines: [] });
  expect(a.control.status().connections).toEqual([]);
});

test('two desktop apps control each other on one socket each, and a browser still controls either', async () => {
  const s = await service();
  const a = await machine(s.origin, s.admitted, { name: 'Laptop' }), b = await machine(s.origin, s.admitted, { name: 'Office desktop' });
  await controls(a, b, 'Laptop app');
  await controls(b, a, 'Office app');
  const web = await browser(s.origin, s.url, s.admitted);
  const enrolment = await web.startEnrolment();
  await a.control.enrol({ ...enrolment.fields, secret: enrolment.secret, code: enrolment.code, words: enrolment.words, trusted: true });
  expect(await until(() => web.machines.has(a.me.id))).toBe(true);

  // Each prompt runs on the computer it names, as the device that sent it.
  const toB = await ask(a, b.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'for the office desktop' });
  const toA = await ask(b, a.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'for the laptop' });
  expect((await heard(a, toB, r => r.state === 'done')).at(-1)).toMatchObject({ reply: 'Echo: for the office desktop' });
  expect((await heard(b, toA, r => r.state === 'done')).at(-1)).toMatchObject({ reply: 'Echo: for the laptop' });
  expect(b.turns).toMatchObject([{ controller: a.me.id, text: 'for the office desktop' }]);
  expect(a.turns).toMatchObject([{ controller: b.me.id, text: 'for the laptop' }]);
  // A reply is never taken for a request, nor a request for a reply: each side's page got only its own answers.
  expect((await a.control.machines.events(undefined)).packets.every(p => p.from === b.me.id && (p.packet as any).t === 'reply')).toBe(true);

  // The browser's request to the laptop is answered as before, in the laptop's own domain.
  const [hello] = await web.replyTo(await web.request(a.me.id, { op: 'hello' }));
  expect(hello).toMatchObject({ ok: true, machine: { name: 'Laptop' } });
  // The laptop removes the office desktop from what it controls; the office desktop still controls the laptop.
  await a.control.machines.remove(b.me.id);
  const [still] = await heard(b, await ask(b, a.me.id, { op: 'hello' }));
  expect(still).toMatchObject({ ok: true, machine: { name: 'Laptop' } });
  expect(JSON.parse(readFileSync(join(a.home, MACHINES_FILE), 'utf8'))).toEqual({ version: 1, machines: [] });
});

test('while remote control is off the machine is on no service, refuses enrolment before checking anything, and runs nothing', async () => {
  const s = await service();
  // A new install: nothing enrolled, so off until the person turns it on in the app.
  const m = await machine(s.origin, s.admitted, { off: true });
  expect(readRemoteSwitch(m.home)).toMatchObject({ enabled: false, by: 'install' });
  const b = await browser(s.origin, s.url, s.admitted);
  const { fields, code, words, secret } = await b.startEnrolment();
  // The right words and code, from a service this computer uses: refused all the same, and nothing is kept.
  await expect(m.control.enrol({ ...fields, secret, code, words, harnesses: ['claude'] })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^Remote control is off on this computer\./) });
  expect(readControllers(m.home)).toEqual([]);
  expect(readPolicy(m.home)).toMatchObject({ enabled: false, harnesses: [] });
  expect(m.control.status()).toMatchObject({ enabled: false, connections: [], enrolling: 0 });
  // A controllers file written by hand doesn't put it on the service either.
  writeFileSync(join(m.home, CONTROLLERS_FILE), JSON.stringify({ version: 1, controllers: [{ device: b.me.id, sign: b.me.publicKey, enc: b.me.encPublicKey, encVersion: 1, encSig: b.me.encSig, name: 'Laptop browser', origin: s.origin, addedAt: 1 }] }));
  await m.control.refresh();
  await Bun.sleep(200);
  expect(m.control.status()).toMatchObject({ enabled: false, connections: [] });
  // The person turns it on in the app: the same enrolment now goes through.
  setRemoteSwitch(m.home, true);
  await m.control.enrol({ ...fields, secret, code, words });
  expect(await until(() => b.machines.has(m.me.id))).toBe(true);
  expect(m.control.status()).toMatchObject({ enabled: true });
});

test('turning remote control off closes the socket, ends the enrolments waiting, and a request that still arrives runs nothing', async () => {
  const s = await service();
  // A slow poll: only what the test asks for reads the switch again.
  const m = await machine(s.origin, s.admitted, { pollMs: 60_000 });
  writeFileSync(join(m.home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [] }));
  const b = await browser(s.origin, s.url, s.admitted);
  const first = await b.startEnrolment();
  await m.control.enrol({ ...first.fields, secret: first.secret, code: first.code, words: first.words, trusted: true });
  expect(await until(() => b.machines.has(m.me.id))).toBe(true);
  // A second browser let in, whose answer still waits (it isn't online yet).
  const c = await keys();
  const pendingSecret = newSecret(), pendingCode = appCode();
  const pending = { origin: s.origin, name: 'Phone browser', device: c.id, sign: c.publicKey, enc: c.encPublicKey, encVersion: 1, encSig: c.encSig };
  await m.control.enrol({ ...pending, secret: encodeSecret(pendingSecret), code: pendingCode, words: await controlWords(pendingSecret, pending, pendingCode) });
  // Neither has spoken yet, so both enrolments wait.
  expect(m.control.status()).toMatchObject({ enabled: true, enrolling: 2, connections: [{ origin: s.origin }] });
  // Off on disk, not yet seen by the socket: a request that arrives now is answered nothing and runs nothing.
  writeFileSync(join(m.home, SWITCH_FILE), JSON.stringify({ version: 1, enabled: false, by: 'app', changedAt: 1 }));
  const asked = await b.request(m.me.id, { op: 'prompt', harness: 'claude', sessionId: 's1', text: 'Synthetic prompt' });
  await Bun.sleep(300);
  expect(b.replies.filter(r => r.id === asked)).toEqual([]);
  expect(m.turns).toEqual([]);
  // The socket reads it (the route makes it at once): no connection, no enrolment waiting, nothing to send to.
  await m.control.refresh();
  expect(m.control.status()).toMatchObject({ enabled: false, connections: [], enrolling: 0 });
  await expect(m.control.enrol({ ...pending, secret: encodeSecret(newSecret()), code: pendingCode, words: 'any words at all here' })).rejects.toMatchObject({ status: 409 });
  // The controllers stay listed, to be removed in the app; they reach nothing until it is on again.
  expect(readControllers(m.home).map(x => x.device).sort()).toEqual([b.me.id, c.id].sort());
});

test("this computer's control of others is off with the switch too: no enrolment, no request, and turning it off ends one under way", async () => {
  const s = await service();
  const a = await machine(s.origin, s.admitted, { off: true });
  await expect(a.control.machines.enrol({ name: 'Laptop app' })).rejects.toMatchObject({ status: 409, code: 'control-disabled' });
  await expect(a.control.machines.words({ code: appCode() })).rejects.toMatchObject({ status: 409, code: 'control-disabled' });
  const packet = { v: 1, t: 'request', id: crypto.randomUUID(), at: Date.now(), expiresAt: Date.now() + 60_000, op: 'hello' };
  await expect(a.control.machines.send({ to: 'f'.repeat(64), packet })).rejects.toMatchObject({ status: 409, code: 'control-disabled' });
  expect(a.control.machines.view()).toMatchObject({ enabled: false, state: 'closed' });
  setRemoteSwitch(a.home, true);
  const { expiresAt } = await a.control.machines.enrol({ name: 'Laptop app' });
  expect(a.control.machines.view()).toMatchObject({ enabled: true, enrolling: { expiresAt } });
  expect(await until(() => a.control.status().connections.length === 1)).toBe(true);
  setRemoteSwitch(a.home, false);
  await a.control.refresh();
  expect(a.control.machines.view()).toMatchObject({ enabled: false, state: 'closed' });
  expect(a.control.machines.view().enrolling).toBeUndefined();
  expect(a.control.status()).toMatchObject({ connections: [] });
});

test('Slice 2 control socket: remote Devices Hermes bind always routes through target machine Approvals and respects policy + trust', async () => {
  const { approvalsView, createIdentity, decideApproval, identityHome, markIdentityRoom, readApprovals } = await import('./agents');
  const { authorizeBinding, disableBinding } = await import('./agent-daemon');
  const { BrowserAgent, RUNNER_ALIVE } = await import('./browser-agent');
  const { saveHarnessPreference } = await import('./harness-apps');
  const { personAgent, recordPersonRoom } = await import('./person');
  const { WATCH_STATE } = await import('./agent-watch');

  const s = await service();
  const dir = testDirectory('control-hermes-bind'); cleanups.push(dir.cleanup);
  const home = join(dir.path, 'person'); mkdirSync(home, { recursive: true });
  setRemoteSwitch(home, true);
  const me = await keys();
  writeFileSync(join(home, PERSON_IDENTITY), await me.identityJson());
  s.admitted.add(me.id);

  // Set up one admitted personal room + one Hermes identity operated by this person.
  const roomId = crypto.randomUUID(), personMemberId = crypto.randomUUID(), agentMemberId = crypto.randomUUID();
  recordPersonRoom({ origin: s.origin, roomId, kind: 'person', joinedAt: Date.now() }, home);
  const person = personAgent(roomId, home, s.origin);
  writeFileSync(join(person.dir, 'room.json'), JSON.stringify({ origin: s.origin, roomId }));
  writeFileSync(join(person.dir, 'members.json'), JSON.stringify({
    roomId, title: 'Hermes Ops', memberId: personMemberId,
    members: [
      { id: personMemberId, name: 'Operator', role: 'human' },
      { id: agentMemberId, name: 'HermesRemote', role: 'agent', operatorId: personMemberId },
    ],
  }));
  const identity = await createIdentity({ name: 'HermesRemote', harness: 'hermes' }, home);
  markIdentityRoom(home, identity.id, roomId);
  const agentRoomDir = join(identityHome(home, identity.id), 'browser-agents', roomId);
  writeFileSync(join(agentRoomDir, 'room.json'), JSON.stringify({ origin: s.origin, roomId }));
  writeFileSync(join(agentRoomDir, 'members.json'), JSON.stringify({
    roomId, title: 'Hermes Ops', memberId: agentMemberId,
    members: [
      { id: personMemberId, name: 'Operator', role: 'human' },
      { id: agentMemberId, name: 'HermesRemote', role: 'agent', operatorId: personMemberId },
    ],
  }));
  saveHarnessPreference(home, 'hermes', { enabled: true });

  const hermesSessionId = '20261228_061000_ef34ab';
  const bindCalls: Record<string, string>[] = [], bootstrapCalls: unknown[] = [];
  const deps: import('./agents').AgentDeps = {
    connect: async () => ({ state: 'connected' }),
    bootstrap: async (_agent, input) => { bootstrapCalls.push(input); return '20261228_061500_new001'; },
    bind: async (agent, values) => {
      bindCalls.push(values);
      const cfg = { roomId: agent.roomId, harness: values['--harness'], session: values['--session'], cwd: values['--cwd'] ?? agent.dir, generation: crypto.randomUUID(), enabled: true };
      authorizeBinding(agent.dir, cfg);
      writeFileSync(join(agent.dir, 'watch.json'), JSON.stringify(cfg));
      return { pid: null };
    },
    unbind: async agent => { disableBinding(agent.dir); return { stopped: true, wakes: 'off' }; },
    sessionFolder: () => undefined,
  };
  const scanner = {
    scan: async () => [{ harness: 'hermes' as const, label: 'Hermes', detected: true, sessionsAvailable: true }],
    sessions: async () => ({
      harness: 'hermes' as const, sessionsAvailable: true, truncated: false,
      sessions: [{ id: hermesSessionId, title: 'Existing Hermes thread', folder: 'ops', lastActiveAt: null }],
    }),
  };

  const control = new MachineControl({
    home, log: () => {}, backoff: fast, pollMs: 50, machine: { name: 'Mac Mini', platform: 'darwin' }, service: () => s.origin,
    scan: scanner.scan,
    remote: { home, locks: join(dir.path, 'locks'), machine: {} as never, scanner },
    agents: { deps, scanner },
  });
  cleanups.push(() => control.stop());
  await control.start();

  const b = await browser(s.origin, s.url, s.admitted);
  const { fields, code, words, secret } = await b.startEnrolment();
  await control.enrol({ ...fields, secret, code, words, trusted: false });
  expect(await until(() => b.machines.has(me.id))).toBe(true);

  // hello advertises hermes-bind when agents services are wired.
  const [hello] = await b.replyTo(await b.request(me.id, { op: 'hello' }));
  expect(hello.capabilities).toContain('hermes-bind');

  // Refused while policy is disabled.
  expect((await b.replyTo(await b.request(me.id, { op: 'hermes-agents' })))[0]).toMatchObject({ ok: false, code: 'disabled' });

  // Refused while hermes is not allowed by policy.
  writeFileSync(join(home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['claude'], trusted: [b.me.id] }));
  expect((await b.replyTo(await b.request(me.id, { op: 'hermes-agents' })))[0]).toMatchObject({ ok: false, code: 'not-allowed' });

  // Refused when controller is untrusted even if hermes is enabled in policy.
  writeFileSync(join(home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['hermes'], trusted: [] }));
  expect((await b.replyTo(await b.request(me.id, { op: 'hermes-bind', roomId, identityId: identity.id, mode: 'new' })))[0]).toMatchObject({ ok: false, code: 'not-allowed' });
  expect(readApprovals(home)).toHaveLength(0);

  // Trusted + hermes allowed: hermes-agents lists admitted Hermes room agent.
  writeFileSync(join(home, POLICY_FILE), JSON.stringify({ enabled: true, harnesses: ['hermes'], trusted: [b.me.id] }));
  const [listed] = await b.replyTo(await b.request(me.id, { op: 'hermes-agents' }));
  expect(listed).toMatchObject({ ok: true, agents: [{ identityId: identity.id, roomId, name: 'HermesRemote', state: 'unbound', canBind: true }] });

  // Remote hermes-bind (default new room-only session) ALWAYS files a pending approval (zero silent bind!).
  const [bindNewRes] = await b.replyTo(await b.request(me.id, { op: 'hermes-bind', roomId, identityId: identity.id, mode: 'new' }));
  expect(bindNewRes).toMatchObject({ ok: true, approval: 'pending', mode: 'new', state: 'awaiting-approval' });
  expect(bootstrapCalls).toHaveLength(0);
  expect(bindCalls).toHaveLength(0);
  expect(readApprovals(home)).toHaveLength(1);

  // Native desktop approval executes bindNewSession.
  const [shown] = approvalsView(home);
  expect(shown).toMatchObject({ kind: 'bind-new', harness: 'hermes', identityId: identity.id, roomId });
  await decideApproval(shown.id, true, deps, home, shown.digest);
  expect(await until(() => bindCalls.length === 1)).toBe(true);
  expect(bootstrapCalls).toHaveLength(1);

  // Mark runner + watcher listening -> remote hermes-agents sees 'ready' and mention check works without leaking paths.
  writeFileSync(join(agentRoomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now() }));
  writeFileSync(join(agentRoomDir, WATCH_STATE), JSON.stringify({ wakes: [Date.now()], noProgress: 0, aliveAt: Date.now(), lastWake: Date.now(), lastResult: { at: Date.now(), durationMs: 300, exitCode: 0, progress: true, replied: true } }));
  new BrowserAgent(identityHome(home, identity.id), s.origin, roomId, { mkdir: false }).saveListenCursor({ after: 'seed', boardAfter: 0, decisionsAfter: 0 });

  const [readyList] = await b.replyTo(await b.request(me.id, { op: 'hermes-agents' }));
  expect(readyList.agents[0]).toMatchObject({ state: 'ready', bindingKind: 'new', canPause: true, canTurnOff: true });
  const [checked] = await b.replyTo(await b.request(me.id, { op: 'hermes-control', roomId, identityId: identity.id, action: 'check' }));
  expect(checked).toMatchObject({ ok: true, action: 'check', mention: { status: 'handled', lastExitCode: 0 } });
  expect(JSON.stringify(checked)).not.toContain(home);

  // Remote pause and off work cleanly.
  const [paused] = await b.replyTo(await b.request(me.id, { op: 'hermes-control', roomId, identityId: identity.id, action: 'pause' }));
  expect(paused.agent.state).toBe('paused');
  const [off] = await b.replyTo(await b.request(me.id, { op: 'hermes-control', roomId, identityId: identity.id, action: 'off' }));
  expect(off.agent.state).toBe('off');

  // Remote existing-session bind rejects unknown sessions and routes valid ones through Approvals.
  expect((await b.replyTo(await b.request(me.id, { op: 'hermes-bind', roomId, identityId: identity.id, mode: 'existing', sessionId: 'no-such-session' })))[0])
    .toMatchObject({ ok: false, code: 'unknown-session' });
  const [bindExistingRes] = await b.replyTo(await b.request(me.id, { op: 'hermes-bind', roomId, identityId: identity.id, mode: 'existing', sessionId: hermesSessionId }));
  expect(bindExistingRes).toMatchObject({ ok: true, approval: 'pending', mode: 'existing', state: 'awaiting-approval' });
  expect(readApprovals(home)).toMatchObject([{ kind: 'bind-existing', session: hermesSessionId }]);
});
