// The host is the authority for its own roster chain (roster-publish.ts): it adopts each roster it signs at once, keeps
// it until the room service has it, and never signs a second roster under a version it signed. These tests run a host's
// page against a room service that fails, answers with the old roster, or takes rosters one by one as the lobby does.
import { describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { BrowserPeers, ROSTER_REFRESH_MS } from './peers';
import { canonicalize, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type DeviceCapability, type RosterEntry, type SignedRoster } from './relay-crypto';
import { signDeviceCapability, verifyRoster } from './roster-crypto';
import { judgeClaim, MAX_LOCAL_ROSTER_HISTORY, UNPUBLISHED_NOTICE_AFTER } from './roster-trust';
import { nextMemberJoins } from './roster-stamp';
import { claimFence, identity, sign as localSign } from './storage';
import { RelayClient, type RelayClientOptions } from './relay-client';
import { testRelay, type TestRelay } from './test-relay-socket';
import { attachmentRef } from './files';

installFakeIndexedDB();
const keyPair = async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
    new TextEncoder().encode(JSON.stringify(value)))).toString('base64');
  return { id, publicKey, sign };
};
const local = await identity();
const roomId = crypto.randomUUID(), me = crypto.randomUUID(), other = crypto.randomUUID();

type Dev = { id: string; publicKey: string; sign: (v: unknown) => Promise<string>; enc: string; encVersion: number; encSig: string; cap: DeviceCapability };
/** A device's capability statement for its key (relay-crypto.ts DeviceCapability): every device here shows one. */
const capOf = (k: { id: string; sign: (v: unknown) => Promise<string> }, enc: string, encVersion = 1) =>
  signDeviceCapability(k.sign, { room: roomId, deviceId: k.id, enc, encVersion, at: 1 });
const withEnc = async (k: { id: string; publicKey: string; sign: (v: unknown) => Promise<string> }): Promise<Dev> => {
  const enc = await exportRawPublicKey((await generateEncKeyPair(true)).publicKey);
  return { ...k, enc, encVersion: 1, encSig: await signEncBinding(k.sign, { room: roomId, deviceId: k.id, enc, encVersion: 1 }), cap: await capOf(k, enc) };
};
const self = async (): Promise<Dev> => ({ id: local.id, publicKey: local.publicKey, sign: localSign, enc: local.encPublicKey, encVersion: local.encVersion,
  encSig: await signEncBinding(localSign, { room: roomId, deviceId: local.id, enc: local.encPublicKey, encVersion: local.encVersion }),
  cap: await capOf({ id: local.id, sign: localSign }, local.encPublicKey, local.encVersion) });
const entryOf = (d: Dev, memberId: string): RosterEntry => ({ id: d.id, sign: d.publicKey, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, memberId, role: 'human', cap: d.cap });
const recordOf = (d: Dev, memberId: string) => ({ id: d.id, publicKey: d.publicKey, label: 'd', memberId, admittedAt: 1, enc: d.enc, encVersion: d.encVersion, encSig: d.encSig, cap: d.cap });
/** A roster as this release's host signs it: with admission times (the service's, 1, in these rooms) and its members. */
const rosterBy = async (host: Dev, version: number, devices: RosterEntry[], options: { prev?: SignedRoster; at?: number; hostId?: string; removed?: { id: string; at: number; revoked: boolean }[] } = {}) => {
  const timed = [...devices].map(d => ({ ...d, admittedAt: d.admittedAt ?? 1 })).sort((a, b) => a.id.localeCompare(b.id));
  return signRoster({ v: 1, room: roomId, version, prev: options.prev ? await hashRosterBody(options.prev.body) : '', at: options.at ?? Date.now(), host: options.hostId ?? host.id,
    devices: timed, removed: options.removed ?? [], memberJoins: nextMemberJoins(options.prev, timed).memberJoins }, host.sign);
};
const members = [{ id: me, name: 'Me', role: 'human' }, { id: other, name: 'Other', role: 'human' }];
const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); };

/**
 * A room service for the host's page: `mode` fails every roster-publish (`fail`), answers with the roster it holds and
 * takes nothing (`old`), or takes a roster only as the next one after the one it holds (`take`), as the lobby does.
 */
function service(start: SignedRoster | undefined) {
  const svc = {
    mode: 'fail' as 'fail' | 'old' | 'take', stored: start, published: [] as SignedRoster[], kept: start ? [start] : [] as SignedRoster[],
    api: { command: async (action: string, _room: string, payload: any) => {
      if (action === 'roster-publish' || (action === 'transfer-host' && payload.roster)) {
        svc.published.push(payload.roster);
        if (svc.mode === 'fail') throw Object.assign(new Error('Service unavailable'), { status: 503 });
        if (svc.mode === 'old') return { roster: svc.stored };
        const verdict = await verifyRoster(payload.roster, { roomId, previous: svc.stored, legacy: true });
        if (!verdict.ok) throw Object.assign(new Error(`Invalid roster: ${verdict.reason}`), { status: 400 });
        svc.stored = payload.roster;
        svc.kept.push(payload.roster);
        return { roster: payload.roster };
      }
      if (action === 'roster-chain') {
        if (svc.mode !== 'take') throw Object.assign(new Error('Not found'), { status: 404 });
        return { steps: svc.kept.filter(r => r.body.version > payload.since).map(roster => ({ roster })), complete: true };
      }
      return {};
    } },
  };
  return svc;
}

async function hostEngine(api: unknown, now?: () => number) {
  const errors: string[] = [];
  const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, m => errors.push(m)) as any;
  if (now) engine.now = now;
  engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
  await engine.load();
  return { engine, errors };
}
/** One host pass, as a status poll after the 2 s throttle makes it. */
async function pass(engine: any, status: unknown) {
  engine.lastRosterPublishAt = 0;
  await engine.update(status);
  await until(() => !engine.publishingRoster);
}

describe('the host adopts what it signs, and the room service only delivers it', () => {
  async function room(options: { at?: number; extra?: Dev[] } = {}) {
    fakeStorage.records.clear();
    const me1 = await self();
    const extra = options.extra ?? [];
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), ...extra.map(d => entryOf(d, other))], { at: options.at ?? Date.now() - ROSTER_REFRESH_MS - 60_000 });
    const status = (roster: SignedRoster | undefined, devices = [me1, ...extra]) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
      memberId: me, ownerId: me, members, roster, devices: devices.map(d => recordOf(d, d.id === local.id ? me : other)) });
    return { me1, v1, status };
  }

  test('a publish the service fails N times, then takes: one roster per version ever signed, the service and the host hold the same one, no fork (PoC r4 fork)', async () => {
    const { v1, status } = await room();
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    for (let i = 0; i < UNPUBLISHED_NOTICE_AFTER + 2; i++) await pass(engine, status(svc.stored));
    // Signed once, adopted at once, and sent again on every pass.
    const v2 = engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    expect(svc.published.length).toBe(UNPUBLISHED_NOTICE_AFTER + 2);
    expect(new Set(svc.published.map(r => r.signature))).toEqual(new Set([v2.signature]));
    expect((await engine.prepareStatus(status(svc.stored))).trust.unpublished).toBe('retrying');
    svc.mode = 'take';
    await pass(engine, status(svc.stored));
    expect(svc.stored!.signature).toBe(v2.signature);
    expect(engine.unpublished).toEqual([]);
    expect((await engine.prepareStatus(status(svc.stored))).trust.unpublished).toBeUndefined();
    // Every roster this host signed under version 2 is the one; a member given it and the host agree.
    const versions = new Map<number, Set<string>>();
    for (const r of svc.published) versions.set(r.body.version, (versions.get(r.body.version) ?? new Set()).add(await hashRosterBody(r.body)));
    expect([...versions.values()].every(hashes => hashes.size === 1)).toBe(true);
    const hash = await hashRosterBody(v2.body);
    expect(judgeClaim({ v: 2, h: hash }, { v: 2, h: await hashRosterBody(svc.stored!.body), s: svc.stored!.head })).toBe('same');
    expect((await verifyRoster(v2, { roomId, previous: v1, expectedHostPin: local.id })).ok).toBe(true);
    await engine.close();
  });

  test('a service that answers with the old roster has not taken it: sent again, never signed again', async () => {
    const { v1, status } = await room();
    const svc = service(v1);
    svc.mode = 'old';
    const { engine } = await hostEngine(svc.api);
    for (let i = 0; i < 3; i++) await pass(engine, status(svc.stored));
    const v2 = engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    expect(engine.unpublished.map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
    expect(new Set(svc.published.map(r => r.signature))).toEqual(new Set([v2.signature]));
    svc.mode = 'take';
    await pass(engine, status(svc.stored));
    expect(svc.stored!.signature).toBe(v2.signature);
    expect(engine.unpublished).toEqual([]);
    await engine.close();
  });

  test('a reload, or a tab taking the room over, between signing and delivery finds the roster again and never signs that version a second time', async () => {
    const { v1, status } = await room();
    const svc = service(v1);
    const first = await hostEngine(svc.api);
    await pass(first.engine, status(svc.stored));
    const v2 = first.engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    await first.engine.close();
    // Gone before the kept history was written: only the record of what it signed has v2.
    fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [v1]);
    const again = await hostEngine(svc.api);
    expect(again.engine.verifiedRoster.signature).toBe(v2.signature);
    expect(again.engine.highestRosterVersion).toBe(2);
    await pass(again.engine, status(svc.stored));
    expect(again.engine.verifiedRoster.signature).toBe(v2.signature);
    svc.mode = 'take';
    await pass(again.engine, status(svc.stored));
    expect(new Set(svc.published.map(r => r.signature))).toEqual(new Set([v2.signature]));
    expect(svc.stored!.signature).toBe(v2.signature);
    await again.engine.close();
  });

  test('the history setting and the workspace flags travel in the unsent roster: a reload between signing and delivery keeps them, with the join times', async () => {
    const guest = await withEnc(await keyPair());
    const { v1, status } = await room({ extra: [guest], at: Date.now() - 60_000 });
    const svc = service(v1);
    const first = await hostEngine(svc.api);
    // No verified roster yet: a share is refused, as an admission is (refusesAdmission).
    await expect(first.engine.shareWorkspace(other)).rejects.toMatchObject({ code: 'admission-roster-upgrading' });
    await pass(first.engine, status(svc.stored));
    expect(first.engine.verifiedRoster.signature).toBe(v1.signature);
    // Asked against v1, signed into v2, which the service refuses: adopted at once, and the request is done with.
    await first.engine.setNewcomers('since');
    expect(first.engine.historyWanted === undefined || first.engine.historyWanted.version === 1).toBe(true);
    await pass(first.engine, status(svc.stored));
    const v2 = first.engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    expect(v2.body.historyForNewcomers).toBe(true);
    expect(first.engine.historyWanted).toBeUndefined();
    expect(first.engine.unpublished.map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
    // Turned off again: every member listed keeps the workspace it had while history was on (roster-workspace.ts).
    await first.engine.setNewcomers('after');
    await pass(first.engine, status(svc.stored));
    const v3 = first.engine.verifiedRoster as SignedRoster;
    expect(v3.body.version).toBe(3);
    expect(v3.body.historyForNewcomers).toBeUndefined();
    expect(v3.body.memberJoins!.every(j => j.workspace === true)).toBe(true);
    const joins = v3.body.memberJoins;
    await first.engine.close();
    // Reloaded before the kept history was written: the record of what it signed has v2 and v3, and nothing in them moves.
    fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [v1]);
    const again = await hostEngine(svc.api);
    expect(again.engine.verifiedRoster.signature).toBe(v3.signature);
    expect(again.engine.verifiedRoster.body.memberJoins).toEqual(joins);
    svc.mode = 'take';
    await pass(again.engine, status(svc.stored));
    expect(svc.kept.map(r => r.signature)).toEqual([v1.signature, v2.signature, v3.signature]);
    expect(svc.stored!.body.memberJoins).toEqual(joins);
    expect(svc.stored!.body.historyForNewcomers).toBeUndefined();
    await again.engine.close();
  });

  test('a record of unsent rosters that cannot be read: the host signs nothing, and says so', async () => {
    const { v1, status } = await room();
    const svc = service(v1);
    fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [v1]);
    fakeStorage.records.set(`roster-anchor-host:${local.id}:${roomId}`, local.id);
    fakeStorage.records.set(`roster-unpublished:${local.id}:${roomId}`, [{ not: 'a roster' }]);
    const { engine } = await hostEngine(svc.api);
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    await pass(engine, status(svc.stored));
    expect(svc.published).toEqual([]);
    expect((await engine.prepareStatus(status(svc.stored))).trust.unpublished).toBe('full');
    await engine.close();
  });

  test('two changes while unpublished chain on each other, no renewal is signed meanwhile, and the service takes them one by one', async () => {
    const g1 = await withEnc(await keyPair()), g2 = await withEnc(await keyPair());
    const { me1, v1, status } = await room({ at: Date.now(), extra: [g1, g2] });
    const svc = service(v1);
    let clock = Date.now();
    const { engine } = await hostEngine(svc.api, () => clock);
    await pass(engine, status(svc.stored));
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    await engine.noteRemoval({ deviceId: g1.id });
    await pass(engine, status(svc.stored, [me1, g2]));
    const v2 = engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    // Due for renewal, but a renewal only refreshes the date: none while v2 waits.
    clock += ROSTER_REFRESH_MS + 60_000;
    await pass(engine, status(svc.stored, [me1, g2]));
    expect(engine.verifiedRoster.signature).toBe(v2.signature);
    // A real change is signed on top of it.
    await engine.noteRemoval({ deviceId: g2.id });
    await pass(engine, status(svc.stored, [me1]));
    const v3 = engine.verifiedRoster as SignedRoster;
    expect(v3.body.version).toBe(3);
    expect(v3.body.prev).toBe(await hashRosterBody(v2.body));
    expect(engine.unpublished.map((r: SignedRoster) => r.body.version)).toEqual([2, 3]);
    // Delivered in order: v3 alone would be refused, as the lobby refuses anything but the next version.
    svc.mode = 'take';
    await pass(engine, status(svc.stored, [me1]));
    expect(svc.kept.map(r => r.body.version)).toEqual([1, 2, 3]);
    expect(svc.stored!.signature).toBe(v3.signature);
    expect(engine.unpublished).toEqual([]);
    const versions = new Map<number, Set<string>>();
    for (const r of svc.published) versions.set(r.body.version, (versions.get(r.body.version) ?? new Set()).add(r.signature));
    expect([...versions.values()].every(s => s.size === 1)).toBe(true);
    await engine.close();
  });

  test(`at ${MAX_LOCAL_ROSTER_HISTORY} unsent rosters the host signs nothing more, and says so`, async () => {
    const { me1, v1, status } = await room({ at: Date.now() });
    const g = await withEnc(await keyPair());
    // MAX_LOCAL_ROSTER_HISTORY rosters this host signed, kept but never taken, from a page that closed meanwhile.
    const chain: SignedRoster[] = [];
    let prev = v1;
    for (let v = 2; v <= MAX_LOCAL_ROSTER_HISTORY + 1; v++) { prev = await rosterBy(me1, v, [entryOf(me1, me)], { prev }); chain.push(prev); }
    fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [v1]);
    fakeStorage.records.set(`roster-anchor-host:${local.id}:${roomId}`, local.id);
    fakeStorage.records.set(`roster-unpublished:${local.id}:${roomId}`, chain);
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    expect(engine.verifiedRoster.signature).toBe(chain.at(-1)!.signature);
    // A real change: a device the host admitted. Nothing is signed for it.
    await engine.vouch({ device: { id: g.id, publicKey: g.publicKey }, decided: true, member: { role: 'human', memberId: other } });
    await pass(engine, status(svc.stored, [me1, g]));
    expect(engine.verifiedRoster.signature).toBe(chain.at(-1)!.signature);
    expect(svc.published.every(r => r.body.version <= MAX_LOCAL_ROSTER_HISTORY + 1)).toBe(true);
    expect((await engine.prepareStatus(status(svc.stored, [me1, g]))).trust.unpublished).toBe('full');
    // Once the service takes them, the change is signed.
    svc.mode = 'take';
    await pass(engine, status(svc.stored, [me1, g]));
    expect(engine.unpublished.length).toBeLessThan(MAX_LOCAL_ROSTER_HISTORY);
    await pass(engine, status(svc.stored, [me1, g]));
    await until(() => engine.verifiedRoster.body.devices.some((d: RosterEntry) => d.id === g.id));
    expect(engine.verifiedRoster.body.version).toBe(MAX_LOCAL_ROSTER_HISTORY + 2);
    await engine.close();
  });

  test('the host\'s own removal changes what it sends at once, whatever the service does with the roster (PoC r4 host removal)', async () => {
    const g = await withEnc(await keyPair());
    const { me1, v1, status } = await room({ at: Date.now(), extra: [g] });
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    const enqueued: string[][] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(_p: unknown, o: any) { enqueued.push(o.recipients.map((r: RosterEntry) => r.id)); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay; engine.createRelayClient = () => fakeRelay;
    await pass(engine, status(svc.stored));
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id)).toEqual([g.id]);
    await engine.noteRemoval({ deviceId: g.id });
    // The service drops the device from its status (so it looks gone) and fails every roster-publish.
    for (let i = 0; i < UNPUBLISHED_NOTICE_AFTER; i++) await pass(engine, status(svc.stored, [me1]));
    expect(svc.published.length).toBeGreaterThan(0);
    expect(engine.verifiedRoster.body.devices.some((d: RosterEntry) => d.id === g.id)).toBe(false);
    expect(engine.verifiedRoster.body.removed.map((r: { id: string }) => r.id)).toEqual([g.id]);
    expect(engine.relayRecipients()).toEqual([]);
    await engine.changeTask({ title: 'Plan after removing g' });
    expect(enqueued.some(r => r.includes(g.id))).toBe(false);
    // And the host is told the room service is not taking the change.
    expect((await engine.prepareStatus(status(svc.stored, [me1]))).trust.unpublished).toBe('retrying');
    await engine.close();
  });
});

describe('what the host asks for while a pass is signing lands in the next roster (roster-gossip.ts carryAsked)', () => {
  async function room() {
    fakeStorage.records.clear();
    const me1 = await self(), member = await withEnc(await keyPair());
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(member, other)], { at: Date.now() });
    const status = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      members, roster, devices: [recordOf(me1, me), recordOf(member, other)] });
    return { me1, member, v1, status };
  }
  /**
   * Calls `ask` once, while the host's pass signs its next roster: after the pass read what was asked, before it adopted
   * the roster (as it keeps it unsent). `later` stands in for the page closing before the pass the request starts.
   */
  function askWhileSigning(engine: any, ask: () => Promise<void>, later = true) {
    let asked: Promise<void> | undefined;
    const put = engine.put.bind(engine), now = engine.publishRosterNow.bind(engine);
    if (!later) engine.publishRosterNow = async (flag?: boolean) => { if (flag) await engine.rosterGossipModPromise.then((m: any) => m.saveAsked(engine)); };
    engine.put = (entries: [string, unknown][], deletes?: string[]) => {
      if (!asked && entries.some(([k, v]) => k === `roster-unpublished:${local.id}:${roomId}` && Array.isArray(v) && v.length)) asked = ask();
      return put(entries, deletes);
    };
    return { asked: () => asked, restore: () => { engine.put = put; engine.publishRosterNow = now; } };
  }
  const flagged = (r: SignedRoster, id: string) => r.body.memberJoins!.some(j => j.id === id && j.workspace === true);

  for (const reload of [false, true]) {
    test(`history off, asked while the host's pass signs a renewal, lands in the next roster; the control shows it asked until then${reload ? ', across a reload before that pass' : ''}`, async () => {
      const { v1, status } = await room();
      // History on in v2, the roster the host holds, which the service takes (a renewal is signed only then).
      const svc = service(v1);
      svc.mode = 'take';
      const first = await hostEngine(svc.api);
      await pass(first.engine, status(svc.stored));
      await first.engine.setNewcomers('since');
      const v2 = first.engine.verifiedRoster as SignedRoster;
      expect(v2.body).toMatchObject({ version: 2, historyForNewcomers: true });
      expect(flagged(v2, other)).toBe(false);
      // The roster falls due; while the pass signs v3 (a renewal, history still on), the host turns history off.
      first.engine.now = () => Date.now() + ROSTER_REFRESH_MS + 60_000;
      const hook = askWhileSigning(first.engine, () => first.engine.setNewcomers('after'), !reload);
      await pass(first.engine, status(svc.stored));
      await hook.asked();
      const v3 = svc.published.find(r => r.body.version === 3)!;
      expect(v3.body).toMatchObject({ version: 3, historyForNewcomers: true });
      let engine = first.engine;
      if (reload) {
        // Not signed yet: the page shows it asked, and keeps it across the reload.
        expect(first.engine.verifiedRoster.body.version).toBe(3);
        expect((await first.engine.prepareStatus(status(svc.stored))).trust).toMatchObject({ asked: { history: 'after' } });
        await first.engine.close();
        engine = (await hostEngine(svc.api)).engine;
        expect(engine.verifiedRoster.body.version).toBe(3);
        expect((await engine.prepareStatus(status(svc.stored))).trust).toMatchObject({ asked: { history: 'after' } });
        engine.now = () => Date.now() + ROSTER_REFRESH_MS + 60_000;
        await pass(engine, status(svc.stored));
      }
      const v4 = engine.verifiedRoster as SignedRoster;
      expect(v4.body.version).toBe(4);
      expect(v4.body.historyForNewcomers).toBeUndefined();
      // Turned off: every member listed keeps the workspace it had while history was on.
      expect(flagged(v4, other)).toBe(true);
      const shown = (await engine.prepareStatus(status(svc.stored))).trust;
      expect(shown.asked).toBeUndefined();
      expect(shown.askDropped).toBeUndefined();
      await engine.close();
    });

    test(`a share asked while the host's pass signs lands in the next roster${reload ? ', across a reload before that pass' : ''}`, async () => {
      const { v1, status } = await room();
      const svc = service(v1);
      const first = await hostEngine(svc.api);
      await pass(first.engine, status(svc.stored));
      expect(flagged(first.engine.verifiedRoster, other)).toBe(false);
      first.engine.now = () => Date.now() + ROSTER_REFRESH_MS + 60_000;
      const hook = askWhileSigning(first.engine, () => first.engine.shareWorkspace(other), !reload);
      await pass(first.engine, status(svc.stored));
      await hook.asked();
      const v2 = svc.published.find(r => r.body.version === 2)!;
      expect(flagged(v2, other)).toBe(false);
      let engine = first.engine;
      if (reload) {
        expect((await first.engine.prepareStatus(status(svc.stored))).trust).toMatchObject({ asked: { share: [other] } });
        await first.engine.close();
        engine = (await hostEngine(svc.api)).engine;
        expect((await engine.prepareStatus(status(svc.stored))).trust).toMatchObject({ asked: { share: [other] } });
        engine.now = () => Date.now() + ROSTER_REFRESH_MS + 60_000;
        await pass(engine, status(svc.stored));
      }
      const v3 = engine.verifiedRoster as SignedRoster;
      expect(v3.body.version).toBe(3);
      expect(flagged(v3, other)).toBe(true);
      expect((await engine.prepareStatus(status(svc.stored))).trust.asked).toBeUndefined();
      await engine.close();
    });
  }

  test('a request stamped with a roster a different host device superseded is dropped, and the page says so until the host asks again', async () => {
    const { member, v1, status } = await room();
    const svc = service(v1);
    const host = await hostEngine(svc.api);
    await pass(host.engine, status(svc.stored));
    // Asked against v1 on this device, and not signed before this device hands the room over.
    host.engine.publishRosterNow = async () => {};
    await host.engine.setNewcomers('since');
    await host.engine.shareWorkspace(other).catch(() => {});
    expect(host.engine.historyWanted).toEqual({ mode: 'since', version: 1 });
    const v2 = await rosterBy(await self(), 2, [entryOf(await self(), me), entryOf(member, other)], { prev: v1, hostId: member.id });
    svc.mode = 'take';
    svc.stored = v2; svc.kept.push(v2);
    await host.engine.update({ ...status(v2), ownerId: other });
    expect(host.engine.verifiedRoster.signature).toBe(v2.signature);
    expect(host.engine.historyWanted).toBeUndefined();
    expect(host.engine.workspaceShares).toBeUndefined();
    const shown = (await host.engine.prepareStatus({ ...status(v2), ownerId: other })).trust;
    expect(shown.askDropped).toBe(true);
    expect(shown.asked).toBeUndefined();
    // Kept across a reload, as the notice must be.
    await host.engine.close();
    const again = await hostEngine(svc.api);
    expect((await again.engine.prepareStatus({ ...status(v2), ownerId: other })).trust.askDropped).toBe(true);
    // Asking again (here refused, as this device no longer hosts) is what ends it on the host's own device.
    await expect(again.engine.setNewcomers('after')).rejects.toMatchObject({ code: 'not-roster-host' });
    await again.engine.close();
  });
});

describe('what the other devices make of a roster the host signed and the service has not taken', () => {
  test('a member that hears the host\'s claim to the unsent version holds until the service serves it', async () => {
    fakeStorage.records.clear();
    const me1 = await self(), member = await withEnc(await keyPair());
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(member, other)], { at: Date.now() });
    const svc = service(v1);
    const host = await hostEngine(svc.api);
    const status = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      members, roster, devices: [recordOf(me1, me), recordOf(member, other)] });
    await pass(host.engine, status(svc.stored));
    // The roster falls due and the host renews it; the service refuses the renewal.
    host.engine.now = () => Date.now() + ROSTER_REFRESH_MS + 60_000;
    await pass(host.engine, status(svc.stored));
    const v2 = host.engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    const claim = await host.engine.rosterClaim();
    expect(claim).toEqual({ v: 2, h: await hashRosterBody(v2.body), s: v2.head });
    // The member's page, holding v1 from the service.
    const memberApi = { command: svc.api.command };
    const memberEngine = new BrowserPeers(memberApi as never, roomId, member.id, 'member-session', () => {}, () => {}) as any;
    memberEngine.fenced(await claimFence(`owner:${member.id}:${roomId}`));
    await memberEngine.load();
    const memberStatus = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: member.id, memberId: other, ownerId: me,
      members, roster, devices: [recordOf(me1, me), recordOf(member, other)] });
    await memberEngine.update(memberStatus(svc.stored));
    expect(memberEngine.verifiedRoster.signature).toBe(v1.signature);
    await memberEngine.noteClaim(local.id, claim);
    await until(() => !!memberEngine.rosterBehind?.failed);
    expect(memberEngine.rosterHeld()).toBe(true);
    expect((await memberEngine.prepareStatus(memberStatus(svc.stored))).trust.behind).toBe(true);
    // The service takes it from the host and serves it: the member catches up, and the hold ends.
    svc.mode = 'take';
    await pass(host.engine, status(svc.stored));
    expect(svc.stored!.signature).toBe(v2.signature);
    await memberEngine.update(memberStatus(svc.stored));
    expect(memberEngine.verifiedRoster.signature).toBe(v2.signature);
    expect(memberEngine.rosterHeld()).toBe(false);
    await memberEngine.close();
    await host.engine.close();
  });

  test('a host transfer is strictly CAS-first: on 503 the old host stays intact and retryable; once confirmed both adopt v2, and a new host hearing an unserved claim holds until the service serves it', async () => {
    fakeStorage.records.clear();
    const me1 = await self(), next = await withEnc(await keyPair());
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(next, other)], { at: Date.now() });
    const svc = service(v1);
    const old = await hostEngine(svc.api);
    const status = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me,
      members, roster, devices: [recordOf(me1, me), recordOf(next, other)] });
    await pass(old.engine, status(svc.stored));
    // While the service returns 503, publishHostTransfer fails cleanly without adopting v2 locally (zero local lockout!),
    // AND retains the signed v2 in `pendingCas` so background publishes cannot sign a competing v2' and retry re-sends
    // the exact same signature (zero cryptographic self-equivocation!).
    await expect(old.engine.publishHostTransfer(next.id)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(old.engine.verifiedRoster.signature).toBe(v1.signature);
    expect(old.engine.verifiedRoster.body.host).toBe(me1.id);
    const pendingSig = old.engine.pendingCas?.signature;
    expect(old.engine.pendingCas?.body).toMatchObject({ version: 2, host: next.id, tv: 1 });
    expect(old.engine.unpublished).toEqual([]);

    // Retry once the service accepts atomic transfer-host: re-sends the exact same v2 signature, commits, and adopts cleanly.
    svc.mode = 'take';
    const v2 = await old.engine.publishHostTransfer(next.id) as SignedRoster;
    expect(v2.body).toMatchObject({ version: 2, host: next.id, tv: 1 });
    expect(v2.signature).toBe(pendingSig);
    expect(old.engine.verifiedRoster.signature).toBe(v2.signature);
    expect(svc.stored!.signature).toBe(v2.signature);
    expect(old.engine.pendingCas).toBeUndefined();
    expect(old.engine.unpublished).toEqual([]);

    // The new host's device, still holding v1 while a stale mirror serves v1, hears the old host's claim to v2:
    // it holds and signs nothing until it receives v2.
    const newApiCalls: string[] = [];
    const staleSvc = service(v1);
    const newEngine = new BrowserPeers({ command: async (action: string, room: string, payload: any) => { newApiCalls.push(action); return staleSvc.api.command(action, room, payload); } } as never,
      roomId, next.id, 'next-session', () => {}, () => {}) as any;
    newEngine.fenced(await claimFence(`owner:${next.id}:${roomId}`));
    await newEngine.load();
    const nextStatus = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: next.id, memberId: other, ownerId: other,
      members, roster, devices: [recordOf(me1, me), recordOf(next, other)] });
    await newEngine.update(nextStatus(v1));
    await newEngine.noteClaim(local.id, await old.engine.rosterClaim());
    await until(() => !!newEngine.rosterBehind?.failed);
    expect(newEngine.rosterHeld()).toBe(true);
    newEngine.lastRosterPublishAt = 0;
    await newEngine.update(nextStatus(v1));
    await until(() => !newEngine.publishingRoster);
    expect(newApiCalls).not.toContain('roster-publish');
    // Once v2 arrives on status, the new host verifies and adopts v2 cleanly and lifts the hold.
    await newEngine.update({ ...nextStatus(v2), ownerId: other });
    expect(newEngine.verifiedRoster.signature).toBe(v2.signature);
    expect(newEngine.rosterHeld()).toBe(false);
    await newEngine.close();
    await old.engine.close();
  });
});

describe('holds kept across an adoption are proved again under the adopted roster\'s host', () => {
  test('a claim the former host signed past its handoff no longer holds once this device takes the handoff', async () => {
    fakeStorage.records.clear();
    const me1 = await self(), h1 = await withEnc(await keyPair()), h2 = await withEnc(await keyPair());
    const h2Member = crypto.randomUUID();
    const all = [entryOf(me1, me), entryOf(h1, other), entryOf(h2, h2Member)];
    const v1 = await rosterBy(h1, 1, all);
    const v2 = await rosterBy(h1, 2, all, { prev: v1, hostId: h2.id });
    // The former host signs a head for a version 5 it has no authority over after v2 (cross-member transfer).
    const forged = await rosterBy(h1, 5, all);
    let served = v1;
    const api = { command: async (action: string) => { if (action === 'roster-chain') throw Object.assign(new Error('nf'), { status: 404 }); return {}; } };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, () => {}) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    const status = () => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: other,
      members: [...members, { id: h2Member, name: 'Host2', role: 'human' }], roster: served,
      devices: [recordOf(me1, me), recordOf(h1, other), recordOf(h2, h2Member)] });
    await engine.update(status());
    await engine.noteClaim(h1.id, { v: 5, h: await hashRosterBody(forged.body), s: forged.head });
    await until(() => !!engine.rosterBehind?.failed);
    expect(engine.rosterHeld()).toBe(true);
    // The service serves the handoff: v2 is adopted, and the claim, which does not prove under h2, no longer holds.
    served = v2;
    await engine.update(status());
    expect(engine.verifiedRoster.signature).toBe(v2.signature);
    expect(engine.rosterBehind).toBeUndefined();
    expect(engine.rosterHeld()).toBe(false);
    await engine.close();
  });

  test('a claim the same host signed stays held after a newer roster short of it', async () => {
    fakeStorage.records.clear();
    const me1 = await self(), h1 = await withEnc(await keyPair());
    const all = [entryOf(me1, me), entryOf(h1, other)];
    const v1 = await rosterBy(h1, 1, all);
    const v2 = await rosterBy(h1, 2, all, { prev: v1 });
    const v3 = await rosterBy(h1, 3, all, { prev: v2 });
    let served = v1;
    const api = { command: async (action: string) => { if (action === 'roster-chain') throw Object.assign(new Error('nf'), { status: 404 }); return {}; } };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, () => {}) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    const status = () => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: other, members, roster: served,
      devices: [recordOf(me1, me), recordOf(h1, other)] });
    await engine.update(status());
    await engine.noteClaim(h1.id, { v: 3, h: await hashRosterBody(v3.body), s: v3.head });
    await until(() => !!engine.rosterBehind?.failed);
    served = v2;
    await engine.update(status());
    expect(engine.verifiedRoster.signature).toBe(v2.signature);
    expect(engine.rosterBehind?.claim.v).toBe(3);
    expect(engine.rosterHeld()).toBe(true);
    await engine.close();
  });
});

// The documented residual (SECURITY.md, roster gossip): a claim holds this device only when its head is signed by the
// host of the roster this device holds. After a host transfer the room service hides from it, a later change (a removal
// included) reaches this device only through the room service; the staleness window bounds it.
describe('roster gossip does not cross a host transfer this device has not seen (documented residual)', () => {
  async function setup(transfer: boolean) {
    fakeStorage.records.clear();
    const me1 = await self();
    const h1 = await withEnc(await keyPair()), h2 = await withEnc(await keyPair()), gone = await withEnc(await keyPair());
    const h2Member = crypto.randomUUID();
    const all = [entryOf(me1, me), entryOf(h1, other), entryOf(h2, h2Member), entryOf(gone, other)];
    const v1 = await rosterBy(h1, 1, all);
    // v2: the cross-member handoff to h2 (signed by h1), or a plain renewal by h1.
    const v2 = await rosterBy(h1, 2, all, { prev: v1, ...(transfer ? { hostId: h2.id } : {}) });
    // v3: the host of v2 removes `gone`.
    const v3 = await rosterBy(transfer ? h2 : h1, 3, all.filter(e => e.id !== gone.id), { prev: v2, removed: [{ id: gone.id, at: Date.now(), revoked: true }] });
    const api = { command: async (action: string) => { if (action === 'roster-chain') throw Object.assign(new Error('nf'), { status: 404 }); return {}; } };
    const engine = new BrowserPeers(api as never, roomId, local.id, 'local-session', () => {}, () => {}) as any;
    engine.fenced(await claimFence(`owner:${local.id}:${roomId}`));
    await engine.load();
    const enqueued: string[][] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(_p: unknown, o: any) { enqueued.push(o.recipients.map((r: RosterEntry) => r.id)); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay; engine.createRelayClient = () => fakeRelay;
    // The room service keeps serving v1.
    await engine.update({ roomId, title: 'Room', epoch: 'e', hostOnline: false, deviceId: local.id, memberId: me, ownerId: other,
      members: [...members, { id: h2Member, name: 'Host2', role: 'human' }], roster: v1,
      devices: [recordOf(me1, me), recordOf(h1, other), recordOf(h2, h2Member), recordOf(gone, other)] });
    // h2, which v1 lists under another member, says in its signed hello or envelope that it holds v3, with v3's head.
    await engine.noteClaim(h2.id, { v: 3, h: await hashRosterBody(v3.body), s: v3.head });
    await Bun.sleep(20);
    return { engine, enqueued, gone };
  }

  test('without a transfer, the claim proves under the host this device knows and holds it', async () => {
    const { engine } = await setup(false);
    expect(engine.rosterHeld()).toBe(true);
    await engine.close();
  });

  test('across a transfer the service hides, the same claim proves nothing: no hold, and the removed device still gets relay copies until the roster goes stale', async () => {
    const { engine, enqueued, gone } = await setup(true);
    expect(engine.rosterBehind).toBeUndefined();
    expect(engine.rosterHeld()).toBe(false);
    await engine.send('after the removal');
    engine.flush();
    expect(enqueued.some(r => r.includes(gone.id))).toBe(true);
    await engine.close();
  });
});

// The upgrade from the released format (rosters with no head mark, no head and no admission times) when the room service
// refuses the host's first marked roster for a while: the host adopts it at once and builds on it, the times it signed
// stay as signed whenever the roster is delivered, members hold on the host's claim until the service serves it, and no
// roster without the mark is taken after it.
describe('the upgrade from the released format, against a service that refuses the first marked roster, then takes it', () => {
  /** A roster as the release before head marks signed it: no `hv`, no head, no admission times, no members, no capability statements. */
  const legacyBy = async (host: Dev, version: number, devices: RosterEntry[], at: number, prev?: SignedRoster): Promise<SignedRoster> => {
    const body = canonicalize({ v: 1 as const, room: roomId, version, prev: prev ? await hashRosterBody(prev.body) : '', at, host: host.id,
      devices: devices.map(({ admittedAt: _, cap: _c, ...d }) => d).sort((a, b) => a.id.localeCompare(b.id)), removed: [] });
    return { body, signature: await host.sign(body) };
  };
  const timesOf = (r: SignedRoster) => Object.fromEntries(r.body.devices.map(d => [d.id, d.admittedAt]));
  const third = crypto.randomUUID();

  for (const reload of [false, true]) {
    test(`the host adopts its first marked roster at once and signs the next change on top of it; the times are those it signed; members hold until the service takes them${reload ? ', across a reload between signing and delivery' : ''}`, async () => {
      fakeStorage.records.clear();
      const me1 = await self(), member = await withEnc(await keyPair()), extra = await withEnc(await keyPair()), quiet = await withEnc(await keyPair());
      // This host's clock: an hour back while it signs, so that the delivery comes an hour later (a roster is never
      // taken dated ahead of the clock of the device that checks it).
      let clock = Date.now() - 3_600_000;
      const signedAt = clock - 60_000;
      const l1 = await legacyBy(me1, 1, [entryOf(me1, me), entryOf(member, other), entryOf(extra, other), entryOf(quiet, third)], signedAt);
      const svc = service(l1);
      // The service's join times: one before the legacy roster, one it reports after it (capped at the roster's date),
      // and a member it has none for (given the roster's date).
      let joined: Record<string, number | undefined> = { [me]: 5000, [other]: signedAt + 600_000, [third]: undefined };
      const memberList = () => [...members, { id: third, name: 'Third', role: 'human' }].map(m => ({ ...m, ...(joined[m.id] !== undefined ? { joinedAt: joined[m.id] } : {}) }));
      const deviceRecords = (devices: Dev[]) => devices.map(d => {
        const memberId = d.id === local.id ? me : d.id === quiet.id ? third : other;
        const { admittedAt: _, ...record } = recordOf(d, memberId);
        return memberId === third ? record : { ...record, admittedAt: 1 };
      });
      const status = (roster: SignedRoster | undefined, devices = [me1, member, extra, quiet]) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
        memberId: me, ownerId: me, members: memberList(), roster, devices: deviceRecords(devices) });
      // Both devices kept the legacy roster under the release before (a device takes one only from its own history).
      fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [l1]);
      fakeStorage.records.set(`roster-anchor-host:${local.id}:${roomId}`, local.id);
      fakeStorage.records.set(`roster-history:${member.id}:${roomId}`, [l1]);
      fakeStorage.records.set(`roster-anchor-host:${member.id}:${roomId}`, local.id);
      let host = await hostEngine(svc.api, () => clock);
      // It anchors the chain, and trusts nobody: it lists devices without a capability statement.
      expect(host.engine.rosterAnchor.signature).toBe(l1.signature);
      expect(host.engine.verifiedRoster).toBeUndefined();
      await pass(host.engine, status(svc.stored));
      // Signed, marked, and adopted at once, while the service refuses it.
      const v2 = host.engine.verifiedRoster as SignedRoster;
      expect(v2.body.version).toBe(2);
      expect(v2.body.hv).toBe(1);
      expect(typeof v2.head).toBe('string');
      expect(v2.body.prev).toBe(await hashRosterBody(l1.body));
      expect(timesOf(v2)).toEqual({ [me1.id]: 5000, [member.id]: signedAt, [extra.id]: signedAt, [quiet.id]: signedAt });
      expect((await verifyRoster(v2, { roomId, previous: l1, legacy: true, expectedHostPin: local.id })).ok).toBe(true);
      expect(host.engine.unpublished.map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
      expect(svc.published.length).toBeGreaterThan(0);
      expect(svc.stored!.signature).toBe(l1.signature);
      if (reload) {
        await host.engine.close();
        // Gone before the kept history was written: only the record of what it signed has v2.
        fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [l1]);
        host = await hostEngine(svc.api, () => clock);
        expect(host.engine.verifiedRoster.signature).toBe(v2.signature);
      }
      // The service now reports other join times, and the clock moves on: nothing about v2 changes, and nothing is signed again.
      joined = { [me]: 1, [other]: 1, [third]: 1 };
      clock = Date.now();
      await pass(host.engine, status(svc.stored));
      expect(host.engine.verifiedRoster.signature).toBe(v2.signature);
      // A real change while v2 is unsent: signed on top of it, with v2's times carried.
      await host.engine.noteRemoval({ deviceId: extra.id });
      await pass(host.engine, status(svc.stored, [me1, member, quiet]));
      const v3 = host.engine.verifiedRoster as SignedRoster;
      expect(v3.body.version).toBe(3);
      expect(v3.body.hv).toBe(1);
      expect(v3.body.prev).toBe(await hashRosterBody(v2.body));
      expect(timesOf(v3)).toEqual({ [me1.id]: 5000, [member.id]: signedAt, [quiet.id]: signedAt });
      expect(host.engine.unpublished.map((r: SignedRoster) => r.body.version)).toEqual([2, 3]);
      // A member's page, holding the legacy roster from the service, hears the host's claim to v3: it holds, trusting neither v2 nor v3.
      const memberEngine = new BrowserPeers({ command: svc.api.command } as never, roomId, member.id, 'member-session', () => {}, () => {}) as any;
      memberEngine.fenced(await claimFence(`owner:${member.id}:${roomId}`));
      await memberEngine.load();
      const memberStatus = (roster: SignedRoster | undefined) => ({ ...status(roster, [me1, member, quiet]), deviceId: member.id, memberId: other });
      await memberEngine.update(memberStatus(svc.stored));
      expect(memberEngine.rosterAnchor.signature).toBe(l1.signature);
      expect(memberEngine.verifiedRoster).toBeUndefined();
      await memberEngine.noteClaim(local.id, await host.engine.rosterClaim());
      await until(() => !!memberEngine.rosterBehind?.failed);
      expect(memberEngine.rosterHeld()).toBe(true);
      expect(memberEngine.rosterAnchor.signature).toBe(l1.signature);
      expect(memberEngine.verifiedRoster).toBeUndefined();
      expect(memberEngine.trust.entries).toEqual([]);
      expect((await memberEngine.prepareStatus(memberStatus(svc.stored))).trust.behind).toBe(true);
      // The service takes them, in order, as signed: the same times, an hour after they were signed.
      svc.mode = 'take';
      await pass(host.engine, status(svc.stored, [me1, member, quiet]));
      expect(svc.kept.map(r => r.body.version)).toEqual([1, 2, 3]);
      expect(svc.kept[1]!.signature).toBe(v2.signature);
      expect(svc.stored!.signature).toBe(v3.signature);
      expect(host.engine.unpublished).toEqual([]);
      const versions = new Map<number, Set<string>>();
      for (const r of svc.published) versions.set(r.body.version, (versions.get(r.body.version) ?? new Set()).add(r.signature));
      expect([...versions.values()].every(s => s.size === 1)).toBe(true);
      // The member converges on the host's roster, with the times the host signed, and the hold ends.
      await memberEngine.update(memberStatus(svc.stored));
      expect(memberEngine.verifiedRoster.signature).toBe(v3.signature);
      expect(timesOf(memberEngine.verifiedRoster)).toEqual(timesOf(v3));
      expect(memberEngine.rosterHeld()).toBe(false);
      // No roster without the mark is taken after a marked one: not by a verifier, the member, or the host.
      const l4 = await legacyBy(me1, 4, v3.body.devices, clock, v3);
      expect((await verifyRoster(l4, { roomId, previous: v3, legacy: true })).ok).toBe(false);
      await memberEngine.update(memberStatus(l4));
      expect(memberEngine.verifiedRoster.signature).toBe(v3.signature);
      await pass(host.engine, status(l4, [me1, member, quiet]));
      expect(host.engine.verifiedRoster.body.version).not.toBe(4);
      expect(host.engine.verifiedRoster.body.hv).toBe(1);
      await memberEngine.close();
      await host.engine.close();
    });
  }
});

describe('nothing the room service alone reports makes the host sign, and the host removes at once (review round 5)', () => {
  async function hostRoom(extra: Dev[]) {
    fakeStorage.records.clear();
    const me1 = await self();
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), ...extra.map(d => entryOf(d, other))], { at: Date.now() });
    const statusOf = (roster: SignedRoster | undefined, records: unknown[]) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
      memberId: me, ownerId: me, members, roster, devices: records });
    return { me1, v1, statusOf };
  }
  function relayOf(engine: any) {
    const enqueued: string[][] = [];
    const fakeRelay = { isConnected: () => true, pendingPrimaryCount: 0, currentFileInFlightBytes: 0, start() {}, stop() {}, ackCursor() {},
      enqueuePacket(_p: unknown, o: any) { enqueued.push(o.recipients.map((r: RosterEntry) => r.id)); return crypto.randomUUID(); } };
    engine.relayClient = fakeRelay; engine.createRelayClient = () => fakeRelay;
    return enqueued;
  }
  /** A direct connection to `id`, as an open one looks to the engine. */
  const openPeer = (engine: any, id: string) => engine.peers.set(id, { pc: { close() {}, connectionState: 'connected', iceConnectionState: 'connected' }, session: 's', channel: { readyState: 'open' }, started: 0 });

  test('PoC r5: a service flipping a device\'s wakeable flag while it fails every publish makes the host sign nothing; a removal then takes effect at once and is signed', async () => {
    const g = await withEnc(await keyPair());
    const { me1, v1, statusOf } = await hostRoom([g]);
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    const enqueued = relayOf(engine);
    const flip = (on: boolean) => statusOf(svc.stored, [recordOf(me1, me), { ...recordOf(g, other), ...(on ? { wakeable: true } : {}) }]);
    await pass(engine, flip(false));
    for (let i = 1; i <= 70; i++) await pass(engine, flip(i % 2 === 1));
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    expect(engine.unpublished).toEqual([]);
    expect(svc.published).toEqual([]);
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id)).toEqual([g.id]);
    openPeer(engine, g.id);
    // The host removes g: out of its trust, its relay recipients and its connections at once, before any roster.
    await engine.noteRemoval({ deviceId: g.id });
    expect(engine.trust.has(g.id)).toBe(false);
    expect(engine.relayRecipients()).toEqual([]);
    expect(engine.peers.has(g.id)).toBe(false);
    await engine.changeTask({ title: 'Plan after removing g' });
    expect(enqueued.some(r => r.includes(g.id))).toBe(false);
    // And the removal is signed (a membership change), whatever the service keeps listing.
    await pass(engine, flip(true));
    expect(engine.verifiedRoster.body.version).toBe(2);
    expect(engine.verifiedRoster.body.removed.map((r: { id: string }) => r.id)).toEqual([g.id]);
    expect(engine.trust.has(g.id)).toBe(false);
    await engine.close();
  }, 30_000);

  test('round 7: removals this host recorded that cannot be read hold it, sign no roster, and take no removal over them, until they read again', async () => {
    const g = await withEnc(await keyPair());
    fakeStorage.records.clear();
    const me1 = await self();
    // Due for its renewal: a host that could sign would.
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(g, other)], { at: Date.now() - ROSTER_REFRESH_MS - 60_000 });
    const statusOf = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
      memberId: me, ownerId: me, members, roster, devices: [recordOf(me1, me), recordOf(g, other)] });
    const svc = service(v1);
    svc.mode = 'take';
    const removalsKey = `roster-removals:${local.id}:${roomId}`;
    fakeStorage.records.set(removalsKey, { not: 'a list' });
    const { engine } = await hostEngine(svc.api);
    const enqueued = relayOf(engine);
    for (let i = 0; i < 3; i++) await pass(engine, statusOf(svc.stored));
    expect(engine.removalsUnreadable).toBe(true);
    expect(engine.rosterHeld()).toBe(true);
    expect(engine.relayRecipients()).toEqual([]);
    expect(svc.published).toEqual([]);
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    await engine.changeTask({ title: 'Plan while held' });
    expect(enqueued.some(r => r.includes(g.id))).toBe(false);
    // A removal is refused, and the record it could not read is left as it was.
    await expect(engine.noteRemoval({ deviceId: g.id })).rejects.toMatchObject({ code: 'removals-unreadable' });
    expect(fakeStorage.records.get(removalsKey)).toEqual({ not: 'a list' });
    // Readable again: read at the next status, the host sends and signs again, and a removal is taken.
    fakeStorage.records.set(removalsKey, []);
    await pass(engine, statusOf(svc.stored));
    expect(engine.removalsUnreadable).toBe(false);
    expect(engine.rosterHeld()).toBe(false);
    expect(svc.stored!.body.version).toBeGreaterThan(1);
    await engine.noteRemoval({ deviceId: g.id });
    expect((fakeStorage.records.get(removalsKey) as { id: string }[]).map(r => r.id)).toEqual([g.id]);
    // Past the service's history (a link needed, or another host), the host authors nothing: another device may have
    // signed the rosters since (peers.ts authorHeld). Only its own unreadable removals let a held host record its work.
    engine.rosterRelink = true;
    await expect(engine.changeTask({ title: 'Plan past the history' })).rejects.toMatchObject({ code: 'room-held' });
    engine.rosterRelink = false;
    await engine.close();
  }, 30_000);

  test('round 10: holding no roster after its kept rosters could not be read, the host refuses a member removal and records a device removal; a device of another member records none', async () => {
    const g = await withEnc(await keyPair());
    fakeStorage.records.clear();
    const removalsKey = `roster-removals:${local.id}:${roomId}`;
    fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, { not: 'a list' });
    fakeStorage.records.set(`roster-anchor-host:${local.id}:${roomId}`, local.id);
    const { engine } = await hostEngine(service(undefined).api);
    expect(engine.rosterAnchor).toBeUndefined();
    expect(engine.rosterHistoryUnreadable).toBe(true);
    engine.status = { roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me, members, devices: [recordOf(await self(), me), recordOf(g, other)] };
    await expect(engine.noteRemoval({ memberId: other })).rejects.toMatchObject({ code: 'roster-history-unreadable' });
    expect(fakeStorage.records.get(removalsKey)).toBeUndefined();
    await engine.noteRemoval({ deviceId: g.id });
    expect((fakeStorage.records.get(removalsKey) as { id: string }[]).map(r => r.id)).toEqual([g.id]);
    // Not the host's member: nothing recorded (the room service refuses its removal).
    fakeStorage.records.delete(removalsKey);
    engine.localRemovals = [];
    engine.status = { ...engine.status, memberId: other };
    await engine.noteRemoval({ deviceId: g.id });
    expect(fakeStorage.records.get(removalsKey)).toBeUndefined();
    await engine.close();
  }, 30_000);

  test('round 10: a device the host removed and admitted again that the roster keeps waiting ends its removal at once, so the admission lapsing removes nothing again', async () => {
    const g = await withEnc(await keyPair());
    fakeStorage.records.clear();
    const me1 = await self();
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me)], { at: Date.now() - 60_000 });
    // g shows no capability statement: a roster that knows it keeps it waiting.
    const statusOf = (roster: SignedRoster | undefined) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
      memberId: me, ownerId: me, members, roster, devices: [recordOf(me1, me), { ...recordOf(g, other), cap: undefined }] });
    const svc = service(v1);
    svc.mode = 'take';
    let clock = Date.now();
    const { engine } = await hostEngine(svc.api, () => clock);
    await pass(engine, statusOf(svc.stored));
    await engine.noteRemoval({ deviceId: g.id });
    expect(engine.localRemovals.map((r: { id: string }) => r.id)).toEqual([g.id]);
    clock += 1_000;
    await engine.vouch({ device: { id: g.id, publicKey: g.publicKey }, decided: true, member: { memberId: other, role: 'human' } });
    const knows = () => (engine.verifiedRoster.body.waiting ?? []).some((e: RosterEntry) => e.id === g.id);
    for (let i = 0; i < 20 && !(knows() && !engine.localRemovals.length); i++) { clock += 3_000; await pass(engine, statusOf(svc.stored)); await until(() => !engine.certifying); }
    expect(knows()).toBe(true);
    expect(engine.verifiedRoster.body.devices.some((e: RosterEntry) => e.id === g.id)).toBe(false);
    expect(engine.localRemovals).toEqual([]);
    // Fifteen days on, the vouch lapses (VOUCH_TTL_MS); the removal it reversed does not come back.
    clock += 15 * 24 * 3_600_000;
    for (let i = 0; i < 3; i++) { clock += 3_000; await pass(engine, statusOf(svc.stored)); await until(() => !engine.certifying); }
    expect(engine.vouches).toEqual([]);
    expect(engine.localRemovals).toEqual([]);
    expect(knows()).toBe(true);
    expect(engine.verifiedRoster.body.removed.some((r: { id: string }) => r.id === g.id)).toBe(false);
    await engine.close();
  }, 60_000);

  test('round 10: an admission the host decides after a removal is dated after it, even with its clock set back in between', async () => {
    const g = await withEnc(await keyPair());
    fakeStorage.records.clear();
    const me1 = await self();
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(g, other)], { at: Date.now() - 60_000 });
    const svc = service(v1);
    let clock = Date.now();
    const { engine } = await hostEngine(svc.api, () => clock);
    await pass(engine, { roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me, members, roster: v1, devices: [recordOf(me1, me), recordOf(g, other)] });
    await engine.noteRemoval({ deviceId: g.id });
    const removedAt = engine.localRemovals[0].at;
    clock -= 3_600_000;
    await engine.vouch({ device: { id: g.id, publicKey: g.publicKey }, decided: true, member: { memberId: other, role: 'human' } });
    expect(engine.vouches.find((v: { device?: { id: string } }) => v.device?.id === g.id)?.at).toBe(removedAt + 1);
    expect(engine.removedHere(engine.verifiedRoster).ids.has(g.id)).toBe(false);
    await engine.close();
  }, 30_000);

  test('ten minutes of a service flipping wakeable with every publish failing signs no more rosters than ten quiet minutes (only the renewal)', async () => {
    const g = await withEnc(await keyPair());
    const run = async (flipping: boolean) => {
      const { me1, v1, statusOf } = await hostRoom([g]);
      const svc = service(v1);
      let clock = Date.now();
      const { engine } = await hostEngine(svc.api, () => clock);
      for (let t = 0; t <= 10 * 60_000; t += 2_500) {
        clock += 2_500;
        await pass(engine, statusOf(svc.stored, [recordOf(me1, me), { ...recordOf(g, other), ...(flipping && (t / 2_500) % 2 ? { wakeable: true } : {}) }]));
      }
      const signed = engine.verifiedRoster.body.version - 1;
      const sent = new Set(svc.published.map(r => r.signature)).size;
      await engine.close();
      return { signed, sent };
    };
    const quiet = await run(false), flipped = await run(true);
    expect(quiet).toEqual({ signed: 1, sent: 1 });
    expect(flipped).toEqual(quiet);
  }, 60_000);

  test(`a removal at ${MAX_LOCAL_ROSTER_HISTORY} unsent rosters signs nothing, stays full, and still stops traffic to the device from the host at once`, async () => {
    const g = await withEnc(await keyPair());
    const { me1, v1, statusOf } = await hostRoom([g]);
    const chain: SignedRoster[] = [];
    let prev = v1;
    for (let v = 2; v <= MAX_LOCAL_ROSTER_HISTORY + 1; v++) { prev = await rosterBy(me1, v, [entryOf(me1, me), entryOf(g, other)], { prev }); chain.push(prev); }
    fakeStorage.records.set(`roster-history:${local.id}:${roomId}`, [v1]);
    fakeStorage.records.set(`roster-anchor-host:${local.id}:${roomId}`, local.id);
    fakeStorage.records.set(`roster-unpublished:${local.id}:${roomId}`, chain);
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    const enqueued = relayOf(engine);
    const both = statusOf(svc.stored, [recordOf(me1, me), recordOf(g, other)]);
    await pass(engine, both);
    expect(engine.verifiedRoster.signature).toBe(chain.at(-1)!.signature);
    expect(engine.relayRecipients().map((e: RosterEntry) => e.id)).toEqual([g.id]);
    openPeer(engine, g.id);
    await engine.noteRemoval({ deviceId: g.id });
    expect(engine.trust.has(g.id)).toBe(false);
    expect(engine.relayRecipients()).toEqual([]);
    expect(engine.peers.has(g.id)).toBe(false);
    for (let i = 0; i < 3; i++) await pass(engine, both);
    expect(engine.verifiedRoster.signature).toBe(chain.at(-1)!.signature);
    expect((await engine.prepareStatus(both)).trust.unpublished).toBe('full');
    expect(engine.trust.has(g.id)).toBe(false);
    await engine.changeTask({ title: 'Plan after removing g' });
    expect(enqueued.some(r => r.includes(g.id))).toBe(false);
    await engine.close();
  }, 30_000);

  test('work queued for a device before the host removes it, and work queued after, reaches only the others: what the host sends never addresses it (sender side)', async () => {
    const g = await withEnc(await keyPair()), h = await withEnc(await keyPair());
    const { me1, v1, statusOf } = await hostRoom([g, h]);
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    // A real relay client whose socket has not come up yet: what the host sends waits in it, encrypted when it goes.
    const relay = new RelayClient({ origin: 'http://127.0.0.1:1', roomId, deviceId: local.id, publicKey: local.publicKey, sign: localSign });
    (relay as any).isConnected = () => true;
    const refused: string[] = [];
    (relay as any).options.onRejected = (id: string) => refused.push(id);
    engine.relayClient = relay; engine.createRelayClient = () => relay;
    const all = statusOf(svc.stored, [recordOf(me1, me), recordOf(g, other), recordOf(h, other)]);
    await pass(engine, all);
    /** The devices each frame waiting in the relay client is encrypted for, as it would go out now. */
    const addressed = async () => {
      const queue = [...(relay as any).primaryQueue, ...(relay as any).fileQueue];
      return Promise.all(queue.map(async item => Object.keys((await (relay as any).resolveEnvelope(item)).envelope.to).sort()));
    };
    const file = new TextEncoder().encode('notes for the room');
    await engine.send('Before the removal', undefined, [{ ref: await attachmentRef(file, 'notes.txt'), bytes: file }]);
    await engine.changeTask({ title: 'Plan before the removal' });
    const before = await addressed();
    expect(before.length).toBeGreaterThanOrEqual(2);
    expect(before.every(to => to.includes(g.id) && to.includes(h.id))).toBe(true);
    // A frame for g alone (a receipt, say) waiting too.
    relay.enqueuePacket({ kind: 'note' }, { ...engine.rosterStamp(engine.verifiedRoster), lane: 'primary', recipients: [engine.trust.get(g.id)] });
    // The host removes g, the service refusing every roster write: no pass in between.
    await engine.noteRemoval({ deviceId: g.id });
    expect(svc.published.every(r => r.body.devices.some((d: RosterEntry) => d.id === g.id))).toBe(true);
    await engine.send('After the removal', undefined, [{ ref: await attachmentRef(file, 'notes-2.txt'), bytes: file }]);
    await engine.changeTask({ title: 'Plan after the removal' });
    const after = await addressed();
    expect(after.length).toBeGreaterThanOrEqual(before.length + 2);
    expect(after.some(to => to.includes(g.id))).toBe(false);
    expect(after.every(to => to.includes(h.id))).toBe(true);
    expect(refused).toHaveLength(1);
    await engine.close();
  }, 30_000);

  test('a removal the service reports for a device the host never trusted or admitted is no change; one for a device it trusts is', async () => {
    const g = await withEnc(await keyPair());
    const { me1, v1, statusOf } = await hostRoom([g]);
    const svc = service(v1);
    svc.mode = 'take';
    const { engine } = await hostEngine(svc.api);
    // Real keys (the service's records are screened: an id must be its key's hash), never in this room's rosters.
    const madeUp = (d: { id: string; publicKey: string }) => ({ id: d.id, publicKey: d.publicKey, label: 'd', memberId: other, admittedAt: 1, retiredAt: 1, revoked: true });
    for (let i = 0; i < 5; i++) {
      await pass(engine, { ...statusOf(svc.stored, [recordOf(me1, me), recordOf(g, other)]), formerDevices: [madeUp(await keyPair())] });
    }
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    await pass(engine, { ...statusOf(svc.stored, [recordOf(me1, me)]), formerDevices: [madeUp(g)] });
    expect(engine.verifiedRoster.body.version).toBe(2);
    expect(engine.verifiedRoster.body.removed.map((r: { id: string }) => r.id)).toEqual([g.id]);
    await engine.close();
  });

  test('an encryption key the service shows again (an older binding, or the same one signed again) is no change; a newer one the device signed is', async () => {
    const g = await withEnc(await keyPair());
    const { me1, v1, statusOf } = await hostRoom([g]);
    const svc = service(v1);
    svc.mode = 'take';
    const { engine } = await hostEngine(svc.api);
    const resigned = { ...g, encSig: await signEncBinding(g.sign, { room: roomId, deviceId: g.id, enc: g.enc, encVersion: 1 }) };
    expect(resigned.encSig).not.toBe(g.encSig);
    for (const shown of [resigned, g, resigned]) await pass(engine, statusOf(svc.stored, [recordOf(me1, me), recordOf(shown, other)]));
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    const enc2 = await exportRawPublicKey((await generateEncKeyPair(true)).publicKey);
    // With a capability statement for the new key: the one for the old key does not cover it.
    const rotated = { ...g, enc: enc2, encVersion: 2, encSig: await signEncBinding(g.sign, { room: roomId, deviceId: g.id, enc: enc2, encVersion: 2 }), cap: await capOf(g, enc2, 2) };
    await pass(engine, statusOf(svc.stored, [recordOf(me1, me), recordOf(rotated, other)]));
    expect(engine.verifiedRoster.body.version).toBe(2);
    expect(engine.verifiedRoster.body.devices.find((d: RosterEntry) => d.id === g.id)?.encVersion).toBe(2);
    // The older binding shown again does not take it back.
    await pass(engine, statusOf(svc.stored, [recordOf(me1, me), recordOf(g, other)]));
    expect(engine.verifiedRoster.body.version).toBe(2);
    await engine.close();
  });
});

describe('a roster counts as delivered only on the roster itself (review round 5 L1)', () => {
  async function removedRoom() {
    fakeStorage.records.clear();
    const me1 = await self(), g = await withEnc(await keyPair()), stranger = await withEnc(await keyPair());
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(g, other)], { at: Date.now() });
    const statusOf = (roster: unknown) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
      memberId: me, ownerId: me, members, roster, devices: [recordOf(me1, me), recordOf(g, other)] });
    return { me1, g, stranger, v1, statusOf };
  }

  test('an answer naming only a high version, a copy of the roster under another version, or a successor nobody verifiable signed: refused, counted, and said', async () => {
    const { me1, g, stranger, v1, statusOf } = await removedRoom();
    let answer: (roster: SignedRoster) => unknown = () => ({ roster: { body: { version: 1e9 } } });
    const sent: SignedRoster[] = [];
    const api = { command: async (action: string, _room: string, payload: any) => {
      if (action === 'roster-publish') { sent.push(payload.roster); return answer(payload.roster); }
      if (action === 'roster-chain') throw Object.assign(new Error('Not found'), { status: 404 });
      return {};
    } };
    const { engine } = await hostEngine(api);
    await pass(engine, statusOf(v1));
    await engine.noteRemoval({ deviceId: g.id });
    await pass(engine, statusOf(v1));
    const v2 = engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    const shapes: ((roster: SignedRoster) => unknown)[] = [
      () => ({ roster: { body: { version: 1e9 } } }),
      r => ({ roster: { ...r, body: { ...r.body, version: 1e9 } } }),
      r => ({ roster: { ...r, signature: v1.signature } }),
      () => ({}),
    ];
    const forgedNext = await rosterBy(stranger, 3, [entryOf(me1, me), entryOf(stranger, other)], { prev: v2, hostId: stranger.id });
    shapes.push(() => ({ roster: forgedNext }));
    for (const shape of shapes) {
      answer = shape;
      for (let i = 0; i < UNPUBLISHED_NOTICE_AFTER; i++) await pass(engine, statusOf(v1));
      expect(engine.unpublished.map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
      expect((await engine.prepareStatus(statusOf(v1))).trust.unpublished).toBe('retrying');
    }
    // Served, not answered: a version alone, or a successor that does not verify, cuts nothing either.
    answer = () => ({});
    for (const served of [{ ...v2, body: { ...v2.body, version: 1e9 } }, forgedNext]) {
      await pass(engine, statusOf(served));
      expect(engine.unpublished.map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
    }
    // The roster itself, answered or served, is delivered.
    answer = r => ({ roster: r });
    await pass(engine, statusOf(v1));
    expect(engine.unpublished).toEqual([]);
    expect((await engine.prepareStatus(statusOf(v2))).trust.unpublished).toBeUndefined();
    expect(new Set(sent.map(r => r.signature))).toEqual(new Set([v2.signature]));
    await engine.close();
  });

  test('served after a handoff: the new host\'s verified successor delivers a persisted handoff; CAS-first transfer rejects on 503 without local lockout', async () => {
    const { me1, g, v1, statusOf } = await removedRoom();
    const api = { command: async (action: string) => {
      if (action === 'roster-publish' || action === 'transfer-host') throw Object.assign(new Error('Service unavailable'), { status: 503 });
      if (action === 'roster-chain') throw Object.assign(new Error('Not found'), { status: 404 });
      return {};
    } };
    const { engine } = await hostEngine(api);
    const g2 = { ...g };
    await pass(engine, { ...statusOf(v1), devices: [recordOf(me1, me), recordOf(g2, other)] });
    // Strict CAS-first: 503 on transfer-host leaves old host intact at v1 (zero local adoption/lockout).
    await expect(engine.publishHostTransfer(g.id)).rejects.toMatchObject({ code: 'host-transfer-unsent' });
    expect(engine.verifiedRoster.signature).toBe(v1.signature);
    expect(engine.unpublished).toEqual([]);
    // If a pre-fix persisted unpublished handoff v2 exists, the new host's verified successor v3 delivers it via holds().
    const handoff = await rosterBy(me1, 2, v1.body.devices, { prev: v1, hostId: g.id });
    engine.unpublished = [handoff];
    await engine.verifyIncomingRoster({ ...statusOf(handoff), devices: [recordOf(me1, me), recordOf(g2, other)] });
    expect(engine.verifiedRoster.body.host).toBe(g.id);
    const next = await rosterBy(g, 3, handoff.body.devices, { prev: handoff, hostId: g.id });
    await pass(engine, { ...statusOf(next), devices: [recordOf(me1, me), recordOf(g2, other)] });
    expect(engine.unpublished).toEqual([]);
    await engine.close();
  });

  test('the older-roster notice is held back only for the very roster this device kept, not for anything under its version', async () => {
    const { me1, g, v1, statusOf } = await removedRoom();
    const svc = service(v1);
    const { engine, errors } = await hostEngine(svc.api);
    await pass(engine, statusOf(v1));
    await engine.noteRemoval({ deviceId: g.id });
    await pass(engine, statusOf(v1));
    expect(engine.verifiedRoster.body.version).toBe(2);
    const before = errors.length;
    await pass(engine, statusOf(v1));
    expect(errors.length).toBe(before);
    const forged = { ...v1, body: { ...v1.body, at: v1.body.at + 1 } };
    await pass(engine, statusOf(forged));
    expect(errors.slice(before).some(e => e.includes('Ignored an older room roster (version 1)'))).toBe(true);
    await engine.close();
  });
});

describe('a removal of a member takes out what the host admitted for it and no roster lists yet (review round 5)', () => {
  test('a device and an agent admitted for the member, held back by the service until after the removal, are never listed', async () => {
    fakeStorage.records.clear();
    const me1 = await self(), them1 = await withEnc(await keyPair()), pending = await withEnc(await keyPair()), bot = await withEnc(await keyPair());
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), entryOf(them1, other)], { at: Date.now() });
    const svc = service(v1);
    svc.mode = 'take';
    const { engine } = await hostEngine(svc.api);
    const withBot = [...members, { id: 'bot', name: 'Bot', role: 'agent', operatorId: other }];
    const statusOf = (records: unknown[]) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id,
      memberId: me, ownerId: me, members: withBot, roster: svc.stored, devices: records });
    await pass(engine, statusOf([recordOf(me1, me), recordOf(them1, other)]));
    // The host admits another device of the member (a companion request) and an agent it operates; the service lists neither.
    await engine.vouch({ device: { id: pending.id, publicKey: pending.publicKey }, decided: true, member: { memberId: other, role: 'human' } });
    await engine.vouch({ device: { id: bot.id, publicKey: bot.publicKey }, decided: true, member: { memberId: 'bot', role: 'agent', operatorId: other } });
    await engine.noteRemoval({ memberId: other });
    expect(engine.localRemovals.map((r: { id: string }) => r.id).sort()).toEqual([them1.id, pending.id, bot.id].sort());
    expect(engine.vouches.some((v: any) => v.device && [pending.id, bot.id].includes(v.device.id))).toBe(false);
    // The service lists them now, under the removed member and its agent.
    await pass(engine, statusOf([recordOf(me1, me), recordOf(pending, other), { ...recordOf(bot, 'bot') }]));
    const v2 = engine.verifiedRoster as SignedRoster;
    expect(v2.body.version).toBe(2);
    expect(v2.body.devices.map(d => d.id)).toEqual([local.id]);
    expect(v2.body.removed.map(r => r.id).sort()).toEqual([them1.id, pending.id, bot.id].sort());
    await pass(engine, statusOf([recordOf(me1, me), recordOf(pending, other), { ...recordOf(bot, 'bot') }]));
    expect(engine.verifiedRoster.body.devices.map((d: RosterEntry) => d.id)).toEqual([local.id]);
    await engine.close();
  });
});

describe('frames already in the relay transport go only to devices still trusted as they leave (review round 5, sender side)', () => {
  const relayUrl = 'ws://127.0.0.1:1/api/relay/v1';
  /** The engine's relay client, real, over `relay`; the ids of the frames it is handed, in order. */
  function wire(engine: any, relay: TestRelay) {
    const queued: string[] = [];
    engine.createRelayClient = (opts: RelayClientOptions) => {
      const client = new RelayClient({ ...opts, WebSocket: relay.WebSocket, wssUpgradeTimeoutMs: 60_000, reconnectBaseMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000 });
      const enqueue = client.enqueuePacket.bind(client);
      client.enqueuePacket = (packet, options) => { const id = enqueue(packet, options); queued.push(id); return id; };
      return client;
    };
    return queued;
  }
  /**
   * One frame dispatched and left unanswered (it goes again after the socket drops: a retry), then a message and a task
   * queued while the transport is blocked; `remove` takes `gone` out; then the transport opens and the socket drops.
   * Every one of those frames reaches the two others, and nothing dispatched after the removal names `gone`.
   */
  async function across(engine: any, relay: TestRelay, queued: string[], gone: string, stay: string[], remove: () => Promise<void>) {
    await until(() => engine.relayClient?.isConnected() === true);
    expect(engine.relayClient.isConnected()).toBe(true);
    relay.accepting = false;
    const mark = queued.length;
    await engine.changeTask({ title: 'In flight when the device is removed' });
    await until(() => relay.frames.some(f => queued.slice(mark).includes(f.id)));
    const inFlight = relay.frames.find(f => queued.slice(mark).includes(f.id))!;
    expect(Object.keys(inFlight.to)).toContain(gone);
    relay.held = true;
    await engine.send('Waiting when the device is removed');
    await engine.changeTask({ title: 'Waiting when the device is removed' });
    const ours = queued.slice(mark);
    expect(ours.length).toBeGreaterThanOrEqual(3);
    await remove();
    const from = relay.frames.length;
    relay.accepting = true;
    relay.held = false;
    relay.drop();
    await until(() => ours.every(id => relay.since(from).some(f => f.id === id)));
    const sent = relay.since(from);
    expect(sent.some(f => f.to.includes(gone))).toBe(false);
    for (const id of ours) expect(sent.find(f => f.id === id)!.to).toEqual([...stay].sort());
    expect(sent.filter(f => f.id === inFlight.id)).toHaveLength(1);
  }

  test('the host removes a device, every roster write refused: the frames queued and the one in flight go to the two others only', async () => {
    const [g, h, k] = [await withEnc(await keyPair()), await withEnc(await keyPair()), await withEnc(await keyPair())];
    fakeStorage.records.clear();
    const me1 = await self();
    const v1 = await rosterBy(me1, 1, [entryOf(me1, me), ...[g, h, k].map(d => entryOf(d, other))], { at: Date.now() });
    const svc = service(v1);
    const { engine } = await hostEngine(svc.api);
    const relay = testRelay();
    const queued = wire(engine, relay);
    const status = { roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: me, members, roster: v1, relayUrl,
      devices: [recordOf(me1, me), ...[g, h, k].map(d => recordOf(d, other))] };
    await pass(engine, status);
    await across(engine, relay, queued, g.id, [h.id, k.id], async () => {
      await engine.noteRemoval({ deviceId: g.id });
      expect(svc.published.some(r => r.body.removed.some((e: { id: string }) => e.id === g.id))).toBe(false);
    });
    await engine.close();
  }, 30_000);

  test('a member adopts the host\'s roster that removes a device: the frames queued and the one in flight go to the two others only', async () => {
    const host = await withEnc(await keyPair());
    const [g, h] = [await withEnc(await keyPair()), await withEnc(await keyPair())];
    fakeStorage.records.clear();
    const me1 = await self();
    const listed = [entryOf(me1, me), entryOf(host, other), entryOf(g, other), entryOf(h, other)];
    const v1 = await rosterBy(host, 1, listed);
    const v2 = await rosterBy(host, 2, listed.filter(e => e.id !== g.id), { prev: v1, removed: [{ id: g.id, at: Date.now(), revoked: false }] });
    const { engine } = await hostEngine({ command: async () => ({}) });
    const relay = testRelay();
    const queued = wire(engine, relay);
    const status = (roster: SignedRoster, devices: Dev[]) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: other,
      members, roster, relayUrl, devices: [recordOf(me1, me), ...devices.map(d => recordOf(d, other))] });
    await engine.update(status(v1, [host, g, h]));
    expect(engine.verifiedRoster?.body.version).toBe(1);
    await across(engine, relay, queued, g.id, [host.id, h.id], async () => {
      await engine.update(status(v2, [host, g, h]));
      expect(engine.verifiedRoster.body.version).toBe(2);
    });
    await engine.close();
  }, 30_000);
  test('round 7: frames already queued wait while the device is held (a claimed gap here), then go once the hold ends', async () => {
    const host = await withEnc(await keyPair()), h = await withEnc(await keyPair());
    fakeStorage.records.clear();
    const me1 = await self();
    const v1 = await rosterBy(host, 1, [entryOf(me1, me), entryOf(host, other), entryOf(h, other)]);
    const { engine } = await hostEngine({ command: async () => ({}) });
    const relay = testRelay();
    const queued = wire(engine, relay);
    await engine.update({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: local.id, memberId: me, ownerId: other,
      members, roster: v1, relayUrl, devices: [recordOf(me1, me), recordOf(host, other), recordOf(h, other)] });
    await until(() => engine.relayClient?.isConnected() === true);
    // The transport blocked: the message waits in the relay client.
    relay.held = true;
    const mark = queued.length;
    await engine.send('Queued before the hold');
    const ours = queued.slice(mark);
    expect(ours.length).toBeGreaterThanOrEqual(1);
    const from = relay.frames.length;
    // The service claims the rosters in between are gone: the device needs a link, and holds.
    engine.rosterRelink = true;
    expect(engine.rosterHeld()).toBe(true);
    relay.held = false;
    await Bun.sleep(700);
    expect(relay.since(from).some(f => ours.includes(f.id))).toBe(false);
    // The hold ends (a chain that verifies was taken): the frame goes.
    engine.rosterRelink = false;
    await until(() => ours.every(id => relay.since(from).some(f => f.id === id)));
    expect(relay.since(from).filter(f => ours.includes(f.id)).every(f => f.to.includes(h.id))).toBe(true);
    await engine.close();
  }, 30_000);
});
