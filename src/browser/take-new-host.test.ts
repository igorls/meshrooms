// Issue #424: a browser device holds a room whose host changed while it was away past the rosters the room service
// keeps (trust.hostChanged). Its person may vouch for the new host by the fingerprint the host read out to them outside
// the room, with a room link of that host opened in this page load: once, within ten minutes, and only on a match
// (roster-gossip.ts takeNewHost). Opening the link alone changes nothing.
import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode, type RoomStatus } from './protocol';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type RosterBody, type RosterEntry, type SignFn, type SignedRoster } from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';
import { BrowserPeers } from './peers';
import { HOST_LINK_MS, freshHostLink } from './host-link';
import { typedHostFingerprint, typedMatchesPin } from './host-fingerprint';
import { hostVouchedKey } from './roster-gossip';
import { followerStatus } from './multi-tab';
import { claimFence, identity, sign as localSign } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

const roomId = 'room-new-host';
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
  encSig: await signEncBinding(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
  cap: await signDeviceCapability(dev.sign, { room: roomId, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
  memberId: `m-${dev.id.slice(0, 6)}`, role: 'human' });
async function marked(host: Dev, devices: Dev[], version: number, at = Date.now()): Promise<SignedRoster> {
  const body: RosterBody = { v: 1, room: roomId, version, prev: version === 1 ? '' : 'a'.repeat(64), at, host: host.id,
    devices: (await Promise.all(devices.map(entryOf))).sort((a, b) => a.id.localeCompare(b.id)), removed: [] };
  return signRoster(body, host.sign);
}
/** The room service after 2,050 rosters with 2,048 kept: the rosters after version 1 are gone. */
const retained = (served: SignedRoster) => async () => ({
  steps: Array.from({ length: 4 }, (_, i) => ({ roster: { ...served, body: { ...served.body, version: served.body.version - KEEP + 1 + i } } })), complete: false,
});
const old = Date.now() - 30 * 86_400_000;
/** A fingerprint as a host reads it out: groups of four, capitals. */
const readOut = (id: string) => (id.slice(0, 32).toUpperCase().match(/.{4}/g) ?? []).join(' ');

describe('a person vouches for a room\'s new host by its fingerprint (browser, issue #424)', () => {
  installFakeIndexedDB();
  const self = async (): Promise<Dev> => {
    const local = await identity();
    return { id: local.id, signPub: local.publicKey, sign: localSign, encPub: local.encPublicKey };
  };
  const statusOf = (served: SignedRoster, me: Dev): RoomStatus => ({ roomId, title: 'Room', epoch: 'e', hostOnline: true, deviceId: me.id, memberId: `m-${me.id.slice(0, 6)}`,
    ownerId: 'owner', members: [], roster: served, devices: [] } as unknown as RoomStatus);
  function engine(me: Dev, served: SignedRoster, relay?: { freshPin?: string }) {
    const api = { command: async (action: string) => action === 'roster-chain' ? retained(served)() : {} };
    return new BrowserPeers(api as never, roomId, me.id, 'session', () => {}, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, relay) as any;
  }
  /** This device holds version 1 under `host`; the service serves `served`; a link opened in this page load, or none. */
  async function held(kept: SignedRoster, served: SignedRoster, relay?: { freshPin?: string }, keptPin?: string) {
    const me = await self();
    fakeStorage.records.clear();
    fakeStorage.failReads.clear();
    fakeStorage.records.set(`roster-history:${me.id}:${roomId}`, [kept]);
    fakeStorage.records.set(`roster-anchor-host:${me.id}:${roomId}`, kept.body.host);
    fakeStorage.records.set(`roster-high:${me.id}:${roomId}`, kept.body.version);
    if (keptPin) fakeStorage.records.set(`host-pin:${me.id}:${roomId}`, keptPin);
    const peers = engine(me, served, relay);
    peers.fenced(await claimFence(`owner:${me.id}:${roomId}`));
    await peers.load();
    const status = await peers.prepareStatus(statusOf(served, me));
    peers.status = status;
    return { peers, status, me };
  }
  async function hosts() {
    const host = await makeDevice(), newHost = await makeDevice(), me = await self();
    const v1 = await marked(host, [host, newHost, me], 1, old), v2050 = await marked(newHost, [newHost, me], 2050);
    return { host, newHost, me, v1, v2050 };
  }

  test('the fingerprint as typed: 32 to 64 hex characters, spaces, colons and dashes ignored; matched as a prefix of the pin, either way', () => {
    const id = 'ab12'.repeat(16);
    expect(typedHostFingerprint('AB12 ab12:AB12-ab12 ab12 ab12 ab12 ab12')).toBe('ab12'.repeat(8));
    expect(typedHostFingerprint('ab12'.repeat(7))).toBeUndefined();
    expect(typedHostFingerprint('zz'.repeat(16))).toBeUndefined();
    expect(typedHostFingerprint('0'.repeat(32))).toBeUndefined();
    expect(typedHostFingerprint(42)).toBeUndefined();
    expect(typedMatchesPin(id.slice(0, 32), id)).toBe(true);
    expect(typedMatchesPin(id, id.slice(0, 32))).toBe(true);
    expect(typedMatchesPin(`${id.slice(0, 31)}f`, id)).toBe(false);
    expect(typedMatchesPin('ab', id)).toBe(false);
    const now = 1_000_000;
    expect(freshHostLink({ pin: id, at: now - HOST_LINK_MS }, now)).toBe(true);
    expect(freshHostLink({ pin: id, at: now - HOST_LINK_MS - 1 }, now)).toBe(false);
    expect(freshHostLink({ pin: id, at: now, used: true }, now)).toBe(false);
    expect(freshHostLink(undefined, now)).toBe(false);
  });

  test('opening the new host\'s link changes nothing by itself: the room stays held under the host kept, and the page may vouch (hasFreshHostLink)', async () => {
    const { host, newHost, v1, v2050 } = await hosts();
    const pin = newHost.id.slice(0, 32);
    const { peers, status, me } = await held(v1, v2050, { freshPin: pin }, host.id.slice(0, 32));
    expect(status.trust!.hostChanged).toEqual({ anchored: host.id, served: newHost.id, link: pin, hasFreshHostLink: true });
    expect(peers.verifiedRoster.body.host).toBe(host.id);
    expect(peers.pinnedHost).toBe(host.id);
    expect(peers.rosterHeld()).toBe(true);
    expect(fakeStorage.records.get(`host-pin:${me.id}:${roomId}`)).toBe(host.id.slice(0, 32));
    expect(fakeStorage.records.get(hostVouchedKey(me.id, roomId))).toBeUndefined();
    await peers.close();
  });

  test('without a link opened in this page load, the service\'s host is never taken: no-link, and the page asks for the link (hasFreshHostLink false)', async () => {
    const { host, newHost, v1, v2050 } = await hosts();
    const { peers, status } = await held(v1, v2050);
    expect(status.trust!.hostChanged).toEqual({ anchored: host.id, served: newHost.id, hasFreshHostLink: false });
    expect(await peers.takeNewHost(readOut(newHost.id))).toEqual({ ok: false, code: 'no-link' });
    expect(peers.verifiedRoster.body.host).toBe(host.id);
    expect(peers.rosterHeld()).toBe(true);
    await peers.close();
  });

  test('not held on a change of host: not-held, whatever link was opened (a relink is no change of host)', async () => {
    const { host, newHost, me } = await hosts();
    const v1 = await marked(host, [host, me], 1, old), same2050 = await marked(host, [host, me], 2050);
    // The service's history no longer reaches this device's roster, and its roster is the same host's: a relink.
    const { peers, status } = await held(v1, same2050, { freshPin: newHost.id.slice(0, 32) });
    expect(status.trust!.relink).toBe(true);
    expect(status.trust!.hostChanged).toBeUndefined();
    expect(await peers.takeNewHost(newHost.id)).toEqual({ ok: false, code: 'not-held' });
    expect(peers.hostLink.used).toBeUndefined();
    await peers.close();
  });

  test('a link opened more than ten minutes ago: link-expired, and the page no longer offers it', async () => {
    const { newHost, v1, v2050 } = await hosts();
    const { peers } = await held(v1, v2050, { freshPin: newHost.id.slice(0, 32) });
    peers.hostLink.at = Date.now() - HOST_LINK_MS - 1_000;
    const status = await peers.prepareStatus(peers.status);
    expect(status.trust!.hostChanged!.hasFreshHostLink).toBe(false);
    expect(await peers.takeNewHost(readOut(newHost.id))).toEqual({ ok: false, code: 'link-expired' });
    expect(peers.rosterHeld()).toBe(true);
    await peers.close();
  });

  test('a fingerprint that does not match the link: fingerprint-mismatch, naming no host, the link left usable; then the right one is taken', async () => {
    const { host, newHost, v1, v2050 } = await hosts();
    const { peers } = await held(v1, v2050, { freshPin: newHost.id.slice(0, 32) });
    const wrong = `${newHost.id.slice(0, 31)}${newHost.id[31] === 'f' ? '0' : 'f'}`;
    for (const typed of [wrong, host.id, 'not a fingerprint', '']) {
      const answer = await peers.takeNewHost(typed);
      expect(answer).toEqual({ ok: false, code: 'fingerprint-mismatch' });
      expect(JSON.stringify(answer)).not.toContain(newHost.id.slice(0, 8));
    }
    expect(peers.hostLink.used).toBeUndefined();
    expect(peers.verifiedRoster.body.host).toBe(host.id);
    const status = await peers.prepareStatus(peers.status);
    expect(status.trust!.hostChanged!.hasFreshHostLink).toBe(true);
    expect(await peers.takeNewHost(readOut(newHost.id))).toEqual({ ok: true, hostFingerprint: newHost.id.slice(0, 32) });
    await peers.close();
  });

  test('a match takes the new host: the roster it signed, the pin kept, the decision recorded, the hold over, and the room syncs again; it survives a reload', async () => {
    const { host, newHost, v1, v2050 } = await hosts();
    const { peers, me } = await held(v1, v2050, { freshPin: newHost.id.slice(0, 32) }, host.id.slice(0, 32));
    let holdHeard = 0;
    peers.onPushedStatus = () => { holdHeard++; };
    expect(await peers.takeNewHost(readOut(newHost.id))).toEqual({ ok: true, hostFingerprint: newHost.id.slice(0, 32) });
    expect(peers.verifiedRoster.signature).toBe(v2050.signature);
    expect(peers.pinnedHost).toBe(newHost.id);
    expect(peers.rosterHostChanged).toBeUndefined();
    expect(peers.rosterHeld()).toBe(false);
    expect(peers.hostLink.used).toBe(true);
    expect(holdHeard).toBeGreaterThan(0);
    expect(fakeStorage.records.get(`host-pin:${me.id}:${roomId}`)).toBe(newHost.id);
    expect(fakeStorage.records.get(`roster-anchor-host:${me.id}:${roomId}`)).toBe(newHost.id);
    expect(fakeStorage.records.get(`roster-history:${me.id}:${roomId}`)).toEqual([v2050]);
    expect(fakeStorage.records.get(hostVouchedKey(me.id, roomId))).toEqual([{ at: expect.any(Number), from: host.id, host: newHost.id, version: 2050, linkAt: expect.any(Number) }]);
    const after = await peers.prepareStatus(statusOf(v2050, me));
    expect(after.trust!.hostChanged).toBeUndefined();
    expect(after.trust!.relink).toBeUndefined();
    expect(after.trust!.host).toBe(newHost.id);
    // Asked again: the room is not held any more.
    expect(await peers.takeNewHost(readOut(newHost.id))).toEqual({ ok: false, code: 'not-held' });
    await peers.close();

    // A reload, without the link: the room resumes under the new host, unheld.
    const again = engine(me, v2050);
    again.fenced(await claimFence(`owner:${me.id}:${roomId}`));
    await again.load();
    expect(again.pinnedHost).toBe(newHost.id);
    const reloaded = await again.prepareStatus(statusOf(v2050, me));
    expect(again.verifiedRoster.signature).toBe(v2050.signature);
    expect(reloaded.trust!.hostChanged).toBeUndefined();
    expect(again.rosterHeld()).toBe(false);
    await again.close();
  });

  test('a match on a roster this device must not take (it does not list it): failed, naming no host, nothing changed, and the link spent (already-used)', async () => {
    const { host, newHost, me, v1 } = await hosts();
    const unlisted = await marked(newHost, [newHost], 2050);
    const { peers } = await held(v1, unlisted, { freshPin: newHost.id.slice(0, 32) }, host.id.slice(0, 32));
    const answer = await peers.takeNewHost(newHost.id.slice(0, 32));
    expect(answer).toMatchObject({ ok: false, code: 'failed' });
    expect(JSON.stringify(answer)).not.toContain(newHost.id.slice(0, 8));
    expect(peers.verifiedRoster.body.host).toBe(host.id);
    expect(peers.rosterHeld()).toBe(true);
    expect(fakeStorage.records.get(`host-pin:${me.id}:${roomId}`)).toBe(host.id.slice(0, 32));
    expect(fakeStorage.records.get(hostVouchedKey(me.id, roomId))).toBeUndefined();
    expect(await peers.takeNewHost(newHost.id.slice(0, 32))).toEqual({ ok: false, code: 'already-used' });
    const status = await peers.prepareStatus(peers.status);
    expect(status.trust!.hostChanged!.hasFreshHostLink).toBe(false);
    await peers.close();
  });

  test('a link pinned to yet another host than the one the service presents: the typed fingerprint matching that link takes nothing', async () => {
    const { host, v1, v2050 } = await hosts();
    const third = await makeDevice();
    const { peers } = await held(v1, v2050, { freshPin: third.id.slice(0, 32) });
    expect(await peers.takeNewHost(readOut(third.id))).toMatchObject({ ok: false, code: 'failed' });
    expect(peers.verifiedRoster.body.host).toBe(host.id);
    expect(peers.rosterHeld()).toBe(true);
    await peers.close();
  });

  test('a follower tab shows the leader\'s hold without the leader\'s link: only the tab that opened it vouches with it', () => {
    const status = { roomId, trust: { unconfirmed: [], hostChanged: { anchored: 'a'.repeat(64), served: 'b'.repeat(64), hasFreshHostLink: true } } } as unknown as RoomStatus;
    expect(followerStatus(status).trust!.hostChanged).toEqual({ anchored: 'a'.repeat(64), served: 'b'.repeat(64), hasFreshHostLink: false });
    const plain = { roomId, trust: { unconfirmed: [] } } as unknown as RoomStatus;
    expect(followerStatus(plain)).toBe(plain);
  });
});
