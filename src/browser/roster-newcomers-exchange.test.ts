// The earlier history the host lets a new member in with (roster-newcomers.ts), between the browser's room engine and
// another device: the host's device signs it with the admission and hands over what it holds, the member's asks for it,
// and nobody is given it once they are in.
import { beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers } from './peers';
import { buildHistoryHave } from './history-sync';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type DeviceCapability, type MemberJoin, type RosterEntry, type SignedRoster } from './relay-crypto';
import { signDeviceCapability, verifyRoster } from './roster-crypto';
import { claimFence, identity, sign as localSign } from './storage';

installFakeIndexedDB();
beforeEach(() => { fakeStorage.records.clear(); });

type Dev = { id: string; publicKey: string; sign: (v: unknown) => Promise<string>; enc: string; encVersion: number; encSig: string; cap: DeviceCapability };
const local = await identity();
const roomId = crypto.randomUUID(), hostMember = crypto.randomUUID(), newcomer = crypto.randomUUID();
const JOINED = 5_000;

const device = async (k: { id: string; publicKey: string; sign: Dev['sign'] }, enc: string, encVersion: number): Promise<Dev> => ({ ...k, enc, encVersion,
  encSig: await signEncBinding(k.sign, { room: roomId, deviceId: k.id, enc, encVersion }), cap: await signDeviceCapability(k.sign, { room: roomId, deviceId: k.id, enc, encVersion, at: 1 }) });
const here = () => device({ id: local.id, publicKey: local.publicKey, sign: localSign }, local.encPublicKey, local.encVersion);
const elsewhere = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  return device({ id, publicKey, sign }, await exportRawPublicKey((await generateEncKeyPair(true)).publicKey), 1);
};
const rosterBy = async (host: Dev, devs: { dev: Dev; memberId: string; at: number }[], joins: MemberJoin[], prev?: SignedRoster) => signRoster({
  v: 1, room: roomId, version: (prev?.body.version ?? 0) + 1, prev: prev ? await hashRosterBody(prev.body) : '', at: Date.now(), host: host.id, removed: [],
  devices: devs.map(({ dev, memberId, at }): RosterEntry => ({ id: dev.id, sign: dev.publicKey, enc: dev.enc, encVersion: dev.encVersion, encSig: dev.encSig, memberId, role: 'human', cap: dev.cap, admittedAt: at }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  memberJoins: joins.sort((a, b) => a.id.localeCompare(b.id)),
}, host.sign);

function channelPair() {
  const mk = () => ({ readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, onmessage: undefined as ((e: { data: string }) => void) | undefined, onclose: undefined as (() => void) | undefined,
    sent: [] as string[], peer: undefined as any, addEventListener() {}, removeEventListener() {},
    send(data: string) { this.sent.push(data); queueMicrotask(() => this.peer?.onmessage?.({ data })); }, close() { this.readyState = 'closed'; } });
  const a = mk(), b = mk();
  a.peer = b; b.peer = a;
  return { a, b };
}
const until = async (done: () => boolean, what: string) => { for (let i = 0; i < 400; i++) { if (done()) return; await Bun.sleep(5); } throw new Error(`timed out: ${what}`); };

/** This device in the room, as the host's (with the newcomer not let in yet) or the newcomer's (let in `history` or not). */
async function room(as: 'host' | 'newcomer', history = false) {
  const mine = await here(), other = await elsewhere();
  const host = as === 'host' ? mine : other, late = as === 'host' ? other : mine;
  const devs = [{ dev: host, memberId: hostMember, at: 1 }, { dev: late, memberId: newcomer, at: JOINED }];
  let admitted = as === 'newcomer';
  const v1 = await rosterBy(host, admitted ? devs : devs.slice(0, 1), [{ id: hostMember, at: 1 }, ...(admitted ? [{ id: newcomer, at: JOINED, ...(history ? { history: true as const } : {}) }] : [])]);
  const svc = { stored: v1, published: [] as SignedRoster[] };
  const api = { command: async (action: string, _room: string, payload: any) => {
    if (action === 'roster-chain') return { steps: [{ roster: svc.stored }], complete: true };
    if (action !== 'roster-publish') return {};
    const verdict = await verifyRoster(payload.roster, { roomId, previous: svc.stored, legacy: true });
    if (!verdict.ok) throw Object.assign(new Error(verdict.reason), { status: 400 });
    svc.stored = payload.roster; svc.published.push(payload.roster);
    return { roster: payload.roster };
  } };
  const engine = new BrowserPeers(api as never, roomId, local.id, 's', () => {}, () => {}) as any;
  engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
  await engine.load();
  const status = () => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: as === 'host' ? hostMember : newcomer, ownerId: hostMember, roster: svc.stored,
    members: [{ id: hostMember, name: 'Host', role: 'human', joinedAt: 1 }, ...(admitted ? [{ id: newcomer, name: 'New', role: 'human', joinedAt: JOINED }] : [])],
    devices: devs.slice(0, admitted ? 2 : 1).map(({ dev, memberId, at }) => ({ id: dev.id, publicKey: dev.publicKey, label: 'd', memberId, admittedAt: at, session: 's', enc: dev.enc, encVersion: dev.encVersion, encSig: dev.encSig, cap: dev.cap })) });
  await engine.update(status());
  await until(() => !engine.publishingRoster && engine.verifiedRoster, 'the first roster');
  const { a, b } = channelPair();
  const pc = { connectionState: 'connected', iceConnectionState: 'connected', close() {} };
  const connect = () => {
    const peer = { pc, session: 's', started: Date.now(), sent: new Map(), resync: { sent() {}, request() {}, due: () => false } };
    engine.peers.set(other.id, peer);
    engine.channelVerified(peer, other.id, a);
  };
  /** What this device sent the other, of one kind. */
  const sent = (kind: string) => a.sent.map(raw => JSON.parse(raw)).filter(p => p.kind === kind);
  /** The host admits the newcomer's request, ticking the earlier history or not. */
  const admit = async (ticked: boolean) => {
    admitted = true;
    await engine.vouch({ device: { id: late.id, publicKey: late.publicKey }, decided: true, member: { role: 'human' }, ...(ticked ? { history: true } : {}) });
    engine.lastRosterPublishAt = 0;
    await engine.update(status());
    await until(() => svc.stored.body.memberJoins!.some(j => j.id === newcomer), 'the newcomer listed');
  };
  return { engine, svc, status, other, host, late, devs, v1, admit, connect, sent, clear: () => { a.sent.length = 0; }, reply: (packet: unknown) => b.send(JSON.stringify(packet)) };
}
const by = async (author: Dev, memberId: string, seq: number, at: number, text: string) => {
  const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: author.id, memberId, text, at, seq, visibility: 'members' as const, audienceUntil: at < JOINED ? 1 : JOINED, audienceRoster: 1 };
  return { body, signature: await author.sign(body) };
};

const joinOf = (r: SignedRoster) => r.body.memberJoins!.find(j => j.id === newcomer)!;

describe('the earlier history is settled when a member joins', () => {
  test('ticked, the host’s device signs it in the roster that adds the member, and serves the messages from before', async () => {
    const r = await room('host');
    const early = await by(r.host, hostMember, 1, 100, 'before you came');
    r.engine.messages = [{ packet: early, targets: [], receipts: [], receivedAt: 100 }];
    await r.admit(true);
    // In the very roster that lists it: there is none that lists the member without it.
    expect(r.svc.published.filter(p => p.body.memberJoins!.some(j => j.id === newcomer)).map(p => joinOf(p).history)).toEqual([true]);
    expect(r.svc.stored.body.memberJoins!.find(j => j.id === hostMember)!.history).toBeUndefined();
    r.connect();
    await Bun.sleep(30);
    r.clear();
    r.reply(buildHistoryHave(roomId, []));
    await until(() => r.sent('history').some(p => p.entries.length), 'the earlier message');
    expect(r.sent('history').flatMap(p => p.entries.map((e: any) => e.body.text))).toEqual(['before you came']);
    expect((await r.engine.prepareStatus(r.status())).trust.newcomers).toMatchObject({ mode: 'after', shared: [{ id: newcomer, at: joinOf(r.svc.stored).at }] });
    await r.engine.close();
  });

  test('not ticked, it is served nothing from before, and no later tick or setting gives it', async () => {
    const r = await room('host');
    const early = await by(r.host, hostMember, 1, 100, 'before you came');
    r.engine.messages = [{ packet: early, targets: [], receipts: [], receivedAt: 100 }];
    await r.admit(false);
    expect(joinOf(r.svc.stored).history).toBeUndefined();
    await r.admit(true);
    await r.engine.setNewcomers('all');
    expect(r.svc.stored.body.newcomersSeeAll).toBeGreaterThan(0);
    expect(r.svc.published.some(p => p.body.memberJoins!.some(j => j.history))).toBe(false);
    r.connect();
    await Bun.sleep(30);
    r.clear();
    r.reply(buildHistoryHave(roomId, []));
    await Bun.sleep(80);
    expect(r.sent('history').flatMap(p => p.entries)).toEqual([]);
    await r.engine.close();
  });

  test('let in with it, the member’s device waits for the messages and keeps what it is given', async () => {
    const r = await room('newcomer', true);
    const [first, early, late] = [await by(r.host, hostMember, 1, 50, 'the very first'), await by(r.host, hostMember, 2, 100, 'before you came'), await by(r.host, hostMember, 3, JOINED + 100, 'welcome')];
    r.engine.messages = [{ packet: late, targets: [], receipts: [], receivedAt: JOINED + 100 }];
    const earlier = async () => (await r.engine.prepareStatus(r.status())).trust?.earlier;
    expect(await earlier()).toBe('waiting');
    r.connect();
    await until(() => r.sent('history-have').length > 0, 'the member asking');
    r.reply({ kind: 'history', roomId, entries: [early], more: true });
    await until(() => r.engine.messages.length === 2, 'the earlier message kept');
    expect(await earlier()).toBe('getting');
    r.reply({ kind: 'history', roomId, entries: [first], done: true });
    await until(() => r.engine.messages.length === 3, 'the rest kept');
    expect(r.engine.messages.map((m: any) => m.packet.body.text)).toEqual(['the very first', 'before you came', 'welcome']);
    await until(() => r.engine.earlierFetched === JOINED, 'the earlier messages settled');
    expect(await earlier()).toBeUndefined();
    await r.engine.close();
  });

  test('let in without it, the member’s device says so, and takes no roster that gives it later', async () => {
    const r = await room('newcomer');
    const earlier = async () => (await r.engine.prepareStatus(r.status())).trust?.earlier;
    expect(await earlier()).toBe('unshared');
    r.svc.stored = await rosterBy(r.host, r.devs, [{ id: hostMember, at: 1 }, { id: newcomer, at: JOINED, history: true }], r.v1);
    await r.engine.update(r.status());
    await Bun.sleep(80);
    expect(r.engine.verifiedRoster.body.version).toBe(1);
    expect(await earlier()).toBe('unshared');
    await r.engine.close();
  });

  test('a member’s device that took the roster before the host’s asks again when the host’s device says to', async () => {
    const r = await room('newcomer');
    r.connect();
    await Bun.sleep(30);
    r.reply({ kind: 'history', roomId, entries: [], done: true });
    await Bun.sleep(30);
    r.clear();
    r.reply({ kind: 'history', roomId, entries: [], more: true });
    await until(() => r.sent('history-have').length > 0, 'the member asking again');
    await r.engine.close();
  });

  test('only the roster’s host changes the setting', async () => {
    const r = await room('newcomer');
    await expect(r.engine.setNewcomers('all')).rejects.toMatchObject({ code: 'not-roster-host' });
    await r.engine.close();
  });

  test('"everything" is signed by the host, and its messages stay signed for the members', async () => {
    const r = await room('host');
    await r.engine.setNewcomers('all');
    const all = r.svc.published.at(-1)!.body;
    expect(all.newcomersSeeAll).toBeGreaterThan(0);
    expect(all.historyForNewcomers).toBeUndefined();
    // Turning it on gives nobody already here anything.
    expect(all.memberJoins!.every(j => j.history === undefined)).toBe(true);
    await r.engine.send('still for the members');
    expect(r.engine.messages.at(-1).packet.body.visibility).toBe('members');
    await r.engine.setNewcomers('since');
    expect(r.svc.published.at(-1)!.body).toMatchObject({ historyForNewcomers: true });
    expect(r.svc.published.at(-1)!.body.newcomersSeeAll).toBeUndefined();
    await r.engine.close();
  });
});
