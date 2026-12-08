// Per-removal key-turn marks (keyring turnedRemovals, keyRotationDue), adopted from the round 10 review: drives
// VfsRoomEngine (bootstrap, rotateEpoch, acceptKeyEpoch/Wrap, key grants, createDoc, acceptRecord), its keyring, and
// protocol.ts keyRotationDue as peers.ts / browser-agent.ts call it (the roster's removed list against engine.keyring).
import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode, keyRotationDue } from '../protocol';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RosterBody, type RosterEntry, type SignFn, type SignedRoster } from '../relay-crypto';
import { verifyRoster } from '../roster-crypto';
import { VfsRoomEngine, type VfsSignerLookup } from './engine';
import { vfsMetaKey } from './constants';
import { MemoryVfsStore } from './store';
import type { VfsKeyEpochPacket, VfsKeyWrapPacket, VfsRecordPacket } from './wire';

const ROOM = '33333333-3333-4333-8333-333333333333';
let n = 0;
const rid = () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`;
const sealKey = (seed: number) => { const k = new Uint8Array(new ArrayBuffer(32)); for (let i = 0; i < 32; i++) k[i] = (seed * 37 + i * 11 + 3) & 0xff; return k; };
type Peer = { id: string; memberId: string; signPub: string; enc: CryptoKeyPair; encPub: string; sign: SignFn; seed: number };
async function peer(memberId: string, seed: number): Promise<Peer> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  return { id: await deviceId(signPub), memberId, signPub, enc, encPub: await exportRawPublicKey(enc.publicKey), sign, seed };
}
const entry = async (p: Peer): Promise<RosterEntry> => ({ id: p.id, sign: p.signPub, enc: p.encPub, encVersion: 1,
  encSig: await signEncBinding(p.sign, { room: ROOM, deviceId: p.id, enc: p.encPub, encVersion: 1 }), memberId: p.memberId, role: 'human' });
/** A roster naming `host`, signed by `signer` (the host, or the old host for a handoff). */
async function roster(version: number, prev: SignedRoster | undefined, signer: Peer, host: Peer, peers: Peer[], removed: { id: string; at: number; revoked: boolean }[] = []) {
  const body: RosterBody = { v: 1, room: ROOM, version, prev: prev ? await hashRosterBody(prev.body) : '', at: 1_760_000_000_000 + version * 1000,
    host: host.id, devices: (await Promise.all(peers.map(entry))).sort((a, b) => a.id.localeCompare(b.id)), removed } as RosterBody;
  return signRoster(body, signer.sign);
}
const lookup = (r: SignedRoster): VfsSignerLookup => (id: string) => {
  const a = r.body.devices.find(d => d.id === id);
  return a ? { deviceId: id, memberId: a.memberId, signPublicKey: a.sign, role: 'human', revoked: false } : undefined;
};
async function eng(p: Peer, host: boolean, pinnedHost?: string) {
  const store = await new MemoryVfsStore().openRoom(ROOM);
  return VfsRoomEngine.open({ roomId: ROOM, store, selfMemberId: p.memberId, selfDeviceId: p.id, selfRole: 'human', selfEncPrivateKey: p.enc.privateKey,
    selfEncVersion: 1, sign: p.sign, deviceSealKey: sealKey(p.seed), isHost: host, ...(pinnedHost ? { pinnedHost } : {}) });
}
async function keys(to: VfsRoomEngine, packets: ReadonlyArray<VfsKeyEpochPacket | VfsKeyWrapPacket>, r: SignedRoster) {
  for (const pkt of packets) { if (pkt.kind === 'vfs-key-epoch') await to.acceptKeyEpoch(pkt, { roster: r }); else await to.acceptKeyWrap(pkt, { roster: r }); }
}
async function deliver(to: VfsRoomEngine, recs: readonly VfsRecordPacket[], l: VfsSignerLookup) {
  const out: string[] = [];
  for (const rec of recs) { try { await to.acceptRecord(rec, l); out.push('ok'); } catch (e) { out.push((e as { code?: string }).code ?? String(e)); } }
  return out;
}
const due = (r: SignedRoster, e: VfsRoomEngine) => keyRotationDue(r.body.removed, [], e.keyring);
async function rotateIfDue(e: VfsRoomEngine, r: SignedRoster) {
  const d = due(r, e);
  if (!d.revoked.length && !d.retired.length) return undefined;
  return e.rotateEpoch(r, d.retired.length ? { retiredIds: d.retired } : undefined);
}
async function grant(from: VfsRoomEngine, to: VfsRoomEngine, target: Peer, r: SignedRoster) {
  const e = r.body.devices.find(d => d.id === target.id)!;
  for (const pkt of await from.createKeyGrantPackets(e, r)) await to.acceptKeyGrant(pkt, { roster: r });
}

describe('key-turn marks per removal (round 10)', () => {
  for (const revoked of [true, false]) {
    test(`handoff: D removed (${revoked ? 'revoked' : 'retired'}), listed again and granted by the old host, removed again by the new host: the new host turns the key`, async () => {
      const [H, M, D] = await Promise.all([peer('aaaa0000-0000-4000-8000-00000000000a', 1), peer('bbbb0000-0000-4000-8000-00000000000b', 2), peer('cccc0000-0000-4000-8000-00000000000c', 3)]);
      const h = await eng(H, true), m = await eng(M, false, H.id), d = await eng(D, false, H.id);
      const r1 = await roster(1, undefined, H, H, [H, M, D]);
      const boot = await h.bootstrapEpoch1(r1); await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
      const r2 = await roster(2, r1, H, H, [H, M], [{ id: D.id, at: 1_760_000_002_000, revoked }]);
      const rot1 = await rotateIfDue(h, r2); await keys(m, rot1!.packets, r2);
      const r3 = await roster(3, r2, H, H, [H, M, D]);
      await grant(h, d, D, r3);
      const r4 = await roster(4, r3, H, M, [H, M, D]);
      const r5 = await roster(5, r4, M, M, [H, M], [{ id: D.id, at: 1_760_000_005_000, revoked }]);
      expect((await verifyRoster(r5, { roomId: ROOM } as never)).ok).toBe(true);
      expect(due(r5, m)).toEqual(revoked ? { revoked: [D.id], retired: [] } : { revoked: [], retired: [D.id] });
      expect(due(r5, h)).toEqual(due(r5, m));
      expect(await rotateIfDue(m, r5)).toBeDefined();
      expect(due(r5, m)).toEqual({ revoked: [], retired: [] });
      const after = await m.createDoc({ path: 'after-second-removal.md', content: 'new host, after D was removed again', requestId: rid() });
      expect(after.outbound[0]!.epoch).toBe(3);
      expect(await deliver(d, after.outbound, lookup(r5))).toEqual(after.outbound.map(() => 'VFS_EPOCH_UNKNOWN'));
      expect(() => d.readDoc('after-second-removal.md')).toThrow();
    }, 60_000);
  }

  test('a keyring with no time recorded for a removal (marks from before, or headers from another host) turns once, then not again', async () => {
    const [H, M, D] = await Promise.all([peer('aaaa0000-0000-4000-8000-00000000000a', 1), peer('bbbb0000-0000-4000-8000-00000000000b', 2), peer('cccc0000-0000-4000-8000-00000000000c', 3)]);
    const h = await eng(H, true);
    await h.bootstrapEpoch1(await roster(1, undefined, H, H, [H, M]));
    h.keyring.importSyncState({ rotatedRevokedIds: [D.id], rotatedRetiredIds: [M.id], grantedDevices: {} });
    const many = Array.from({ length: 40 }, (_, i) => ({ id: (i + 1).toString(16).padStart(64, 'e'), at: 1_700_000_000_000 + i, revoked: i % 2 === 0 }));
    const r2 = await roster(2, undefined, H, H, [H], [{ id: D.id, at: 1_750_000_000_000, revoked: true }, ...many]);
    expect(due(r2, h).revoked).toContain(D.id);
    expect(await rotateIfDue(h, r2)).toBeDefined();
    expect(h.keyring.activeEpoch).toBe(2);                                     // one turn for every old removal
    expect(h.keyring.getRevocationCutoff(D.id)).toBeUndefined();             // an old revocation with its mark: no new cutoff
    expect(due(r2, h)).toEqual({ revoked: [], retired: [] });
    expect(await rotateIfDue(h, r2)).toBeUndefined();
  }, 60_000);

  test('a removal time older than the 16 kept for that device, or not a whole number, is marked once: the key turns once', async () => {
    const [H, M, D] = await Promise.all([peer('aaaa0000-0000-4000-8000-00000000000a', 1), peer('bbbb0000-0000-4000-8000-00000000000b', 2), peer('cccc0000-0000-4000-8000-00000000000c', 3)]);
    const h = await eng(H, true);
    const r1 = await roster(1, undefined, H, H, [H, M, D]);
    await h.bootstrapEpoch1(r1);
    h.keyring.markRemovalsTurned(Array.from({ length: 16 }, (_, i) => ({ id: D.id, at: 1_770_000_000_000 + i })));
    const r2 = await roster(2, r1, H, H, [H, M], [{ id: D.id, at: 1_760_000_002_000, revoked: false }]);
    const turns: number[] = [];
    for (let i = 0; i < 3; i++) { const rot = await rotateIfDue(h, r2); if (rot) turns.push(h.keyring.activeEpoch); }
    expect(turns).toEqual([2]);
    expect(h.keyring.hasTurnedForRemoval(D.id, 1_760_000_002_000)).toBe(true);
    const r3 = await roster(3, r2, H, H, [H, M], [{ id: D.id, at: 1_760_000_003_000.5, revoked: false }]);
    expect((await verifyRoster(r3, { roomId: ROOM } as never)).ok).toBe(true);
    const turns2: number[] = [];
    for (let i = 0; i < 3; i++) { const rot = await rotateIfDue(h, r3); if (rot) turns2.push(h.keyring.activeEpoch); }
    expect(turns2).toEqual([3]);
    // Kept across a reload (the sync state takes back what the shape check lets through).
    const state = h.keyring.exportSyncState();
    expect(state.turnedRemovals?.[D.id]).toContain(1_760_000_003_000.5);
    expect(state.turnedRemovals?.[D.id]?.length).toBe(16);
  }, 60_000);

  test('a turn whose write fails leaves its removals due (revoked, retired and per-removal marks), and the next pass turns', async () => {
    const [H, M, D, E] = await Promise.all([peer('aaaa0000-0000-4000-8000-00000000000a', 1), peer('bbbb0000-0000-4000-8000-00000000000b', 2), peer('cccc0000-0000-4000-8000-00000000000c', 3), peer('dddd0000-0000-4000-8000-00000000000d', 4)]);
    const store = await new MemoryVfsStore().openRoom(ROOM);
    const h = await VfsRoomEngine.open({ roomId: ROOM, store, selfMemberId: H.memberId, selfDeviceId: H.id, selfRole: 'human', selfEncPrivateKey: H.enc.privateKey,
      selfEncVersion: 1, sign: H.sign, deviceSealKey: sealKey(H.seed), isHost: true });
    const r1 = await roster(1, undefined, H, H, [H, M, D, E]);
    await h.bootstrapEpoch1(r1);
    const r2 = await roster(2, r1, H, H, [H, M], [{ id: D.id, at: 1_760_000_002_000, revoked: true }, { id: E.id, at: 1_760_000_002_001, revoked: false }]);
    const realPut = store.kvPut.bind(store);
    let fail = true;
    (store as { kvPut: typeof store.kvPut }).kvPut = async (key, value) => {
      if (fail && key === vfsMetaKey(ROOM)) throw new Error('disk full');
      return realPut(key, value);
    };
    await expect(rotateIfDue(h, r2)).rejects.toThrow('disk full');
    expect(h.keyring.hasRotatedRevoked(D.id)).toBe(false);
    expect(h.keyring.hasRotatedRetired(E.id)).toBe(false);
    expect(due(r2, h)).toEqual({ revoked: [D.id], retired: [E.id] });
    fail = false;
    expect(await rotateIfDue(h, r2)).toBeDefined();
    expect(due(r2, h)).toEqual({ revoked: [], retired: [] });
  }, 60_000);
});
