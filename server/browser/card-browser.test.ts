/**
 * Agent cards from the bridge to the page's data plane (#407): a card the real runner signed, taken in by the browser
 * engine (BrowserPeers over an in-memory IndexedDB and fake channels) live, through history sync and through a relay
 * envelope. The engine keeps the message exactly as signed, so it verifies again wherever it is served on; a copy
 * changed on the way is refused; and what the page lists comes from the shared validator.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserAgent, runBridge, sendBrowser } from '../browser-agent';
import { testDirectory } from '../test-directory';
import { messageCard } from '../../src/browser/card';
import { Resync } from '../../src/browser/pacer';
import { BrowserPeers } from '../../src/browser/peers';
import { verify } from '../../src/browser/protocol';
import { encryptRelayEnvelope, exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster } from '../../src/browser/relay-crypto';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { claimFence, identity, sign as localSign } from '../../src/browser/storage';
import { fakeStorage, installFakeIndexedDB } from '../../src/browser/test-indexeddb';

installFakeIndexedDB();
const local = await identity();
const cleanups: (() => unknown)[] = [];
beforeEach(() => { fakeStorage.records.clear(); fakeStorage.writes = 0; fakeStorage.failWith = undefined; });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID(), robinId = crypto.randomUUID();
const MARKER = 'CARD-HTML-MARKER-b20e';
const HTML = `<div class="ui-card"><p class="ui-label">Build 412</p><p class="ui-kpi">318</p><script>document.title = '${MARKER}'</script></div>\n`;
const FALLBACK = 'Build 412 passed: 318 tests, 0 failures.';
const waitFor = async (done: () => boolean, ms = 10_000) => { for (const end = Date.now() + ms; !done(); await Bun.sleep(20)) if (Date.now() > end) throw new Error('timed out'); };
const keyPair = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  return { id, publicKey };
};
type Packet = { body: Record<string, any>; signature: string };

/** Wren's bridge: its real runner on a room service that only answers status, as in bridge-card.test.ts. */
async function bridge() {
  const dir = testDirectory('card-browser');
  cleanups.push(dir.cleanup);
  const members = [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }];
  const agent = new BrowserAgent(dir.path, 'https://example.test', roomId);
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'https://example.test', roomId }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'open' }));
  const ask = crypto.randomUUID();
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{
    packet: { body: { kind: 'message', roomId, id: ask, deviceId: 'a'.repeat(64), memberId: alex, text: '@Wren how did the build go?', at: Date.now() }, signature: 'sig' },
    targets: [], receipts: [] }]));
  mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
  const state = { stop: false };
  agent.command = (async (action: string) => {
    if (action !== 'status') return {};
    if (state.stop) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
    return { memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open' } };
  }) as BrowserAgent['command'];
  // Its identity first: the runner makes one too, and the two must not race.
  const device = await agent.ensureIdentity();
  const running = runBridge(agent, () => {}, { pause: () => Bun.sleep(20) }).catch(error => error);
  cleanups.push(async () => { state.stop = true; await running; });
  const file = join(dir.path, 'status.html');
  writeFileSync(file, HTML);
  /** A card message as `send --card` makes it: queued, then signed by the runner. */
  const card = async (title: string): Promise<Packet> => {
    const id = crypto.randomUUID();
    let refused: unknown;
    void sendBrowser(agent, FALLBACK, ask, id, [], { card: { path: file, title, frame: 'bleed', height: 320 } }).catch(error => { refused = error; });
    await waitFor(() => { if (refused) throw refused; return agent.messages().some(m => m.packet.body.id === id); });
    // As it travels: the stored packet's JSON.
    return JSON.parse(JSON.stringify(agent.messages().find(m => m.packet.body.id === id)!.packet));
  };
  return { agent, device, card, signed: async (body: Record<string, any>): Promise<Packet> => ({ body, signature: await agent.sign(body) }) };
}

function fakeChannel() {
  return { readyState: 'open', bufferedAmount: 0, sent: [] as string[], send(text: string) { this.sent.push(text); }, bufferedAmountLowThreshold: 0, addEventListener() {},
    onmessage: undefined as ((event: { data: string }) => void) | undefined };
}
/** Alex's page: an engine that has claimed the room, with a channel to each of `devices`. */
async function page(devices: { id: string; publicKey: string; memberId: string }[]) {
  const status = {
    roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: alex, ownerId: alex,
    members: [{ id: alex, name: 'Alex' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }, { id: robinId, name: 'Robin' }],
    devices: [{ id: local.id, publicKey: local.publicKey, label: 'b', memberId: alex, admittedAt: 1 }, ...devices.map(d => ({ ...d, label: 'b', admittedAt: 1 }))],
  };
  const engine = new BrowserPeers({} as never, roomId, local.id, 'session', () => {}, () => {}) as any;
  engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
  await engine.load();
  engine.status = status;
  const channels = new Map(devices.map(d => {
    const channel = fakeChannel(), peer = { pc: { close() {} }, session: 's', started: Date.now(), sent: new Map(), resync: new Resync() };
    // This fixture starts after the channel handshake. The desktop/browser integration test exercises enrollment and the real connection.
    engine.peers.set(d.id, peer); engine.channelVerified(peer, d.id, channel);
    return [d.id, channel] as const;
  }));
  const settle = async () => { while (engine.incoming.size) await Bun.sleep(1); await engine.serial; };
  const deliver = (from: string, packet: unknown) => channels.get(from)!.onmessage!({ data: JSON.stringify(packet) });
  const held = (id: string): Packet | undefined => engine.messages.find((m: { packet: Packet }) => m.packet.body.id === id)?.packet;
  return { engine, channels, settle, deliver, held };
}
/** What a relay, a service or a device in between could try on a signed card message. */
const changed = (packet: Packet): Packet[] => {
  const { card, ...without } = packet.body;
  return [
    { ...packet, body: without },
    { ...packet, body: { ...packet.body, card: { ...card, title: 'Build 413' } } },
    { ...packet, body: { ...packet.body, card: { ...card, frame: 'card' } } },
    { ...packet, body: { ...packet.body, card: { ...card, height: 900 } } },
    { ...packet, body: { ...packet.body, card: { ...card, attachment: crypto.randomUUID() } } },
  ];
};

test('a card the bridge signed is kept by the page exactly as signed: live, across a reload, and when it serves history on', async () => {
  const { device, card, signed } = await bridge(), robin = await keyPair();
  const sent = await card('Build 412'), next = await card('Build 413 preview');
  const { settle, deliver, held } = await page([{ ...device, memberId: wren }, { ...robin, memberId: robinId }]);

  deliver(device.id, sent);
  await settle();
  expect(JSON.stringify(held(sent.body.id))).toBe(JSON.stringify(sent));
  // What the page lists is the shared validator's reading of the stored body.
  const stored = held(sent.body.id)!;
  expect(messageCard(stored.body.card, stored.body.attachments)).toEqual({ attachment: stored.body.attachments[0].id, title: 'Build 412', frame: 'bleed', height: 320 });
  expect(stored.body.attachments[0]).toMatchObject({ name: 'status.html', type: 'text/plain' });
  expect(stored.body.text).toBe(FALLBACK);

  // The same message with its card stripped or changed under the original signature, and a plain one given a card.
  const plain = await signed({ kind: 'message', roomId, id: crypto.randomUUID(), deviceId: device.id, memberId: wren, text: 'a plain reply', at: Date.now(), replyTo: sent.body.replyTo });
  for (const packet of [...changed(next), { ...plain, body: { ...plain.body, card: sent.body.card, attachments: sent.body.attachments } }]) deliver(device.id, packet);
  await settle();
  expect(held(next.body.id)).toBeUndefined();
  expect(held(plain.body.id)).toBeUndefined();
  // Unchanged, both are taken: it was the change that was refused.
  deliver(device.id, next); deliver(device.id, plain);
  await settle();
  expect(JSON.stringify(held(next.body.id))).toBe(JSON.stringify(next));
  expect(held(plain.body.id)!.body).not.toHaveProperty('card');

  // A reload reads the same bytes back from the page's store.
  const again = await page([{ ...device, memberId: wren }, { ...robin, memberId: robinId }]);
  expect(JSON.stringify(again.held(sent.body.id))).toBe(JSON.stringify(sent));
  expect(JSON.stringify(again.held(next.body.id))).toBe(JSON.stringify(next));
  expect(JSON.stringify([...fakeStorage.records.values()])).not.toContain(MARKER);

  // Asked for history by a device that has none, the page serves each message as its author signed it.
  again.deliver(robin.id, { kind: 'history-have', roomId, vector: {} });
  const served = () => again.channels.get(robin.id)!.sent.map(text => JSON.parse(text)).filter(p => p.kind === 'history').flatMap(p => p.entries as Packet[]);
  await waitFor(() => [sent, next, plain].every(packet => served().some(entry => entry.body.id === packet.body.id)));
  for (const packet of [sent, next, plain]) {
    const entry = served().find(e => e.body.id === packet.body.id)!;
    expect(JSON.stringify(entry)).toBe(JSON.stringify(packet));
    expect(await verify(device.publicKey, entry.body, entry.signature)).toBe(true);
  }
}, 60_000);

test('history sync brings the page a card as signed, keeps a correctly signed invalid one whole, and drops a changed copy', async () => {
  const { device, card, signed } = await bridge(), robin = await keyPair();
  const sent = await card('Build 412'), other = await card('Build 413 preview');
  // Signed by the bridge's own key with a card that breaks a rule: the message is valid, its card is not.
  const invalid = await Promise.all([{ title: 'x'.repeat(121) }, { title: '   ' }, { height: 901 }, { frame: 'full' }, { attachment: crypto.randomUUID() }].map(change =>
    signed({ ...sent.body, id: crypto.randomUUID(), text: `invalid: ${Object.keys(change)[0]}`, card: { ...sent.body.card, ...change } })));
  const { engine, held } = await page([{ ...device, memberId: wren }, { ...robin, memberId: robinId }]);

  // Robin's device relays what it holds: Wren's messages, some of them changed on the way.
  await engine.acceptHistory(robin.id, { kind: 'history', roomId, entries: [...changed(other), sent, ...invalid], done: true }, false);
  await engine.serial;
  expect(held(other.body.id)).toBeUndefined();
  expect(JSON.stringify(held(sent.body.id))).toBe(JSON.stringify(sent));
  for (const packet of invalid) {
    const stored = held(packet.body.id)!;
    expect(JSON.stringify(stored)).toBe(JSON.stringify(packet));
    expect(await verify(device.publicKey, stored.body, stored.signature)).toBe(true);
    expect(messageCard(stored.body.card, stored.body.attachments)).toBeUndefined();
  }
  // The unchanged copy still arrives afterwards.
  await engine.acceptHistory(robin.id, { kind: 'history', roomId, entries: [other], done: true }, false);
  await engine.serial;
  expect(JSON.stringify(held(other.body.id))).toBe(JSON.stringify(other));
}, 60_000);

test('a card sealed in a relay envelope arrives as signed; the envelope adds nothing to the message and can take nothing from it', async () => {
  const { agent, device, card } = await bridge();
  const sent = await card('Build 412'), other = await card('Build 413 preview');
  const { engine, settle, held } = await page([{ ...device, memberId: wren }]);
  const enc = await generateEncKeyPair(true), encPublic = await exportRawPublicKey(enc.publicKey);
  const bridgeSign = (value: unknown) => agent.sign(value);
  const me = { id: local.id, memberId: alex, role: 'human' as const, sign: local.publicKey, enc: local.encPublicKey, encVersion: 1,
    encSig: await signEncBinding(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1 }),
    cap: await signDeviceCapability(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: 1, at: 1 }) };
  const roster = await signRoster({ v: 1 as const, room: roomId, version: 1, prev: '', at: Date.now(), host: local.id, removed: [], devices: [me,
    { id: device.id, memberId: wren, role: 'agent' as const, sign: device.publicKey, enc: encPublic, encVersion: 1,
      encSig: await signEncBinding(bridgeSign, { room: roomId, deviceId: device.id, enc: encPublic, encVersion: 1 }),
      cap: await signDeviceCapability(bridgeSign, { room: roomId, deviceId: device.id, enc: encPublic, encVersion: 1, at: 1 }) }] }, localSign);
  engine.status = await engine.prepareStatus({ ...engine.status, roster });
  expect(engine.roster()).toEqual(roster);
  engine.relayClient = { isConnected: () => false, ackCursor: () => {} };
  let seq = 0;
  const sealed = (packet: Packet) => encryptRelayEnvelope(packet, { room: roomId, from: device.id, id: `env-${++seq}`, seq, rosterVersion: 1, lane: 'primary',
    recipients: [{ ...me, encSig: '' }], sign: bridgeSign });

  // The relay carries ciphertext; what is inside is the same signed packet.
  for (const packet of changed(other)) await engine.handleRelayEnvelope(await sealed(packet), seq);
  await engine.handleRelayEnvelope(await sealed(sent), seq);
  await settle();
  expect(held(other.body.id)).toBeUndefined();
  expect(JSON.stringify(held(sent.body.id))).toBe(JSON.stringify(sent));
  expect(await verify(device.publicKey, held(sent.body.id)!.body, held(sent.body.id)!.signature)).toBe(true);
  // Unchanged, the other one is taken too.
  await engine.handleRelayEnvelope(await sealed(other), seq);
  await settle();
  expect(JSON.stringify(held(other.body.id))).toBe(JSON.stringify(other));
}, 60_000);
