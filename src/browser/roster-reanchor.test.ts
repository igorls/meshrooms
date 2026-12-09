// A device whose roster fell out of the history the room service keeps (ROSTER_HISTORY_KEEP) cannot catch up from it:
// only once the service says the rosters in between are gone (its answer starts past the one asked for), and only for a
// roster that verifies on its own, does it look past its anchor (roster-check.ts judgePastHistory). Signed by the host it
// holds the room under, it takes it again only on a room link of that host just opened on it; signed by another host,
// it never takes it from a link (round 6 H1).
import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode } from './protocol';
import {
  canonicalize, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster,
  type RosterBody, type RosterEntry, type SignFn, type SignedRoster,
} from './relay-crypto';
import { judgeIncomingRoster, judgePastHistory, reanchorRoster } from './roster-check';
import { signDeviceCapability } from './roster-crypto';
import { ROSTER_STALE_MS } from './roster-trust';
import { BrowserPeers } from './peers';
import { freshPinOnce } from './source';
import { claimFence, identity, sign as localSign } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

const room = 'room-reanchor';
const KEEP = 2048;

type Dev = { id: string; signPub: string; sign: SignFn; encPub: string };
async function makeDevice(): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async value => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey) };
}
const entryOf = async (dev: Dev): Promise<RosterEntry> => ({ id: dev.id, sign: dev.signPub, enc: dev.encPub, encVersion: 1,
  encSig: await signEncBinding(dev.sign, { room, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
  // With a capability statement, so a roster here is one this release trusts by (rosterUsable): the head mark is what
  // these tests turn on.
  cap: await signDeviceCapability(dev.sign, { room, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
  memberId: `m-${dev.id.slice(0, 6)}`, role: 'human' });
async function body(host: Dev, devices: Dev[], version: number, at: number, prev = 'a'.repeat(64)): Promise<RosterBody> {
  return { v: 1, room, version, prev: version === 1 ? '' : prev, at, host: host.id,
    devices: (await Promise.all(devices.map(entryOf))).sort((a, b) => a.id.localeCompare(b.id)), removed: [] };
}
const marked = async (host: Dev, devices: Dev[], version: number, at = Date.now()) => signRoster(await body(host, devices, version, at), host.sign);
/** A roster as releases before heads signed it (main's shape): no head mark, no head. */
async function legacy(host: Dev, devices: Dev[], version: number, at = Date.now()): Promise<SignedRoster> {
  const b = canonicalize<RosterBody>(await body(host, devices, version, at));
  return { body: b, signature: await host.sign(b) };
}

/**
 * The room service after 2,050 rosters with 2,048 kept: it serves version 2050 and answers a chain request from version 1
 * with the kept steps, which start at version 3: the rosters in between are gone.
 */
function retained(served: SignedRoster, options: { fail?: boolean } = {}) {
  const kept = Array.from({ length: 4 }, (_, i) => ({ roster: { ...served, body: { ...served.body, version: served.body.version - KEEP + 1 + i } } }));
  return async (since: number) => {
    if (options.fail) throw new Error('Service unavailable');
    expect(since).toBe(1);
    return { steps: kept, complete: false };
  };
}
const judge = (input: { anchor: SignedRoster; incoming: SignedRoster; self: Dev; fetch: (since: number) => Promise<unknown>; pin?: string; everMarked?: boolean }) =>
  judgeIncomingRoster({ roomId: room, incoming: input.incoming, anchor: input.anchor, highest: input.anchor.body.version, pinnedHost: undefined, lost: false, floorLost: false,
    entryChecks: new Map(), tried: undefined, mark: () => {}, retryMs: 60_000, fetch: input.fetch, selfId: input.self.id, everMarked: input.everMarked ?? true,
    ...(input.pin ? { reanchor: { pin: input.pin } } : {}) });
const noticeOf = (judged: object) => (judged as { notice: [string, string] }).notice;

describe('re-anchoring past the kept roster history', () => {
  test('version 1 against version 2,050 with 2,048 kept: the catch-up finds the rosters between gone, and without a fresh link the device keeps its anchor', async () => {
    const [host, me] = [await makeDevice(), await makeDevice()];
    const v1 = await marked(host, [host, me], 1, Date.now() - 30 * 86_400_000);
    const v2050 = await marked(host, [host, me], 2050);
    const judged = await judge({ anchor: v1, incoming: v2050, self: me, fetch: retained(v2050) });
    expect('adopted' in judged).toBe(false);
    expect(judged).toMatchObject({ relink: true });
    expect('reanchorSpent' in judged).toBe(false);
  });

  test('a fresh link pinned to the host re-anchors on the served roster; another pin is refused and spent; a fetch error is no reason to relink', async () => {
    const [host, me, stranger] = [await makeDevice(), await makeDevice(), await makeDevice()];
    const v1 = await marked(host, [host, me], 1, Date.now() - 30 * 86_400_000);
    const v2050 = await marked(host, [host, me], 2050);
    const taken = await judge({ anchor: v1, incoming: v2050, self: me, fetch: retained(v2050), pin: host.id });
    expect(taken).toMatchObject({ adopted: v2050, host: host.id, before: undefined, reanchored: { hostChanged: false }, reanchorSpent: true });
    const other = await judge({ anchor: v1, incoming: v2050, self: me, fetch: retained(v2050), pin: stranger.id });
    expect('adopted' in other).toBe(false);
    expect(other).toMatchObject({ relink: true, reanchorSpent: true });
    expect(noticeOf(other)[0]).toStartWith('roster-reanchor:2050:');
    expect(noticeOf(other)[1]).toContain('another host');
    const failed = await judge({ anchor: v1, incoming: v2050, self: me, fetch: retained(v2050, { fail: true }), pin: host.id });
    expect('adopted' in failed).toBe(false);
    expect('relink' in failed).toBe(false);
    expect(noticeOf(failed)[0]).toStartWith('roster-behind:1:2050:');
  });

  test('round 8 (R8-1): a device that hosts the room in its roster ignores a roster under another key past a claimed gap: neither host changed nor relink', async () => {
    const [me, member, forger] = [await makeDevice(), await makeDevice(), await makeDevice()];
    const v1 = await marked(me, [me, member], 1, Date.now() - 86_400_000);
    const forged = await marked(forger, [forger, me], 2050);
    const judged = await judge({ anchor: v1, incoming: forged, self: me, fetch: retained(forged) });
    expect('adopted' in judged).toBe(false);
    expect('hostChanged' in judged).toBe(false);
    expect('relink' in judged).toBe(false);
    expect(noticeOf(judged)[0]).toStartWith('roster-bad:2050:');
    // Round 9 (B): marked as the host ignoring it, which the page shows as a note in the room, not as a connection problem.
    expect(judged).toMatchObject({ ignoredAsHost: true });
    // Even with a typed fingerprint naming the forger: nothing is taken.
    expect(await judgePastHistory({ roomId: room, incoming: forged, anchor: v1, anchoredHost: me.id, highest: 1, everMarked: true, selfId: me.id, now: Date.now(), reanchor: { pin: forger.id, newHost: true } }))
      .toMatchObject({ kind: 'unverified' });
    // A member of the same room still sees the change of host (it does not host the room).
    const seen = await judge({ anchor: v1, incoming: forged, self: member, fetch: retained(forged) });
    expect(seen).toMatchObject({ hostChanged: { anchored: me.id, served: forger.id } });
    expect('ignoredAsHost' in seen).toBe(false);
  });

  test('a short pin is matched as a prefix; the refused pin, a malformed one and one naming another host than the anchored one are no pin', async () => {
    const [host, me, other] = [await makeDevice(), await makeDevice(), await makeDevice()];
    const v2050 = await marked(host, [host, me], 2050);
    const base = { roomId: room, incoming: v2050, anchor: undefined, anchoredHost: host.id, highest: 1, everMarked: true, selfId: me.id, now: Date.now() };
    expect(await reanchorRoster({ ...base, pin: host.id.slice(0, 32) })).toEqual({ host: host.id });
    expect('reason' in await reanchorRoster({ ...base, pin: '0'.repeat(64) })).toBe(true);
    expect('reason' in await reanchorRoster({ ...base, pin: 'xyz' })).toBe(true);
    expect('reason' in await reanchorRoster({ ...base, pin: host.id, anchoredHost: other.id })).toBe(true);
    expect('reason' in await reanchorRoster({ ...base, pin: other.id })).toBe(true);
  });

  test('a roster not newer than one held, dated stale or ahead, or that leaves this device out (removed meanwhile) is refused', async () => {
    const [host, me, other] = [await makeDevice(), await makeDevice(), await makeDevice()];
    const now = Date.now();
    const base = { roomId: room, anchor: undefined, anchoredHost: host.id, everMarked: true, pin: host.id, selfId: me.id, now };
    const reason = async (incoming: SignedRoster, highest = 1) => {
      const result = await reanchorRoster({ ...base, incoming, highest });
      return 'reason' in result ? result.reason : undefined;
    };
    expect(await reason(await marked(host, [host, me], 2050), 2050)).toContain('not newer');
    expect(await reason(await marked(host, [host, me], 2050), 3000)).toContain('not newer');
    expect(await reason(await marked(host, [host, me], 2050, now - ROSTER_STALE_MS - 60_000))).toContain('staleness');
    expect(await reason(await marked(host, [host, me], 2050, now + 86_400_000))).toContain('ahead');
    expect(await reason(await marked(host, [host, me], 2050))).toBeUndefined();
    expect(await reason(await marked(host, [host, other], 2050))).toContain('does not list this device');
    // A roster signed by another key under the pinned host's id is a forgery, not a re-anchor.
    const forged = await marked(host, [host, me], 2050);
    expect(await reason({ ...forged, signature: (await marked(other, [other, me], 2050)).signature })).toBeDefined();
  });

  test('the host changed in the gap: no link takes it, not one naming the new host, nor the old; the device says the host changed, with both hosts', async () => {
    const [oldHost, newHost, me] = [await makeDevice(), await makeDevice(), await makeDevice()];
    const v1 = await marked(oldHost, [oldHost, newHost, me], 1, Date.now() - 30 * 86_400_000);
    const v2050 = await marked(newHost, [newHost, me], 2050);
    for (const pin of [undefined, oldHost.id, newHost.id, newHost.id.slice(0, 32)]) {
      const judged = await judge({ anchor: v1, incoming: v2050, self: me, fetch: retained(v2050), ...(pin ? { pin } : {}) });
      expect('adopted' in judged).toBe(false);
      expect('relink' in judged).toBe(false);
      expect(judged).toMatchObject({ hostChanged: { anchored: oldHost.id, served: newHost.id } });
      expect('reanchorSpent' in judged).toBe(!!pin);
      expect(noticeOf(judged)[0]).toStartWith('roster-host-changed:2050:');
      expect(noticeOf(judged)[1]).toContain(oldHost.id.slice(0, 16));
      // The served fingerprint is the service's choice: the notice names only the host this device keeps.
      expect(noticeOf(judged)[1]).not.toContain(newHost.id.slice(0, 16));
    }
    // Only the bridge's operator, typing the new host's fingerprint, takes it (and only that host).
    const base = { roomId: room, incoming: v2050, anchor: v1, anchoredHost: oldHost.id, highest: 1, everMarked: true, selfId: me.id, now: Date.now() };
    expect(await judgePastHistory({ ...base, reanchor: { pin: newHost.id.slice(0, 32), newHost: true } })).toEqual({ kind: 'reanchored', host: newHost.id, hostChanged: true });
    expect(await judgePastHistory({ ...base, reanchor: { pin: oldHost.id, newHost: true } })).toMatchObject({ kind: 'hostChanged', refused: expect.stringContaining('has to come from the host directly') });
    expect(await judgePastHistory({ ...base, reanchor: { pin: newHost.id } })).toMatchObject({ kind: 'hostChanged', refused: expect.stringContaining('never taken from a room link') });
  });

  test('PoC r6 inverted: anchor one version behind, honest chain complete: a forged far-ahead roster is no reason to relink, and a link naming its signer takes nothing', async () => {
    const [host, me, removedDev, attacker, attackerDev] = await Promise.all([makeDevice(), makeDevice(), makeDevice(), makeDevice(), makeDevice()]);
    const v1 = await marked(host, [host, me, removedDev], 1);
    const v2body = { ...await body(host, [host, me], 2, Date.now(), await hashRosterBody(v1.body)), removed: [{ id: removedDev.id, at: Date.now(), revoked: true }] } as RosterBody;
    const v2 = await signRoster(v2body, host.sign);
    const forged = await marked(attacker, [attacker, attackerDev, me, removedDev], 50);
    const honestChain = async () => ({ steps: [{ roster: v1 }, { roster: v2 }], complete: true });
    for (const pin of [undefined, attacker.id.slice(0, 32), host.id.slice(0, 32)]) {
      const judged = await judge({ anchor: v1, incoming: forged, self: me, fetch: honestChain, ...(pin ? { pin } : {}) });
      expect('adopted' in judged).toBe(false);
      expect('relink' in judged).toBe(false);
      expect('hostChanged' in judged).toBe(false);
      expect(noticeOf(judged)[0]).toStartWith('roster-behind:1:50:');
    }
    // A roster that does not verify on its own is no reason to relink even when the service says the rest is gone.
    const unsigned = { ...forged, signature: (await marked(attacker, [attacker], 50)).signature };
    const gone = async () => ({ steps: [{ roster: { ...v2, body: { ...v2.body, version: 3 } } }], complete: false });
    const judged = await judge({ anchor: v1, incoming: unsigned, self: me, fetch: gone, pin: host.id.slice(0, 32) });
    expect('adopted' in judged).toBe(false);
    expect('relink' in judged).toBe(false);
    expect(noticeOf(judged)[0]).toStartWith('roster-bad:50:');
  });

  test('upgrade: a device on main that never held a marked roster re-anchors from its legacy anchor, onto a legacy or a marked roster', async () => {
    const [host, me] = [await makeDevice(), await makeDevice()];
    const l1 = await legacy(host, [host, me], 1, Date.now() - 30 * 86_400_000);
    for (const served of [await legacy(host, [host, me], 2050), await marked(host, [host, me], 2050)]) {
      const taken = await judge({ anchor: l1, incoming: served, self: me, fetch: retained(served), pin: host.id, everMarked: false });
      expect(taken).toMatchObject({ adopted: served, host: host.id });
    }
  });

  test('downgrade: once this device held a marked roster, a legacy roster is no reason to relink and is refused even with the host\u2019s link', async () => {
    const [host, me] = [await makeDevice(), await makeDevice()];
    const v1 = await marked(host, [host, me], 1, Date.now() - 30 * 86_400_000);
    const l2050 = await legacy(host, [host, me], 2050);
    const judged = await judge({ anchor: v1, incoming: l2050, self: me, fetch: retained(l2050), pin: host.id });
    expect('adopted' in judged).toBe(false);
    expect('relink' in judged).toBe(false);
    expect(noticeOf(judged)[0]).toStartWith('roster-bad:2050:');
    // The flag alone decides: a legacy anchor with the flag set (it held a marked one before) is refused just the same.
    const l1 = await legacy(host, [host, me], 1, Date.now() - 30 * 86_400_000);
    expect('adopted' in await judge({ anchor: l1, incoming: l2050, self: me, fetch: retained(l2050), pin: host.id })).toBe(false);
    // And reanchorRoster says why, as it always did.
    expect(await reanchorRoster({ roomId: room, incoming: l2050, anchor: v1, anchoredHost: host.id, highest: 1, pin: host.id, everMarked: true, selfId: me.id, now: Date.now() }))
      .toEqual({ reason: expect.stringContaining('already held a device list with one') });
  });

  test('a link pin is used for one page load\u2019s first leader only, and never once this tab followed another (source.ts)', () => {
    const first = freshPinOnce('ab'.repeat(16));
    expect(first.take()).toBe('ab'.repeat(16));
    expect(first.take()).toBeUndefined();
    const follower = freshPinOnce('ab'.repeat(16));
    follower.follower();
    expect(follower.take()).toBeUndefined();
    expect(freshPinOnce(undefined).take()).toBeUndefined();
  });
});

describe('a browser device away longer than the service keeps the room\'s rosters (peers.ts, roster-gossip.ts)', () => {
  installFakeIndexedDB();
  const roomId = 'room-reanchor';
  /** This browser's own device, as the engine signs with it. */
  const self = async (): Promise<Dev> => {
    const local = await identity();
    return { id: local.id, signPub: local.publicKey, sign: localSign, encPub: local.encPublicKey };
  };
  const statusOf = (served: SignedRoster, me: Dev) => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: me.id, memberId: `m-${me.id.slice(0, 6)}`,
    ownerId: 'owner', members: [], roster: served, devices: [] });
  /** The engine on what main kept (`legacy`: rosters with no head) or this branch kept, opened from a link or not. */
  async function engineOn(kept: SignedRoster[], served: SignedRoster, options: { freshPin?: string; marked?: unknown; unreadableMark?: boolean; hold?: unknown } = {}) {
    const me = await self();
    fakeStorage.records.clear();
    fakeStorage.failReads.clear();
    fakeStorage.records.set(`roster-history:${me.id}:${roomId}`, kept);
    fakeStorage.records.set(`roster-anchor-host:${me.id}:${roomId}`, kept.at(-1)!.body.host);
    fakeStorage.records.set(`roster-high:${me.id}:${roomId}`, kept.at(-1)!.body.version);
    if (options.marked !== undefined) fakeStorage.records.set(`roster-marked:${me.id}:${roomId}`, options.marked);
    if (options.unreadableMark) fakeStorage.failReads.add(`roster-marked:${me.id}:${roomId}`);
    if (options.hold !== undefined) fakeStorage.records.set(`roster-hold:${me.id}:${roomId}`, options.hold);
    const api = { command: async (action: string, _room: string, payload: { since: number }) => action === 'roster-chain' ? retained(served)(payload.since) : {} };
    const engine = new BrowserPeers(api as never, roomId, me.id, 'session', () => {}, () => {}, undefined, undefined, undefined, undefined, undefined, undefined,
      options.freshPin ? { freshPin: options.freshPin } : undefined) as any;
    engine.fenced(await claimFence(`owner:${me.id}:${roomId}`));
    await engine.load();
    const status = await engine.prepareStatus(statusOf(served, me));
    return { engine, status, me };
  }
  const old = Date.now() - 30 * 86_400_000;

  test('without a link opened on it, the device keeps its roster, says it needs a link from the host, and takes nothing on the service\'s word', async () => {
    const host = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, me], 1, old), v2050 = await marked(host, [host, me], 2050);
    const { engine, status } = await engineOn([v1], v2050);
    expect(engine.verifiedRoster.body.version).toBe(1);
    expect(status.trust.relink).toBe(true);
    await engine.close();
  });

  test('with the host\'s link opened in this page load: takes the current roster, starts its history again from it, clears the holds it settles, and uses the link once', async () => {
    const host = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, me], 1, old), v2050 = await marked(host, [host, me], 2050);
    const { engine, status, me: dev } = await engineOn([v1], v2050, { freshPin: host.id.slice(0, 32), hold: { ahead: 9 } });
    expect(engine.verifiedRoster.signature).toBe(v2050.signature);
    expect(status.trust.relink).toBeUndefined();
    expect((fakeStorage.records.get(`roster-history:${dev.id}:${roomId}`) as SignedRoster[]).map(r => r.body.version)).toEqual([2050]);
    expect(fakeStorage.records.get(`roster-hold:${dev.id}:${roomId}`) ?? null).toBeNull();
    expect(engine.freshPin).toBeUndefined();
    expect(fakeStorage.records.get(`roster-marked:${dev.id}:${roomId}`)).toBe(true);
    await engine.close();
  });

  test('a link pinned to another host takes nothing, says so, and is spent', async () => {
    const host = await makeDevice(), other = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, me], 1, old), v2050 = await marked(host, [host, me], 2050);
    const { engine, status } = await engineOn([v1], v2050, { freshPin: other.id.slice(0, 32) });
    expect(engine.verifiedRoster.body.version).toBe(1);
    expect(status.trust.relink).toBe(true);
    expect(engine.freshPin).toBeUndefined();
    await engine.close();
  });

  test('needing a link holds the device (hard: no sends, no connection), and the hold ends by itself once a chain that verifies from its roster is served', async () => {
    const host = await makeDevice(), me = await self();
    const chained = async (version: number, prev?: SignedRoster) => signRoster(await body(host, [host, me], version, Date.now(), prev ? await hashRosterBody(prev.body) : undefined), host.sign);
    const v1 = await marked(host, [host, me], 1, old), v2 = await chained(2, v1), v3 = await chained(3, v2);
    fakeStorage.records.clear();
    fakeStorage.failReads.clear();
    fakeStorage.records.set(`roster-history:${me.id}:${roomId}`, [v1]);
    fakeStorage.records.set(`roster-anchor-host:${me.id}:${roomId}`, host.id);
    fakeStorage.records.set(`roster-high:${me.id}:${roomId}`, 1);
    // The service claims the gap (its answer from version 1 starts at version 3), until it stops lying.
    const svc = { lying: true };
    const api = { command: async (action: string, _room: string, _payload: { since: number }) => action !== 'roster-chain' ? {}
      : svc.lying ? { steps: [{ roster: v3 }], complete: true } : { steps: [{ roster: v2 }, { roster: v3 }], complete: true } };
    const engine = new BrowserPeers(api as never, roomId, me.id, 'session', () => {}, () => {}) as any;
    engine.fenced(await claimFence(`owner:${me.id}:${roomId}`));
    await engine.load();
    let status = await engine.prepareStatus(statusOf(v3, me));
    expect(status.trust.relink).toBe(true);
    expect(engine.verifiedRoster.body.version).toBe(1);
    expect(engine.rosterHeld()).toBe(true);
    expect(engine.rosterHeldHard()).toBe(true);
    expect(engine.relayRecipients()).toEqual([]);
    // The service serves the chain: taken through v2, and no link is needed any more.
    svc.lying = false;
    engine.rosterCatchUp = undefined;
    status = await engine.prepareStatus(statusOf(v3, me));
    expect(engine.verifiedRoster.signature).toBe(v3.signature);
    expect(status.trust?.relink).toBeUndefined();
    expect(engine.rosterHeld()).toBe(false);
    await engine.close();
  });

  test('a hold naming a version above the re-anchored roster survives the re-anchor (R4)', async () => {
    const host = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, me], 1, old), v2050 = await marked(host, [host, me], 2050);
    const { engine, me: dev } = await engineOn([v1], v2050, { freshPin: host.id.slice(0, 32), hold: { ahead: 3000 } });
    expect(engine.verifiedRoster.signature).toBe(v2050.signature);
    expect(engine.rosterAhead).toBe(3000);
    expect(fakeStorage.records.get(`roster-hold:${dev.id}:${roomId}`)).toMatchObject({ ahead: 3000 });
    await engine.close();
  });

  test('a proven claim naming a version above the re-anchored roster survives the re-anchor and keeps the device held (R4, claim hold)', async () => {
    const host = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, me], 1, old), v2050 = await marked(host, [host, me], 2050), v3000 = await marked(host, [host, me], 3000);
    const claim = { v: 3000, h: await hashRosterBody(v3000.body), s: v3000.head };
    const { engine, me: dev } = await engineOn([v1], v2050, { freshPin: host.id.slice(0, 32), hold: { behind: { claim, from: host.id } } });
    expect(engine.verifiedRoster.signature).toBe(v2050.signature);
    expect(engine.rosterBehind?.claim.v).toBe(3000);
    expect(engine.rosterHeld()).toBe(true);
    expect(fakeStorage.records.get(`roster-hold:${dev.id}:${roomId}`)).toMatchObject({ behind: { claim: { v: 3000 }, from: host.id } });
    await engine.close();
  });

  test('PoC r6 inverted (browser): the host changed while the device was away: no link opened takes it; the page is told both hosts, and the link\u2019s, and the link is spent', async () => {
    const host = await makeDevice(), newHost = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, newHost, me], 1, old), v2050 = await marked(newHost, [newHost, me], 2050);
    for (const freshPin of [undefined, newHost.id.slice(0, 32), host.id.slice(0, 32)]) {
      const { engine, status } = await engineOn([v1], v2050, freshPin ? { freshPin } : {});
      expect(engine.verifiedRoster.body.version).toBe(1);
      expect(engine.verifiedRoster.body.host).toBe(host.id);
      expect(status.trust.relink).toBeUndefined();
      // The link opened in this page load is kept for the person to vouch for a new host with (take-new-host.test.ts).
      expect(status.trust.hostChanged).toEqual({ anchored: host.id, served: newHost.id, ...(freshPin === newHost.id.slice(0, 32) ? { link: freshPin } : {}), hasFreshHostLink: !!freshPin });
      expect(engine.freshPin).toBeUndefined();
      await engine.close();
    }
  });

  test('upgrade: a device on what main kept (rosters with no head, no mark kept) re-anchors on the host\'s link, and from then on counts as having held a marked roster', async () => {
    const host = await makeDevice(), me = await self();
    const l1 = await legacy(host, [host, me], 1, old), v2050 = await marked(host, [host, me], 2050);
    const { engine, me: dev } = await engineOn([l1], v2050, { freshPin: host.id.slice(0, 32) });
    expect(engine.verifiedRoster.signature).toBe(v2050.signature);
    expect(engine.everMarked).toBe(true);
    expect(fakeStorage.records.get(`roster-marked:${dev.id}:${roomId}`)).toBe(true);
    await engine.close();
    // And a legacy roster after that is refused, the mark kept across the reload.
    const l4100 = await legacy(host, [host, me], 4100);
    fakeStorage.records.set(`roster-history:${dev.id}:${roomId}`, [l1]);
    const again = new BrowserPeers({ command: async (_a: string, _r: string, p: { since: number }) => retained(l4100)(p.since) } as never, roomId, dev.id, 's', () => {}, () => {},
      undefined, undefined, undefined, undefined, undefined, undefined, { freshPin: host.id.slice(0, 32) }) as any;
    again.fenced(await claimFence(`owner:${dev.id}:${roomId}`));
    await again.load();
    expect(again.everMarked).toBe(true);
    const status = await again.prepareStatus(statusOf(l4100, dev));
    expect(again.verifiedRoster.body.version).toBe(1);
    expect(status.trust.relink).toBeUndefined();
    await again.close();
  });

  test('upgrade: a device on what main kept takes a legacy current roster on the host\'s link', async () => {
    const host = await makeDevice(), me = await self();
    const l1 = await legacy(host, [host, me], 1, old), l2050 = await legacy(host, [host, me], 2050);
    const { engine } = await engineOn([l1], l2050, { freshPin: host.id.slice(0, 32) });
    expect(engine.verifiedRoster.signature).toBe(l2050.signature);
    expect(engine.everMarked).toBe(false);
    await engine.close();
  });

  test('downgrade: a device that held a marked roster (in its history, by its mark, or with the mark unreadable) refuses a legacy roster even on the host\'s link', async () => {
    const host = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, me], 1, old), l1 = await legacy(host, [host, me], 1, old), l2050 = await legacy(host, [host, me], 2050);
    for (const [kept, options] of [[[v1], {}], [[l1], { marked: true }], [[l1], { unreadableMark: true }]] as const) {
      const { engine, status } = await engineOn([...kept], l2050, { freshPin: host.id.slice(0, 32), ...options });
      expect(engine.everMarked).toBe(true);
      expect(engine.verifiedRoster.body.version).toBe(1);
      expect(status.trust.relink).toBeUndefined();
      await engine.close();
    }
  });
});
