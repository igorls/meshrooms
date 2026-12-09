// Removal cutoffs (round 10), adopted from the review's cutoff PoC with its assertions inverted, and extended. Drives the
// product VfsRoomEngine (open, write, rotate, grant, sync, close, reopen), its keyring, protocol.ts keyRotationDue, and
// the canvas engine (createCanvasEngineFromVfs: accept, fold, hydrate, the open-time reconcile, handleHave). The signer
// lookup has the product's shape (peers.ts vfsSignerLookup / browser-agent.ts twin): a listed device -> listed; a device
// the roster names removed -> its `revoked` and `cut`; anything else -> undefined.
import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode, keyRotationDue } from '../protocol';
import { exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RemovedRosterEntry, type RosterBody, type RosterEntry, type SignFn, type SignedRoster } from '../relay-crypto';
import { CANVAS_CUTOFF_PENDING_MAX_GLOBAL, CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER, CANVAS_PENDING_TTL_MS } from '../canvas/constants';
import { createCanvasEngineFromVfs, type CanvasRoomEngine } from '../canvas/engine';
import type { CanvasRecordPacket } from '../canvas/wire';
import { verifiedPriorHosts } from '../roster-signer';
import { VfsRoomEngine, type VfsKeyAcceptContext, type VfsSignerLookup } from './engine';
import { VFS_SYNC_DEFAULT_MAX_ROUNDS, VfsSyncTracker } from './pacing';
import { MemoryVfsStore, type VfsRoomStore } from './store';
import { vfsEpochKey } from './constants';
import { VFS_HAVE_MAX_MISSING_EPOCHS, buildKeyGrantPackets, isVfsHavePacket, type VfsKeyEpochPacket, type VfsKeyWrapPacket, type VfsRecordPacket } from './wire';

const ROOM = '22222222-2222-4222-8222-222222222222';
let n = 0;
const rid = () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`;
const sealKey = (seed: number) => { const k = new Uint8Array(new ArrayBuffer(32)); for (let i = 0; i < 32; i++) k[i] = (seed * 41 + i * 7 + 5) & 0xff; return k; };

type Peer = { id: string; memberId: string; role: 'human'; signPub: string; enc: CryptoKeyPair; encPub: string; sign: SignFn; seed: number };
async function peer(memberId: string, seed: number): Promise<Peer> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  return { id: await deviceId(signPub), memberId, role: 'human', signPub, enc, encPub: await exportRawPublicKey(enc.publicKey), sign, seed };
}
const four = () => Promise.all([
  peer('aaaa0000-0000-4000-8000-000000000001', 1), peer('bbbb0000-0000-4000-8000-000000000002', 2),
  peer('cccc0000-0000-4000-8000-000000000003', 3), peer('dddd0000-0000-4000-8000-000000000004', 4),
]);
const entry = async (p: Peer): Promise<RosterEntry> => ({
  id: p.id, sign: p.signPub, enc: p.encPub, encVersion: 1,
  encSig: await signEncBinding(p.sign, { room: ROOM, deviceId: p.id, enc: p.encPub, encVersion: 1 }), memberId: p.memberId, role: p.role,
});
/** A roster signed by `signer` naming `host`. A removal is marked `cut`, as the host marks one it names first, unless given. */
async function roster(version: number, prev: SignedRoster | undefined, host: Peer, peers: Peer[], removed: Array<Omit<RemovedRosterEntry, 'cut'> & { cut?: true | false }> = [], signer: Peer = host): Promise<SignedRoster> {
  const body: RosterBody = { v: 1, room: ROOM, version, prev: prev ? await hashRosterBody(prev.body) : '', at: 1_750_000_000_000 + version * 1000,
    host: host.id, devices: (await Promise.all(peers.map(entry))).sort((a, b) => a.id.localeCompare(b.id)),
    removed: removed.map(r => { const { cut, ...rest } = r; return cut === false ? rest : { ...rest, cut: true as const }; }) } as RosterBody;
  return signRoster(body, signer.sign);
}
/** The product lookup's shape; `keys` stands in for kept rosters / formerDevices. */
function lookup(r: SignedRoster, keys: Peer[]): VfsSignerLookup {
  return (id: string) => {
    const active = r.body.devices.find(d => d.id === id);
    if (active) return { deviceId: id, memberId: active.memberId, signPublicKey: active.sign, role: active.role, revoked: false, listed: true };
    const removed = r.body.removed.find(x => x.id === id);
    const known = keys.find(k => k.id === id);
    if (removed && known) return { deviceId: id, memberId: known.memberId, signPublicKey: known.signPub, role: 'human', revoked: !!removed.revoked, listed: false, cut: removed.cut === true };
    return undefined;
  };
}

type Holder = { p: Peer; base: MemoryVfsStore; store: VfsRoomStore; vfs: VfsRoomEngine; cv: CanvasRoomEngine; host: boolean; pinnedHost?: string };
async function open(p: Peer, base: MemoryVfsStore, host: boolean, pinnedHost?: string, now?: () => number): Promise<Holder> {
  const store = await base.openRoom(ROOM);
  const vfs = await VfsRoomEngine.open({ roomId: ROOM, store, selfMemberId: p.memberId, selfDeviceId: p.id, selfSignPublicKey: p.signPub, selfRole: p.role,
    selfEncPrivateKey: p.enc.privateKey, selfEncVersion: 1, sign: p.sign, deviceSealKey: sealKey(p.seed), isHost: host, ...(pinnedHost ? { pinnedHost } : {}) });
  const cv = await createCanvasEngineFromVfs({ vfsEngine: vfs, store, sign: p.sign, deviceSealKey: sealKey(p.seed), ...(now ? { now } : {}) });
  return { p, base, store, vfs, cv, host, ...(pinnedHost ? { pinnedHost } : {}) };
}
const holder = (p: Peer, host: boolean, pinnedHost?: string, now?: () => number) => open(p, new MemoryVfsStore(), host, pinnedHost, now);
async function reopen(h: Holder): Promise<Holder> { await h.vfs.close(); return open(h.p, h.base, h.host, h.pinnedHost); }
async function keys(to: Holder, packets: ReadonlyArray<VfsKeyEpochPacket | VfsKeyWrapPacket>, r: SignedRoster, priorHost?: Peer) {
  const ctx = { roster: r, ...(priorHost ? { trustedPriorHosts: { [priorHost.id]: priorHost.signPub } } : {}) };
  for (const pkt of packets) { if (pkt.kind === 'vfs-key-epoch') await to.vfs.acceptKeyEpoch(pkt, ctx); else await to.vfs.acceptKeyWrap(pkt, ctx); }
}
async function deliver(to: Holder, recs: readonly VfsRecordPacket[], l: VfsSignerLookup): Promise<string[]> {
  const out: string[] = [];
  for (const rec of recs) { try { await to.vfs.acceptRecord(rec, l); out.push('ok'); } catch (e) { out.push((e as { code?: string }).code ?? String(e)); } }
  return out;
}
/** Pulls what `from` serves to `to` (VFS have/ops pages); returns the rejected codes. */
async function pull(to: Holder, from: Holder, r: SignedRoster, l: VfsSignerLookup): Promise<string[]> {
  const rejected: string[] = []; let cursor: string | undefined;
  for (let i = 0; i < 64; i++) {
    const resp = await from.vfs.handleHave(await to.vfs.buildHave(cursor ? { cursor } : undefined));
    await keys(to, resp.keyPackets, r);
    if (!resp.opsPages.length) break;
    let more = false;
    for (const page of resp.opsPages) {
      const res = await to.vfs.acceptOps(page, l, { catchUpMode: true });
      rejected.push(...res.rejected.map(x => x.code));
      if (page.more && page.nextCursor) { cursor = page.nextCursor; more = true; }
    }
    if (!more) break;
  }
  return rejected;
}
/** One canvas exchange as the product runs it (a have, pages while `more`), the sender judging what it offers with `lf`. */
async function canvasPull(to: Holder, from: Holder, canvasId: string, l: VfsSignerLookup, lf: VfsSignerLookup = l, skip?: (r: CanvasRecordPacket) => boolean) {
  const out = { offered: 0, applied: 0, pending: 0, rejected: [] as string[] };
  let cursor: string | undefined;
  for (let i = 0; i < 64; i++) {
    const page = await from.cv.handleHave(await to.cv.buildHave({ canvasId, ...(cursor ? { cursor } : {}) }), lf);
    if (!page) break;
    const records = skip ? page.records.filter(r => !skip(r)) : page.records;
    out.offered += records.length;
    if (records.length) {
      const res = await to.cv.acceptOps({ ...page, records }, l);
      out.applied += res.applied; out.pending += res.pending; out.rejected.push(...res.rejected.map(x => x.code ?? x.message));
    }
    if (!page.more || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}
const docs = (h: Holder) => h.vfs.listDocs().map(d => d.path).sort();
async function objects(h: Holder, canvasId: string, l?: VfsSignerLookup): Promise<number | string> {
  try { return (await h.cv.getCanvasState(canvasId, l)).liveCount; } catch (e) { return (e as { code?: string }).code ?? String(e); }
}
/** The epochs of the cutoffs `h` holds for `dev` (unheld epochs left out). */
const cutEpochs = (h: Holder, dev: string) => h.vfs.getRevocationCutoffs(dev).filter(c => !c.unheld).map(c => c.epoch);
const heldOf = (h: Holder, dev: string) => [...(h.vfs as unknown as { recordsByCid: Map<string, { deviceId: string; cid: string }> }).recordsByCid.values()].filter(r => r.deviceId === dev).map(r => r.cid).sort();
async function rotateIfDue(h: Holder, r: SignedRoster) {
  const due = keyRotationDue(r.body.removed, [], h.vfs.keyring);
  if (!due.revoked.length && !due.retired.length) return undefined;
  return h.vfs.rotateEpoch(r, due.retired.length ? { retiredIds: due.retired } : undefined);
}
async function grant(from: Holder, to: Holder, r: SignedRoster, priorHost?: Peer) {
  const e = r.body.devices.find(d => d.id === to.p.id)!;
  const ctx = { roster: r, ...(priorHost ? { trustedPriorHosts: { [priorHost.id]: priorHost.signPub } } : {}) };
  for (const pkt of await from.vfs.createKeyGrantPackets(e, r)) await to.vfs.acceptKeyGrant(pkt, ctx);
}

/** H hosts; M and D members; D writes, is removed (revoked), listed again on the same key, writes again. */
async function relisted() {
  const [H, M, D, N] = await four();
  const all = [H, M, D, N];
  const r1 = await roster(1, undefined, H, [H, M, D]);
  const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
  const boot = await h.vfs.bootstrapEpoch1(r1);
  await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
  const l1 = lookup(r1, all);
  const one = await d.vfs.createDoc({ path: 'one.md', content: 'first membership', requestId: rid() });
  await deliver(h, one.outbound, l1); await deliver(m, one.outbound, l1);
  const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
  await d.cv.addObject({ canvasId, kind: 'note', text: 'D note, first membership', requestId: rid() });
  await canvasPull(h, d, canvasId, l1); await canvasPull(m, d, canvasId, l1);
  const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
  const rot = await rotateIfDue(h, r2);
  await keys(m, rot!.packets, r2);
  const r3 = await roster(3, r2, H, [H, M, D]);
  await grant(h, d, r3);
  const l3 = lookup(r3, all);
  const two = await d.vfs.createDoc({ path: 'two.md', content: 'second membership', requestId: rid() });
  const accH = await deliver(h, two.outbound, l3), accM = await deliver(m, two.outbound, l3);
  await d.cv.addObject({ canvasId, kind: 'note', text: 'D note, second membership', requestId: rid() });
  await canvasPull(h, d, canvasId, l3); await canvasPull(m, d, canvasId, l3);
  return { H, M, D, N, all, h, m, d, r1, r2, r3, l3, canvasId, accH, accM };
}

describe('removal cutoffs (round 10)', () => {
  test('the host can read its own canvas notes on an offline reopen with no roster lookup', async () => {
    const [H] = await four();
    const h = await holder(H, true);
    await h.vfs.bootstrapEpoch1(await roster(1, undefined, H, [H]));
    const { canvasId } = await h.cv.createCanvas({ title: 'Planning', requestId: rid() });
    await h.cv.addObject({ canvasId, kind: 'note', text: 'Offline note', requestId: rid() });
    const offline = await reopen(h);
    expect((await offline.cv.readCanvas({ canvasId })).objects.map(o => o.text)).toContain('Offline note');
  });
  test('PoC case 1 inverted: a device listed again keeps its second-membership records on every holder: live, reopened, synced, newcomer, host reopened', async () => {
    const s = await relisted();
    const { h, l3, canvasId } = s;
    expect(s.accH.length).toBeGreaterThan(0);
    expect(s.accH.every(x => x === 'ok')).toBe(true); expect(s.accM.every(x => x === 'ok')).toBe(true);
    expect(docs(h)).toEqual(['one.md', 'two.md']); expect(docs(s.m)).toEqual(['one.md', 'two.md']);
    expect(await objects(h, canvasId, l3)).toBe(2); expect(await objects(s.m, canvasId, l3)).toBe(2);
    let m = await reopen(s.m);
    expect(docs(m)).toEqual(['one.md', 'two.md']);
    expect(await objects(m, canvasId, l3)).toBe(2);
    expect(await pull(m, h, s.r3, l3)).toEqual([]);
    expect((await canvasPull(m, h, canvasId, l3)).rejected).toEqual([]);
    m = await reopen(m);
    expect(docs(m)).toEqual(['one.md', 'two.md']);
    expect(await objects(m, canvasId, l3)).toBe(2);
    // A newcomer granted by H syncs from it, then reopens.
    const r4 = await roster(4, s.r3, s.H, [s.H, s.M, s.D, s.N]);
    const nh = await holder(s.N, false, s.H.id);
    await grant(h, nh, r4);
    const l4 = lookup(r4, s.all);
    expect(await pull(nh, h, r4, l4)).toEqual([]);
    expect((await canvasPull(nh, h, canvasId, l4)).rejected).toEqual([]);
    expect(docs(nh)).toEqual(['one.md', 'two.md']); expect(await objects(nh, canvasId, l4)).toBe(2);
    const n2 = await reopen(nh);
    expect(docs(n2)).toEqual(['one.md', 'two.md']); expect(await objects(n2, canvasId, l4)).toBe(2);
    // H itself reopened.
    const h2 = await reopen(h);
    expect(docs(h2)).toEqual(['one.md', 'two.md']); expect(await objects(h2, canvasId, l3)).toBe(2);
  }, 120_000);

  test('PoC case 2 inverted: a second removal signs a second cutoff; second-membership records stay on the live holders, a later loader and the canvas; what D writes after is refused', async () => {
    const s = await relisted();
    const { h, m, canvasId } = s;
    const r4 = await roster(4, s.r3, s.H, [s.H, s.M], [{ id: s.D.id, at: 1_750_000_004_000, revoked: true }]);
    const rot = await rotateIfDue(h, r4);
    expect(rot).toBeDefined();
    expect(rot!.record.header.body.revocationCutoffs?.[s.D.id]).toBeDefined();
    expect(rot!.record.header.body.canvasRevocationCutoffs?.[s.D.id]).toBeDefined();
    expect(cutEpochs(h, s.D.id)).toEqual([2, 3]);
    await keys(m, rot!.packets, r4);
    const l4 = lookup(r4, s.all);
    expect(docs(h)).toEqual(['one.md', 'two.md']); expect(docs(m)).toEqual(['one.md', 'two.md']);
    expect(await objects(h, canvasId, l4)).toBe(2); expect(await objects(m, canvasId, l4)).toBe(2);
    // D, still holding epoch 2, writes after its second removal: refused on both.
    const late = await s.d.vfs.createDoc({ path: 'after.md', content: 'removed again', requestId: rid() });
    expect(await deliver(h, late.outbound, l4)).toEqual(late.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
    expect(await deliver(m, late.outbound, l4)).toEqual(late.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
    await s.d.cv.addObject({ canvasId, kind: 'note', text: 'after the second removal', requestId: rid() });
    const cvLate = await canvasPull(m, s.d, canvasId, l4);
    expect(cvLate.applied).toBe(0);
    expect(cvLate.rejected.every(c => c === 'VFS_EPOCH_UNAUTHORIZED')).toBe(true);
    expect(await objects(m, canvasId, l4)).toBe(2);
    // A later loader.
    const r5 = await roster(5, r4, s.H, [s.H, s.M, s.N], r4.body.removed.map(r => ({ ...r })));
    const nh = await holder(s.N, false, s.H.id);
    await grant(h, nh, r5);
    const l5 = lookup(r5, s.all);
    expect(await pull(nh, h, r5, l5)).toEqual([]);
    await canvasPull(nh, h, canvasId, l5);
    expect(docs(nh)).toEqual(['one.md', 'two.md']); expect(await objects(nh, canvasId, l5)).toBe(2);
    const m2 = await reopen(m);
    expect(docs(m2)).toEqual(['one.md', 'two.md']); expect(await objects(m2, canvasId, l4)).toBe(2);
  }, 120_000);

  test('PoC case 3 inverted: a removal without the revoked flag signs a cutoff: what the removed device writes after it is refused on every holder', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    const shared = await h.vfs.createDoc({ path: 'shared.md', content: 'by the host\n', requestId: rid() });
    await deliver(m, shared.outbound, l1); await deliver(d, shared.outbound, l1);
    const mine = await d.vfs.createDoc({ path: 'by-d.md', content: 'D, while listed', requestId: rid() });
    await deliver(h, mine.outbound, l1); await deliver(m, mine.outbound, l1);
    const canvasId = (await h.cv.createCanvas({ title: 'H board', requestId: rid() })).canvasId;
    await canvasPull(m, h, canvasId, l1); await canvasPull(d, h, canvasId, l1);
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: false }]);
    const rot = await rotateIfDue(h, r2);
    expect(rot!.record.header.body.revocationCutoffs?.[D.id]).toBeDefined();
    await keys(m, rot!.packets, r2);
    const l2 = lookup(r2, all);
    const edit = await d.vfs.writeDoc({ nodeIdOrPath: 'shared.md', content: 'by the host\nrewritten by D after its removal\n', requestId: rid() });
    const fresh = await d.vfs.createDoc({ path: 'after-removal.md', content: 'D, removed', requestId: rid() });
    await d.cv.addObject({ canvasId, kind: 'note', text: 'D after removal', requestId: rid() });
    const after = [...edit.outbound, ...fresh.outbound];
    expect(await deliver(h, after, l2)).toEqual(after.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
    expect(await deliver(m, after, l2)).toEqual(after.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
    expect((await canvasPull(h, d, canvasId, l2)).applied).toBe(0);
    expect((await canvasPull(m, d, canvasId, l2)).applied).toBe(0);
    for (const x of [h, m]) {
      expect(docs(x)).toEqual(['by-d.md', 'shared.md']);
      expect(x.vfs.readDoc('shared.md').text).toBe('by the host\n');
      expect(await objects(x, canvasId, l2)).toBe(0);
    }
    const r3 = await roster(3, r2, H, [H, M, N], r2.body.removed.map(r => ({ ...r })));
    const nh = await holder(N, false, H.id);
    await grant(h, nh, r3);
    expect(await pull(nh, h, r3, lookup(r3, all))).toEqual([]);
    expect(docs(nh)).toEqual(['by-d.md', 'shared.md']);
    expect(nh.vfs.readDoc('shared.md').text).toBe('by the host\n');
  }, 120_000);

  test('PoC case 4 inverted: a removal whose cutoff has not arrived leaves the device\'s records pending, held ones kept; they settle when the header arrives', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true); let m = await holder(M, false, H.id); const d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    const pre = await d.vfs.createDoc({ path: 'pre.md', content: 'before removal', requestId: rid() });
    await deliver(h, pre.outbound, l1); await deliver(m, pre.outbound, l1);
    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await d.cv.addObject({ canvasId, kind: 'note', text: 'before removal', requestId: rid() });
    await canvasPull(h, d, canvasId, l1); await canvasPull(m, d, canvasId, l1);
    // Before the removal, H (not M) takes a second doc and note of D's.
    const late = await d.vfs.createDoc({ path: 'late.md', content: 'also before removal', requestId: rid() });
    await deliver(h, late.outbound, l1);
    await d.cv.addObject({ canvasId, kind: 'note', text: 'also before removal', requestId: rid() });
    await canvasPull(h, d, canvasId, l1);
    // D removed; M takes the roster (cut) but not the turn's header.
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot = await rotateIfDue(h, r2);
    const l2 = lookup(r2, all);
    // And after its removal D writes once more.
    const post = await d.vfs.createDoc({ path: 'post.md', content: 'after removal', requestId: rid() });
    await d.cv.addObject({ canvasId, kind: 'note', text: 'after removal', requestId: rid() });
    expect(docs(m)).toEqual(['pre.md']); expect(await objects(m, canvasId, l2)).toBe(1);
    expect(await deliver(m, late.outbound, l2)).toEqual(late.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    expect(await deliver(m, post.outbound, l2)).toEqual(post.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    const fromD = await canvasPull(m, d, canvasId, l2, lookup(r1, all));
    expect(fromD.pending).toBe(2);
    expect(fromD.rejected).toEqual([]);
    m = await reopen(m);
    expect(docs(m)).toEqual(['pre.md']); expect(await objects(m, canvasId, l2)).toBe(1);
    // The header arrives: what H held at the turn is taken (offered again by the next sync), what it did not is refused.
    await keys(m, rot!.packets, r2);
    expect(m.vfs.getRevocationCutoff(D.id)?.epoch).toBe(2);
    expect(await pull(m, h, r2, l2)).toEqual([]);
    expect(docs(m)).toEqual(['late.md', 'pre.md']);
    expect(await deliver(m, post.outbound, l2)).toEqual(post.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
    // The canvas records that waited in this engine before the reopen are gone with it; the exchange offers them again.
    await canvasPull(m, h, canvasId, l2);
    const again = await canvasPull(m, d, canvasId, l2, lookup(r1, all));
    expect(again.applied).toBe(0);
    expect(await objects(m, canvasId, l2)).toBe(2);
  }, 120_000);

  test('canvas records waiting for a cutoff are tried again when the header arrives, without another exchange', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await d.cv.addObject({ canvasId, kind: 'note', text: 'one', requestId: rid() });
    await canvasPull(h, d, canvasId, l1);
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: false }]);
    const rot = await rotateIfDue(h, r2);
    await d.cv.addObject({ canvasId, kind: 'note', text: 'after removal', requestId: rid() });
    const l2 = lookup(r2, all);
    const got = await canvasPull(m, d, canvasId, l2, l1);
    expect(got.offered).toBeGreaterThan(1);
    expect(got.pending).toBe(got.offered); expect(got.applied).toBe(0);
    expect(await objects(m, canvasId, l2)).toBe(0);
    await keys(m, rot!.packets, r2);
    expect(await objects(m, canvasId, l2)).toBe(1);
    // And the holder offers nothing it would not take itself (E6): D's refused note is not passed on.
    const nh = await holder(N, false, H.id);
    const r3 = await roster(3, r2, H, [H, M, N], r2.body.removed.map(r => ({ ...r })));
    await grant(h, nh, r3);
    const l3 = lookup(r3, all);
    const fromM = await canvasPull(nh, m, canvasId, l3);
    expect(fromM.rejected).toEqual([]);
    expect(await objects(nh, canvasId, l3)).toBe(1);
  }, 120_000);

  test('pending is bounded and never remembered as refused: the canvas keeps at most its per-member cap of waiting records and drops them after the TTL; a document record waiting is not stored; the re-offer stops after the sync rounds of one frontier; all are taken once the header arrives', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    let clock = 1_750_000_100_000;
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id, () => clock), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await canvasPull(h, d, canvasId, l1); await canvasPull(m, d, canvasId, l1);
    // Before its removal D writes more notes than the per-member cap, and a document; only H takes them.
    const extra = CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER + 6;
    for (let i = 0; i < extra; i++) await d.cv.addObject({ canvasId, kind: 'note', text: `note ${i}`, requestId: rid() });
    await canvasPull(h, d, canvasId, l1);
    const doc = await d.vfs.createDoc({ path: 'held-by-h.md', content: 'written before the removal', requestId: rid() });
    await deliver(h, doc.outbound, l1);
    expect(await objects(h, canvasId, l1)).toBe(extra);
    // D removed; H turns the key; M has the roster, not the header.
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot = await rotateIfDue(h, r2);
    const l2 = lookup(r2, all);
    const waiting = () => [...(m.cv as unknown as { pendingRecords: Map<string, { reason: string; memberId: string }> }).pendingRecords.values()];

    // Canvas: every offered record waits; the buffer holds at most the per-member cap of them.
    const got = await canvasPull(m, d, canvasId, l2, l1);
    expect(got.offered).toBeGreaterThan(CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER);
    expect(got.pending).toBe(got.offered); expect(got.rejected).toEqual([]);
    expect(waiting().length).toBe(CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER);
    expect(waiting().every(w => w.reason === 'cutoff' && w.memberId === D.memberId)).toBe(true);
    // Past the TTL they are dropped, not refused: nothing waits and nothing was folded in.
    clock += CANVAS_PENDING_TTL_MS + 1;
    expect(await m.cv.drainCutoffPending([D.id])).toBe(0);
    expect(waiting().length).toBe(0);
    expect(await objects(m, canvasId, l2)).toBe(0);

    // Documents: a waiting record is refused for now and not stored, every time it is offered.
    for (let i = 0; i < 3; i++) expect(await deliver(m, doc.outbound, l2)).toEqual(doc.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    expect(heldOf(m, D.id)).toEqual([]);
    // The re-offer: each incomplete cycle waits before the next, and one frontier gets at most the tracker's rounds. The
    // pending records store nothing, so M's frontier does not move and the loop ends there until something changes it
    // (a new record, or a key epoch, wrap or grant installed, which syncs again).
    let t = 0;
    const tracker = new VfsSyncTracker({ now: () => t });
    const frontier = await m.vfs.getFrontierHash();
    let rounds = 0;
    while (tracker.shouldSendHave(H.id, frontier) && rounds < 1000) {
      tracker.markHaveSent(H.id, frontier);
      rounds++;
      const resp = await h.vfs.handleHave(await m.vfs.buildHave());
      let incomplete = false;
      for (const page of resp.opsPages) {
        const res = await m.vfs.acceptOps(page, l2, { catchUpMode: true });
        if (res.rejected.length) incomplete = true;
        expect(res.rejected.every(x => x.code === 'VFS_CUTOFF_PENDING')).toBe(true);
      }
      expect(incomplete).toBe(true);
      const decision = tracker.recordOpsReceived(H.id, { more: false, retryAfterMs: 5_000, currentFrontierHash: await m.vfs.getFrontierHash() });
      expect(decision.action).toBe('wait');
      t += 5_000;
    }
    expect(rounds).toBe(VFS_SYNC_DEFAULT_MAX_ROUNDS);
    expect(await m.vfs.getFrontierHash()).toBe(frontier);

    // The header arrives: the same records, offered again, are taken (H held them at the turn).
    await keys(m, rot!.packets, r2);
    expect(await pull(m, h, r2, l2)).toEqual([]);
    expect(heldOf(m, D.id).length).toBeGreaterThan(0);
    expect(docs(m)).toEqual(['held-by-h.md']);
    const again = await canvasPull(m, h, canvasId, l2);
    expect(again.rejected).toEqual([]);
    expect(await objects(m, canvasId, l2)).toBe(extra);
  }, 120_000);

  test('a sender does not offer canvas records it would not take now (a removed device, no cutoff yet), and offers them once the cutoff takes them', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const r1 = await roster(1, undefined, H, [H, M, D, N]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id), nh = await holder(N, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    for (const x of [m, d, nh]) await keys(x, boot.packets, r1);
    const l1 = lookup(r1, all);
    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await d.cv.addObject({ canvasId, kind: 'note', text: 'D', requestId: rid() });
    await canvasPull(h, d, canvasId, l1); await canvasPull(m, d, canvasId, l1);
    const r2 = await roster(2, r1, H, [H, M, N], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot = await rotateIfDue(h, r2);
    const l2 = lookup(r2, all);
    // M holds D's records and knows of the removal, not its cutoff: it does not pass them on.
    expect(await m.cv.handleHave(await nh.cv.buildHave({ canvasId }), l2)).toBeNull();
    await keys(m, rot!.packets, r2); await keys(nh, rot!.packets, r2);
    const after = await canvasPull(nh, m, canvasId, l2);
    expect(after.rejected).toEqual([]);
    expect(await objects(nh, canvasId, l2)).toBe(1);
  }, 120_000);

  test('a handoff between the steps: the new host signs the second cutoff from what it holds; records only the old host held are refused everywhere', async () => {
    const [H, M, D] = await four();
    const all = [H, M, D];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    const one = await d.vfs.createDoc({ path: 'one.md', content: 'first', requestId: rid() });
    await deliver(h, one.outbound, l1); await deliver(m, one.outbound, l1);
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    await keys(m, (await rotateIfDue(h, r2))!.packets, r2);
    const r3 = await roster(3, r2, H, [H, M, D]);
    await grant(h, d, r3);
    const l3 = lookup(r3, all);
    const two = await d.vfs.createDoc({ path: 'two.md', content: 'second, both hold it', requestId: rid() });
    await deliver(h, two.outbound, l3); await deliver(m, two.outbound, l3);
    const three = await d.vfs.createDoc({ path: 'three.md', content: 'second, only the old host holds it', requestId: rid() });
    await deliver(h, three.outbound, l3);
    // H hands the room to M; M removes D again.
    const r4 = await roster(4, r3, M, [H, M, D], [], H);
    const r5 = await roster(5, r4, M, [H, M], [{ id: D.id, at: 1_750_000_005_000, revoked: true }]);
    const mHost = await reopen({ ...m, host: true });
    const rot = await rotateIfDue(mHost, r5);
    expect(rot).toBeDefined();
    expect(cutEpochs(mHost, D.id)).toEqual([2, 3]);
    await keys(h, rot!.packets, r5, H);
    const l5 = lookup(r5, all);
    expect(docs(mHost)).toEqual(['one.md', 'two.md']);
    expect(docs(h)).toEqual(['one.md', 'two.md']);
    expect(await deliver(mHost, three.outbound, l5)).toEqual(three.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
  }, 120_000);

  test('two cutoffs for one removal from two hosts (handoff): each record is judged by one of them, so the second cannot refuse what the first kept', async () => {
    const [H, M, D, X] = await four();
    const all = [H, M, D, X];
    const r1 = await roster(1, undefined, H, [H, M, D, X]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id), x = await holder(X, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    for (const y of [m, d, x]) await keys(y, boot.packets, r1);
    const l1 = lookup(r1, all);
    const both = await d.vfs.createDoc({ path: 'both.md', content: 'H and M hold it', requestId: rid() });
    await deliver(h, both.outbound, l1); await deliver(m, both.outbound, l1); await deliver(x, both.outbound, l1);
    const onlyH = await d.vfs.createDoc({ path: 'only-h.md', content: 'only the first host holds it', requestId: rid() });
    await deliver(h, onlyH.outbound, l1);
    // H removes D and turns: the first cutoff names both documents. M takes the turn; X misses it.
    const r2 = await roster(2, r1, H, [H, M, X], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const first = await rotateIfDue(h, r2);
    await keys(m, first!.packets, r2);
    // H hands the room to M before M fetched only-h.md. M has no recorded time for the removal: it turns and signs a
    // second cutoff for the same removal from what it holds (only both.md).
    const r3 = await roster(3, r2, M, [H, M, X], r2.body.removed.map(r => ({ ...r })), H);
    const mHost = await reopen({ ...m, host: true });
    const second = await rotateIfDue(mHost, r3);
    expect(second).toBeDefined();
    expect(cutEpochs(mHost, D.id)).toEqual([2, 3]);
    const l3 = lookup(r3, all);
    // The second cutoff judges only records signed at epoch 2, which D never held: only-h.md (epoch 1) is judged by the
    // first. M takes it from H afterwards; H keeps it after installing the second header.
    expect(await deliver(mHost, onlyH.outbound, l3)).toEqual(onlyH.outbound.map(() => 'ok'));
    await keys(h, second!.packets, r3, H);
    expect(docs(h)).toEqual(['both.md', 'only-h.md']);
    expect(docs(mHost)).toEqual(['both.md', 'only-h.md']);
    // X missed the first turn and installs the second header first: it holds only the second cutoff until the first
    // header reaches it (with the grant), and the record waits rather than being judged by the second.
    await keys(x, second!.packets, r3, H);
    expect(cutEpochs(x, D.id)).toEqual([3]);
    expect(x.vfs.getRevocationCutoffs(D.id).filter(c => c.unheld).map(c => c.epoch)).toEqual([2]);
    const atX = await deliver(x, onlyH.outbound, l3);
    expect(atX).toEqual(onlyH.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    await grant(mHost, x, r3, H);
    expect(cutEpochs(x, D.id)).toEqual([2, 3]);
    expect(await deliver(x, onlyH.outbound, l3)).toEqual(onlyH.outbound.map(() => 'ok'));
    expect(docs(x)).toEqual(['both.md', 'only-h.md']);
  }, 120_000);

  test('R11-1: a key turn whose write fails leaves nothing behind; the retry signs both cutoffs, and a member that takes only the retry holds them (the removed device’s records wait before it, and are judged by it after)', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    // H holds a document and a note of D's; M does not yet.
    const pre = await d.vfs.createDoc({ path: 'pre.md', content: 'D before removal', requestId: rid() });
    await deliver(h, pre.outbound, l1);
    const board = await d.cv.createCanvas({ title: 'D board', requestId: rid() });
    const note = await d.cv.addObject({ canvasId: board.canvasId, kind: 'note', text: 'before removal', requestId: rid() });
    for (const p of [...board.outbound, ...note.outbound]) await h.cv.acceptRecord(p, l1);
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const l2 = lookup(r2, all);
    // The turn's write fails once.
    const kvPut = h.store.kvPut.bind(h.store);
    let failNext = true;
    h.store.kvPut = async (k: string, v: Uint8Array) => { if (failNext) { failNext = false; throw new Error('disk full'); } return kvPut(k, v); };
    await expect(rotateIfDue(h, r2)).rejects.toThrow('disk full');
    expect(h.vfs.keyring.activeEpoch).toBe(1);
    expect(cutEpochs(h, D.id)).toEqual([]);
    expect(h.vfs.getCanvasRevocationCutoffs(D.id)).toEqual([]);
    expect(keyRotationDue(r2.body.removed, [], h.vfs.keyring).revoked).toEqual([D.id]);
    // Before any cutoff reaches M, D's records wait there (not refused).
    expect(await deliver(m, pre.outbound, l2)).toEqual(pre.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    // The retry: epoch 2, with D's document and canvas cutoffs.
    const retry = await rotateIfDue(h, r2);
    expect(retry!.epoch).toBe(2);
    expect(retry!.record.header.body.revocationCutoffs?.[D.id]).toBeDefined();
    expect(retry!.record.header.body.canvasRevocationCutoffs?.[D.id]).toBeDefined();
    // M takes only the retry's packets: it holds both cutoffs, and D's records are judged by them.
    await keys(m, retry!.packets, r2);
    expect(cutEpochs(m, D.id)).toEqual([2]);
    expect(m.vfs.getCanvasRevocationCutoffs(D.id).filter(c => !c.unheld).map(c => c.epoch)).toEqual([2]);
    expect(await deliver(m, pre.outbound, l2)).toEqual(pre.outbound.map(() => 'ok'));
    const cv = await canvasPull(m, h, board.canvasId, l2);
    expect(cv.rejected).toEqual([]);
    expect(await objects(m, board.canvasId, l2)).toBe(1);
    // What H did not hold is refused by the cutoff.
    const late = await d.vfs.createDoc({ path: 'late.md', content: 'after', requestId: rid() });
    expect(await deliver(m, late.outbound, l2)).toEqual(late.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
  }, 120_000);

  test('R11: a failed key turn followed by a roster that removes another device: the epoch the failed turn minted is never handed to it', async () => {
    const [H, M, D, E] = await four();
    const all = [H, M, D, E];
    const r1 = await roster(1, undefined, H, [H, M, D, E]);
    const h = await holder(H, true), m = await holder(M, false, H.id), e = await holder(E, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(e, boot.packets, r1);
    // r2 removes D; the failed turn wraps its epoch for E (still listed then).
    const r2 = await roster(2, r1, H, [H, M, E], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const kvPut = h.store.kvPut.bind(h.store);
    let failNext = true;
    h.store.kvPut = async (k: string, v: Uint8Array) => { if (failNext) { failNext = false; throw new Error('disk full'); } return kvPut(k, v); };
    await expect(rotateIfDue(h, r2)).rejects.toThrow('disk full');
    // Between the failure and the retry, E asks: neither a grant nor a catch-up carries an epoch above 1.
    const grantPkts = await h.vfs.createKeyGrantPackets(r2.body.devices.find(x => x.id === E.id)!, r2);
    for (const pkt of grantPkts) await e.vfs.acceptKeyGrant(pkt, { roster: r2 });
    const served = await h.vfs.handleHave(await e.vfs.buildHave());
    await keys(e, served.keyPackets, r2);
    expect(e.vfs.keyring.activeEpoch).toBe(1);
    // The retry runs under r3, which removes E as well.
    const r3 = await roster(3, r2, H, [H, M], [...r2.body.removed.map(r => ({ ...r })), { id: E.id, at: 1_750_000_003_000, revoked: true }]);
    const retry = await rotateIfDue(h, r3);
    expect(retry!.epoch).toBe(2);
    const wrapped = retry!.packets.flatMap(p => p.kind === 'vfs-key-wrap' ? Object.keys(p.chunk.body.wraps) : []);
    expect(wrapped).toEqual([M.id]);
    const atE: string[] = [];
    for (const pkt of retry!.packets) {
      try { if (pkt.kind === 'vfs-key-epoch') await e.vfs.acceptKeyEpoch(pkt, { roster: r3 }); else await e.vfs.acceptKeyWrap(pkt, { roster: r3 }); atE.push('ok'); }
      catch (err) { atE.push((err as { code?: string }).code ?? String(err)); }
    }
    expect(e.vfs.keyring.getKey(2)).toBeUndefined();
    await expect(h.vfs.createKeyGrantPackets(r2.body.devices.find(x => x.id === E.id)!, r3)).rejects.toBeDefined();
    // M takes epoch 2 and reads what H writes under it; E cannot.
    await keys(m, retry!.packets, r3);
    expect(m.vfs.keyring.activeEpoch).toBe(2);
    void atE; void all;
  }, 120_000);

  test('listed again before any key turn: no cutoff exists for that removal; what the device signed while removed waits, and is taken once it is listed', async () => {
    const [H, M, D] = await four();
    const all = [H, M, D];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const canvasId = (await h.cv.createCanvas({ title: 'H board', requestId: rid() })).canvasId;
    await canvasPull(d, h, canvasId, lookup(r1, all)); await canvasPull(m, h, canvasId, lookup(r1, all));
    // Removed; the host does not turn (offline, or relisted at once), and D writes while removed.
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const l2 = lookup(r2, all);
    const whileRemoved = await d.vfs.createDoc({ path: 'while-removed.md', content: 'signed while removed', requestId: rid() });
    await d.cv.addObject({ canvasId, kind: 'note', text: 'while removed', requestId: rid() });
    expect(await deliver(m, whileRemoved.outbound, l2)).toEqual(whileRemoved.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    expect(await deliver(h, whileRemoved.outbound, l2)).toEqual(whileRemoved.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    expect((await canvasPull(m, d, canvasId, l2, lookup(r1, all))).pending).toBe(1);
    // Listed again: the removal leaves the roster, nothing is due, no cutoff is ever signed for it.
    const r3 = await roster(3, r2, H, [H, M, D]);
    const l3 = lookup(r3, all);
    expect(keyRotationDue(r3.body.removed, [], h.vfs.keyring)).toEqual({ revoked: [], retired: [] });
    expect(cutEpochs(h, D.id)).toEqual([]);
    expect(await deliver(m, whileRemoved.outbound, l3)).toEqual(whileRemoved.outbound.map(() => 'ok'));
    expect(await deliver(h, whileRemoved.outbound, l3)).toEqual(whileRemoved.outbound.map(() => 'ok'));
    await m.cv.drainCutoffPending([D.id], l3);
    expect(await objects(m, canvasId, l3)).toBe(1);
  }, 120_000);

  test('an old keyring upgraded: one turn for every old removal, no new cutoff for them; a legacy revocation still refuses, a legacy retirement keeps today\'s behaviour', async () => {
    const [H, M, D, E] = await four();
    const all = [H, M, D, E];
    const r1 = await roster(1, undefined, H, [H, M, D, E]);
    const h = await holder(H, true), m = await holder(M, false, H.id), e = await holder(E, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    for (const x of [m, e, d]) await keys(x, boot.packets, r1);
    // Removals from before `cut`: D revoked (it got a cutoff then), E retired (it got none).
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true, cut: false }, { id: E.id, at: 1_750_000_002_001, revoked: false, cut: false }]);
    const old = await rotateIfDue(h, r2);
    await keys(m, old!.packets, r2);
    expect(cutEpochs(h, D.id).length).toBe(1);
    expect(cutEpochs(h, E.id).length).toBe(0);
    // The keyring as it was before removal times were recorded: the ids only.
    const marks = h.vfs.keyring.captureTurnMarks();
    h.vfs.keyring.restoreTurnMarks({ revoked: marks.revoked, retired: marks.retired, turned: [] });
    const up = await rotateIfDue(h, r2);
    expect(up).toBeDefined();
    expect(up!.record.header.body.revocationCutoffs).toBeUndefined();
    expect(cutEpochs(h, D.id).length).toBe(1);
    expect(cutEpochs(h, E.id).length).toBe(0);
    expect(await rotateIfDue(h, r2)).toBeUndefined();
    await keys(m, up!.packets, r2);
    const l2 = lookup(r2, all);
    const byD = await d.vfs.createDoc({ path: 'd-after.md', content: 'D', requestId: rid() });
    const byE = await e.vfs.createDoc({ path: 'e-after.md', content: 'E', requestId: rid() });
    expect(await deliver(m, byD.outbound, l2)).toEqual(byD.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));
    // The documented residual: a retirement from before `cut` has no cutoff, and its old-epoch records are still taken.
    expect(await deliver(m, byE.outbound, l2)).toEqual(byE.outbound.map(() => 'ok'));
  }, 120_000);

  test('E5: past a seq gap with more than 128 records the cutoff names 128; the same records are kept and refused on every holder, live and loaded later, documents and canvas', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    // Documents: seq 1 (a.md), seq 2 (gap.md, never to H), then 140 more records on a.md.
    const a = await d.vfs.createDoc({ path: 'a.md', content: 'x', requestId: rid() });
    const gap = await d.vfs.createDoc({ path: 'gap.md', content: 'H never gets this', requestId: rid() });
    await deliver(h, a.outbound, l1); await deliver(m, [...a.outbound, ...gap.outbound], l1);
    for (let i = 0; i < 140; i++) {
      const w = await d.vfs.writeDoc({ nodeIdOrPath: 'a.md', content: `x${i}`, requestId: rid() });
      await deliver(h, w.outbound, l1); await deliver(m, w.outbound, l1);
    }
    // Canvas: a board (cvseq 1), a second board H never gets (cvseq 2), then 140 notes on the first.
    const board = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    const hidden = (await d.cv.createCanvas({ title: 'hidden', requestId: rid() })).canvasId;
    for (let i = 0; i < 140; i++) await d.cv.addObject({ canvasId: board, kind: 'note', text: `n${i}`, requestId: rid() });
    await canvasPull(h, d, board, l1, l1, r => r.canvasId === hidden);
    await canvasPull(m, d, board, l1);
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot = await rotateIfDue(h, r2);
    const c = h.vfs.getRevocationCutoff(D.id)!;
    expect(c.contiguousCidDigest).toBeDefined();
    expect(c.extraCids?.length).toBe(128);
    expect(h.vfs.getCanvasRevocationCutoff(D.id)?.extraCids?.length).toBe(128);
    await keys(m, rot!.packets, r2);
    const l2 = lookup(r2, all);
    const r3 = await roster(3, r2, H, [H, M, N], r2.body.removed.map(r => ({ ...r })));
    const nh = await holder(N, false, H.id);
    await grant(h, nh, r3);
    const l3 = lookup(r3, all);
    await pull(nh, h, r3, l3);
    await canvasPull(nh, h, board, l3);
    const kept = heldOf(h, D.id);
    expect(kept.length).toBe(a.outbound.length + 128);
    expect(heldOf(m, D.id)).toEqual(kept);
    expect(heldOf(nh, D.id)).toEqual(kept);
    expect(docs(m)).toEqual(['a.md']);
    const text = h.vfs.readDoc('a.md').text;
    expect(m.vfs.readDoc('a.md').text).toBe(text); expect(nh.vfs.readDoc('a.md').text).toBe(text);
    const count = await objects(h, board, l2);
    expect(await objects(m, board, l2)).toBe(count); expect(await objects(nh, board, l3)).toBe(count);
    const m2 = await reopen(m);
    expect(heldOf(m2, D.id)).toEqual(kept);
    expect(await objects(m2, board, l2)).toBe(count);
  }, 240_000);
});

// Round 12: a key turn is published only once written; a holder asks for the epochs it missed below its latest.
type Gate = { armed: boolean; reached?: () => void; release?: (fail: boolean) => void };
/** A host whose next store write, once armed, waits until released (and then fails or goes through). */
async function gatedHost(p: Peer, gate: Gate, base = new MemoryVfsStore()): Promise<Holder> {
  const h = await open(p, base, true);
  const kvPut = h.store.kvPut.bind(h.store);
  h.store.kvPut = async (k: string, v: Uint8Array) => {
    if (gate.armed) {
      gate.armed = false;
      const fail = await new Promise<boolean>(res => { gate.release = res; gate.reached?.(); });
      if (fail) throw new Error('disk full');
    }
    return kvPut(k, v);
  };
  return h;
}
const epochOf = (pk: VfsKeyEpochPacket | VfsKeyWrapPacket) => pk.kind === 'vfs-key-epoch' ? pk.header.body.epoch : pk.chunk.body.epoch;
const headerHashAt = (h: Holder, epoch: number) => h.vfs.keyring.getRecord(epoch)?.headerHash;
const extraPeers = (count: number, from: number) => Promise.all(Array.from({ length: count }, (_, i) =>
  peer(`${(from + i).toString(16).padStart(8, '0')}-0000-4000-8000-${(from + i).toString(16).padStart(12, '0')}`, from + i)));

describe('round 12: a key turn is seen only once written; missed epochs are asked for', () => {
  test('a have, a grant and a canvas write while the turn waits on its write see only the persisted epoch; the write fails, the retry mints the same number, and the member that asked, a member that did not and the host share one key and read each other', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const gate: Gate = { armed: false };
    const h = await gatedHost(H, gate), m = await holder(M, false, H.id), nn = await holder(N, false, H.id);
    const r1 = await roster(1, undefined, H, [H, M, D, N]);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(nn, boot.packets, r1);
    const canvasId = (await h.cv.createCanvas({ title: 'H board', requestId: rid() })).canvasId;
    const r2 = await roster(2, r1, H, [H, M, N], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const reached = new Promise<void>(res => { gate.reached = res; });
    gate.armed = true;
    const turn = rotateIfDue(h, r2).then(() => 'ok', (e: Error) => e.message);
    await reached;
    // In the window: nothing of the turn is visible.
    expect(h.vfs.keyring.activeEpoch).toBe(1);
    expect(h.vfs.keyring.listEpochs()).toEqual([1]);
    const served = await h.vfs.handleHave(await m.vfs.buildHave());
    expect(served.keyPackets.map(epochOf)).toEqual([]);
    const nEntry = r2.body.devices.find(d => d.id === N.id)!;
    const grants = await buildKeyGrantPackets(h.vfs.keyring, { recipient: nEntry, roster: r2 });
    expect(grants.flatMap(g => g.grant.body.entries.map(e => e.header.body.epoch))).toEqual([1]);
    await h.cv.addObject({ canvasId, kind: 'note', text: 'written while the turn waits', requestId: rid() });
    const notePacket = (await h.cv.handleHave(await m.cv.buildHave({ canvasId }), lookup(r1, all)))!;
    expect(notePacket.records.length).toBeGreaterThan(0);
    expect(notePacket.records.every(r => r.epoch === 1)).toBe(true);
    // The write fails: the host is where it was; the retry mints epoch 2 again, the only epoch 2 anyone was handed.
    gate.release!(true);
    expect(await turn).toBe('disk full');
    expect(h.vfs.keyring.activeEpoch).toBe(1);
    const retry = await rotateIfDue(h, r2);
    expect(retry!.epoch).toBe(2);
    await keys(m, retry!.packets, r2); await keys(nn, retry!.packets, r2);
    expect(headerHashAt(m, 2)).toBe(headerHashAt(h, 2)!);
    expect(headerHashAt(nn, 2)).toBe(headerHashAt(h, 2)!);
    const l2 = lookup(r2, all);
    const byH = await h.vfs.createDoc({ path: 'by-h.md', content: 'host, after the turn', requestId: rid() });
    expect(await deliver(m, byH.outbound, l2)).toEqual(byH.outbound.map(() => 'ok'));
    expect(await deliver(nn, byH.outbound, l2)).toEqual(byH.outbound.map(() => 'ok'));
    const byM = await m.vfs.createDoc({ path: 'by-m.md', content: 'member', requestId: rid() });
    expect(byM.outbound.every(r => r.epoch === 2)).toBe(true);
    expect(await deliver(h, byM.outbound, l2)).toEqual(byM.outbound.map(() => 'ok'));
    expect(await deliver(nn, byM.outbound, l2)).toEqual(byM.outbound.map(() => 'ok'));
    expect((await canvasPull(m, h, canvasId, l2)).rejected).toEqual([]);
    expect(await objects(m, canvasId, l2)).toBe(1);
    // A next turn chains on for everyone.
    const r3 = await roster(3, r2, H, [H, M], [...r2.body.removed.map(r => ({ ...r })), { id: N.id, at: 1_750_000_003_000, revoked: true }]);
    const rot3 = await rotateIfDue(h, r3);
    await keys(m, rot3!.packets, r3);
    expect(m.vfs.keyring.activeEpoch).toBe(3);
  }, 120_000);

  test('a restarted host can deliver an epoch whose key was saved before the keyring metadata', async () => {
    const [host, member] = await four();
    const original = await holder(host, true);
    const signedRoster = await roster(1, undefined, host, [host, member]);
    await original.vfs.bootstrapEpoch1(signedRoster);

    const key = vfsEpochKey(ROOM, 1);
    const saved = await original.store.kvGet(key);
    expect(saved).toBeDefined();
    const partialStore = new MemoryVfsStore();
    await (await partialStore.openRoom(ROOM)).kvPut(key, saved!);
    const restarted = await open(host, partialStore, true);
    const newcomer = await holder(member, false, host.id);
    const transfer = await restarted.vfs.handleHave(await newcomer.vfs.buildHave());
    await keys(newcomer, transfer.keyPackets, signedRoster);
    expect(newcomer.vfs.keyring.activeEpoch).toBe(1);
    expect(headerHashAt(newcomer, 1)).toBe(headerHashAt(original, 1));
  });

  test('a host that ends between the mint and its write: a fresh start from the store turns again, and every holder has one key per epoch number', async () => {
    const [H, M, D, N] = await four();
    const all = [H, M, D, N];
    const gate: Gate = { armed: false };
    const base = new MemoryVfsStore();
    const h = await gatedHost(H, gate, base), m = await holder(M, false, H.id), nn = await holder(N, false, H.id);
    const r1 = await roster(1, undefined, H, [H, M, D, N]);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(nn, boot.packets, r1);
    const r2 = await roster(2, r1, H, [H, M, N], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const reached = new Promise<void>(res => { gate.reached = res; });
    gate.armed = true;
    const turn = rotateIfDue(h, r2).then(() => 'ok', (e: Error) => e.message);
    await reached;
    // M asks in the window and gets nothing above the persisted epoch.
    const served = await h.vfs.handleHave(await m.vfs.buildHave());
    expect(served.keyPackets).toEqual([]);
    // The process ends here (its write never lands); a fresh engine opens the same store and turns again.
    const h2 = await open(H, base, true);
    expect(h2.vfs.keyring.activeEpoch).toBe(1);
    const rot = await rotateIfDue(h2, r2);
    expect(rot!.epoch).toBe(2);
    await keys(m, rot!.packets, r2); await keys(nn, rot!.packets, r2);
    for (const x of [m, nn]) expect(headerHashAt(x, 2)).toBe(headerHashAt(h2, 2)!);
    const l2 = lookup(r2, all);
    const byM = await m.vfs.createDoc({ path: 'by-m.md', content: 'member', requestId: rid() });
    expect(await deliver(h2, byM.outbound, l2)).toEqual(byM.outbound.map(() => 'ok'));
    expect(await deliver(nn, byM.outbound, l2)).toEqual(byM.outbound.map(() => 'ok'));
    // The ended process's write, had it been let through, is not what this test is about: let it fail and end.
    gate.release!(true);
    expect(await turn).toBe('disk full');
  }, 120_000);

  test('removed twice, a holder that missed the first turn heals by asking: from the host and from a member, documents and canvas', async () => {
    const [H, M, D, P] = await four();
    const [Q] = await extraPeers(1, 0x71);
    const all = [H, M, D, P, Q!];
    const h = await holder(H, true), m = await holder(M, false, H.id), d = await holder(D, false, H.id);
    const p = await holder(P, false, H.id), q = await holder(Q!, false, H.id);
    const r1 = await roster(1, undefined, H, [H, M, D, P, Q!]);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    for (const x of [m, d, p, q]) await keys(x, boot.packets, r1);
    const l1 = lookup(r1, all);
    const a = await d.vfs.createDoc({ path: 'by-d-epoch1.md', content: 'D, first membership', requestId: rid() });
    await deliver(h, a.outbound, l1); await deliver(p, a.outbound, l1);
    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await d.cv.addObject({ canvasId, kind: 'note', text: 'D note, epoch 1', requestId: rid() });
    await canvasPull(h, d, canvasId, l1); await canvasPull(p, d, canvasId, l1);
    // D removed: epoch 2 (D's first cutoff), which M and Q never get; P does.
    const r2 = await roster(2, r1, H, [H, M, P, Q!], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot2 = await rotateIfDue(h, r2);
    await keys(p, rot2!.packets, r2);
    // Listed again, removed again: epoch 3 (D's second cutoff), which everyone gets; then listed again.
    const r3 = await roster(3, r2, H, [H, M, D, P, Q!]);
    const r4 = await roster(4, r3, H, [H, M, P, Q!], [{ id: D.id, at: 1_750_000_004_000, revoked: true }]);
    const rot4 = await rotateIfDue(h, r4);
    for (const x of [m, p, q]) await keys(x, rot4!.packets, r4);
    const r5 = await roster(5, r4, H, [H, M, D, P, Q!]);
    const l5 = lookup(r5, all);
    for (const x of [m, q]) {
      expect(x.vfs.keyring.listEpochs()).toEqual([1, 3]);
      expect(x.vfs.getRevocationCutoffs(D.id).map(c => [c.epoch, !!c.unheld])).toEqual([[2, true], [3, false]]);
      expect((await x.vfs.buildHave()).missingEpochs).toEqual([2]);
      expect(await deliver(x, a.outbound, l5)).toEqual(a.outbound.map(() => 'VFS_CUTOFF_PENDING'));
    }
    // M asks the host, Q asks a member: each gets epoch 2 (its own wrap), D's records are then taken.
    for (const [x, from] of [[m, h], [q, p]] as const) {
      expect(await pull(x, from, r5, l5)).toEqual([]);
      expect(x.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
      expect(x.vfs.keyring.activeEpoch).toBe(3);
      expect(headerHashAt(x, 2)).toBe(headerHashAt(h, 2)!);
      expect(x.vfs.getRevocationCutoffs(D.id).some(c => c.unheld)).toBe(false);
      expect((await x.vfs.buildHave()).missingEpochs).toBeUndefined();
      expect(docs(x)).toEqual(['by-d-epoch1.md']);
      expect((await canvasPull(x, from, canvasId, l5)).rejected).toEqual([]);
      expect(await objects(x, canvasId, l5)).toBe(1);
      // And it stays after a reopen.
      const again = await reopen(x);
      expect(docs(again)).toEqual(['by-d-epoch1.md']);
      expect(await objects(again, canvasId, l5)).toBe(1);
    }
  }, 120_000);

  test('a device asking for an epoch it was never wrapped for gets nothing for it, from the host or a member', async () => {
    const [H, M, X, E] = await four();
    const all = [H, M, X, E];
    const h = await holder(H, true), m = await holder(M, false, H.id), x = await holder(X, false, H.id);
    const r1 = await roster(1, undefined, H, [H, M, X, E]);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(x, boot.packets, r1);
    // X removed: epoch 2 is wrapped for H, M and E only.
    const r2 = await roster(2, r1, H, [H, M, E], [{ id: X.id, at: 1_750_000_002_000, revoked: true }]);
    const rot2 = await rotateIfDue(h, r2);
    await keys(m, rot2!.packets, r2);
    // X listed again, E removed: epoch 3 is wrapped for X.
    const r3 = await roster(3, r2, H, [H, M, X], [{ id: E.id, at: 1_750_000_003_000, revoked: true }]);
    const rot3 = await rotateIfDue(h, r3);
    await keys(m, rot3!.packets, r3); await keys(x, rot3!.packets, r3);
    expect(x.vfs.keyring.listEpochs()).toEqual([1, 3]);
    const have = await x.vfs.buildHave();
    expect(have.missingEpochs).toEqual([2]);
    for (const from of [h, m]) {
      const served = await from.vfs.handleHave(have);
      expect(served.keyPackets.filter(pk => epochOf(pk) === 2)).toEqual([]);
    }
    void all;
  }, 120_000);

  test('each peer gets a second page when the newest missing epochs have no wrap for a readmitted device', async () => {
    const [H, M, D] = await four();
    const host = await holder(H, true), member = await holder(M, false, H.id), keeper = await holder(D, false, H.id);
    const original = await roster(1, undefined, H, [H, M, D]);
    const boot = await host.vfs.bootstrapEpoch1(original);
    await keys(member, boot.packets, original);
    await keys(keeper, boot.packets, original);
    const missed = await host.vfs.rotateEpoch(original);
    await keys(keeper, missed.packets, original);
    const removed = await roster(2, original, H, [H, D], [{ id: M.id, at: 1_750_000_002_000, revoked: true }]);
    await rotateIfDue(host, removed);
    for (let i = 1; i < VFS_HAVE_MAX_MISSING_EPOCHS; i++) await host.vfs.rotateEpoch(removed);

    const readmitted = await roster(3, removed, H, [H, M, D]);
    const current = await host.vfs.rotateEpoch(readmitted);
    await keys(member, current.packets, readmitted);
    for (const peer of [H, D]) {
      const first = await member.vfs.buildHave({ peerId: peer.id });
      expect(first.missingEpochs).toHaveLength(VFS_HAVE_MAX_MISSING_EPOCHS);
      expect(first.missingEpochs).not.toContain(missed.epoch);
    }
    const second = await member.vfs.buildHave({ peerId: D.id });
    expect(second.missingEpochs).toEqual([missed.epoch]);
    const answer = await keeper.vfs.handleHave(second);
    await keys(member, answer.keyPackets, readmitted);
    expect(member.vfs.keyring.listEpochs()).toEqual([1, missed.epoch, current.epoch]);
  }, 120_000);

  test('the missing list is bounded: at most VFS_HAVE_MAX_MISSING_EPOCHS, those below a held cutoff first; the rest are asked in later rounds; a longer list is not a have', async () => {
    const [H, M, D] = await four();
    const all = [H, M, D];
    const h = await holder(H, true), m = await holder(M, false, H.id);
    const r1 = await roster(1, undefined, H, [H, M, D]);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1);
    // Twenty turns M misses (epochs 2..21), then one that removes D (epoch 22, a cutoff), which M gets.
    for (let i = 0; i < 20; i++) await h.vfs.rotateEpoch(r1);
    const r2 = await roster(2, r1, H, [H, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot = await rotateIfDue(h, r2);
    expect(rot!.epoch).toBe(22);
    await keys(m, rot!.packets, r2);
    const first = await m.vfs.buildHave();
    expect(first.missingEpochs!.length).toBe(VFS_HAVE_MAX_MISSING_EPOCHS);
    expect(first.missingEpochs).toEqual(Array.from({ length: 16 }, (_, i) => 6 + i));
    expect(isVfsHavePacket({ ...first, missingEpochs: Array.from({ length: VFS_HAVE_MAX_MISSING_EPOCHS + 1 }, (_, i) => 2 + i) }, ROOM)).toBe(false);
    expect(isVfsHavePacket({ ...first, missingEpochs: [first.latestEpoch] }, ROOM)).toBe(false);
    expect(isVfsHavePacket({ ...first, missingEpochs: [3, 2] }, ROOM)).toBe(false);
    // The answer carries at most the listed epochs; M takes them, and its next have lists the rest.
    const served = await h.vfs.handleHave(first);
    expect(new Set(served.keyPackets.map(epochOf))).toEqual(new Set(first.missingEpochs));
    await keys(m, served.keyPackets, r2);
    expect((await m.vfs.buildHave()).missingEpochs).toEqual([2, 3, 4, 5]);
    await pull(m, h, r2, lookup(r2, all));
    expect((await m.vfs.buildHave()).missingEpochs).toBeUndefined();
    expect(m.vfs.keyring.listEpochs().length).toBe(22);
  }, 240_000);

  test('canvas: records waiting for a cutoff and lamport-gap records have budgets of their own; the cutoff kind is capped per member and in all', async () => {
    const [H, M, P] = await four();
    const removed = await extraPeers(9, 0x200);
    const all = [H, M, P, ...removed];
    const r1 = await roster(1, undefined, H, [H, M, P, ...removed]);
    const h = await holder(H, true), m = await holder(M, false, H.id), pp = await holder(P, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(m, boot.packets, r1); await keys(pp, boot.packets, r1);
    const l1 = lookup(r1, all);
    const writers = await Promise.all(removed.map(async x => { const w = await holder(x, false, H.id); await keys(w, boot.packets, r1); return w; }));
    // A listed member's record waits for a lamport gap at M.
    const pCanvas = (await pp.cv.createCanvas({ title: 'P board', requestId: rid() })).canvasId;
    const pPage = (await pp.cv.handleHave(await m.cv.buildHave({ canvasId: pCanvas }), l1))!;
    const pending = m.cv as unknown as {
      pendingRecords: Map<string, { reason: string; memberId: string }>;
      holdPendingRecord(params: { packet: CanvasRecordPacket; signerLookup: VfsSignerLookup; memberId: string; reason: 'lamport-gap' | 'cutoff'; requiredLamport?: number }): void;
    };
    pending.holdPendingRecord({ packet: pPage.records[0]!, signerLookup: l1, memberId: P.memberId, reason: 'lamport-gap', requiredLamport: 1 });
    // Nine devices of nine members are removed (cut, header withheld at M); each offers 60 notes, 540 in all.
    const boards: string[] = [];
    for (const w of writers) {
      const id = (await w.cv.createCanvas({ title: 'board', requestId: rid() })).canvasId;
      for (let i = 0; i < 59; i++) await w.cv.addObject({ canvasId: id, kind: 'note', text: `n${i}`, requestId: rid() });
      boards.push(id);
    }
    const r2 = await roster(2, r1, H, [H, M, P], removed.map((x, i) => ({ id: x.id, at: 1_750_000_002_000 + i, revoked: true })));
    const l2 = lookup(r2, all);
    for (let i = 0; i < writers.length; i++) {
      const got = await canvasPull(m, writers[i]!, boards[i]!, l2, l1);
      expect(got.rejected).toEqual([]);
    }
    const waiting = [...pending.pendingRecords.values()];
    const cut = waiting.filter(w => w.reason === 'cutoff');
    expect(cut.length).toBe(CANVAS_CUTOFF_PENDING_MAX_GLOBAL);
    const perMember = new Map<string, number>();
    for (const w of cut) perMember.set(w.memberId, (perMember.get(w.memberId) ?? 0) + 1);
    expect(Math.max(...perMember.values())).toBeLessThanOrEqual(CANVAS_CUTOFF_PENDING_MAX_PER_MEMBER);
    // The listed member's lamport-gap record was not evicted by them.
    expect(waiting.filter(w => w.reason === 'lamport-gap').map(w => w.memberId)).toEqual([P.memberId]);
  }, 240_000);

  test('E5 in two orders: two holders that load more than 128 records past a seq gap, one oldest first and one newest first, keep and refuse the same', async () => {
    const [H, D, A, B] = await four();
    const all = [H, D, A, B];
    const r1 = await roster(1, undefined, H, [H, D]);
    const h = await holder(H, true), d = await holder(D, false, H.id);
    const boot = await h.vfs.bootstrapEpoch1(r1);
    await keys(d, boot.packets, r1);
    const l1 = lookup(r1, all);
    const recs: VfsRecordPacket[] = [];
    const a0 = await d.vfs.createDoc({ path: 'a.md', content: 'x', requestId: rid() });
    const gap = await d.vfs.createDoc({ path: 'gap.md', content: 'H never gets this', requestId: rid() });
    recs.push(...a0.outbound, ...gap.outbound);
    await deliver(h, a0.outbound, l1);
    for (let i = 0; i < 140; i++) {
      const w = await d.vfs.writeDoc({ nodeIdOrPath: 'a.md', content: `x${i}`, requestId: rid() });
      recs.push(...w.outbound);
      await deliver(h, w.outbound, l1);
    }
    const board = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    const hidden = (await d.cv.createCanvas({ title: 'hidden', requestId: rid() })).canvasId;
    for (let i = 0; i < 140; i++) await d.cv.addObject({ canvasId: board, kind: 'note', text: `n${i}`, requestId: rid() });
    await canvasPull(h, d, board, l1, l1, r => r.canvasId === hidden);
    type CanvasPage = NonNullable<Awaited<ReturnType<CanvasRoomEngine['handleHave']>>>;
    const cvRecs: Array<{ page: CanvasPage; rec: CanvasRecordPacket }> = [];
    const probe = await holder(B, false, H.id);
    for (const id of [board, hidden]) {
      let cursor: string | undefined;
      for (let i = 0; i < 64; i++) {
        const page = await d.cv.handleHave(await probe.cv.buildHave({ canvasId: id, ...(cursor ? { cursor } : {}) }), l1);
        if (!page) break;
        for (const rec of page.records) cvRecs.push({ page, rec });
        if (!page.more || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
    }
    const r2 = await roster(2, r1, H, [H, A, B], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    await rotateIfDue(h, r2);
    const a = await holder(A, false, H.id), b = await holder(B, false, H.id);
    await grant(h, a, r2); await grant(h, b, r2);
    const l2 = lookup(r2, all);
    // A takes D's records oldest first, B newest first; each pass again until nothing more is taken.
    const feed = async (x: Holder, order: VfsRecordPacket[], cv: typeof cvRecs) => {
      for (let pass = 0; pass < 4; pass++) {
        await deliver(x, order, l2);
        for (const { page, rec } of cv) { try { await x.cv.acceptOps({ ...page, records: [rec], more: false }, l2); } catch { /* refused */ } }
      }
    };
    await feed(a, recs, cvRecs);
    await feed(b, [...recs].reverse(), [...cvRecs].reverse());
    const kept = heldOf(h, D.id);
    expect(heldOf(a, D.id)).toEqual(kept);
    expect(heldOf(b, D.id)).toEqual(kept);
    expect(docs(a)).toEqual(docs(b));
    expect(a.vfs.readDoc('a.md').text).toBe(h.vfs.readDoc('a.md').text);
    expect(b.vfs.readDoc('a.md').text).toBe(h.vfs.readDoc('a.md').text);
    const count = await objects(h, board, l2);
    expect(await objects(a, board, l2)).toBe(count);
    expect(await objects(b, board, l2)).toBe(count);
  }, 240_000);

  test('missed consecutive pre-handoff epochs heal newest-first after transfer-host (from new host or peer) and unblock pending VFS and canvas records', async () => {
    const [A, B, M1, D] = await four();
    const [M2, P, E] = await extraPeers(3, 0x310);
    const all = [A, B, M1, M2!, P!, D, E!];
    const ha = await holder(A, true), hb = await holder(B, false, A.id);
    const m1 = await holder(M1, false, A.id), m2 = await holder(M2!, false, A.id);
    const p = await holder(P!, false, A.id), d = await holder(D, false, A.id);

    const r1 = await roster(1, undefined, A, all);
    const boot = await ha.vfs.bootstrapEpoch1(r1);
    for (const x of [hb, m1, m2, p, d]) await keys(x, boot.packets, r1);

    const l1 = lookup(r1, all);
    const allowedDoc = await d.vfs.createDoc({ path: 'pre-handoff.md', content: 'written by D before removal', requestId: rid() });
    await deliver(ha, allowedDoc.outbound, l1);
    await deliver(hb, allowedDoc.outbound, l1);
    await deliver(p, allowedDoc.outbound, l1);

    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await d.cv.addObject({ canvasId, kind: 'note', text: 'D pre-handoff note', requestId: rid() });
    await canvasPull(ha, d, canvasId, l1);
    await canvasPull(hb, d, canvasId, l1);
    await canvasPull(p, d, canvasId, l1);

    // D also signs a post-cutoff doc and note under Epoch 1 that Host A never held.
    const unheldDoc = await d.vfs.createDoc({ path: 'unheld.md', content: 'never reached host', requestId: rid() });

    // Host A removes D at r2 -> Epoch 2 (with D's cutoffs), then rotates again to Epoch 3 before handoff.
    // Host B and Peer P receive Epochs 2 and 3; M1 and M2 miss BOTH consecutive pre-handoff epochs!
    const r2 = await roster(2, r1, A, [A, B, M1, M2!, P!, E!], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot2 = await rotateIfDue(ha, r2);
    expect(rot2!.epoch).toBe(2);
    const rot3 = await ha.vfs.rotateEpoch(r2);
    expect(rot3.epoch).toBe(3);
    for (const x of [hb, p]) {
      await keys(x, rot2!.packets, r2);
      await keys(x, rot3.packets, r2);
    }

    // Host A transfers host to Host B (r3 signed by A naming B); Host B removes E at r4 and rotates to Epoch 4.
    const r3 = await roster(3, r2, B, [A, B, M1, M2!, P!, E!], r2.body.removed.map(r => ({ ...r })), A);
    const r4 = await roster(4, r3, B, [A, B, M1, M2!, P!], [...r2.body.removed.map(r => ({ ...r })), { id: E!.id, at: 1_750_000_004_000, revoked: true }], B);
    const chainCtx: VfsKeyAcceptContext = { roster: r4, ...verifiedPriorHosts({ roster: r4, history: [r1, r2, r3] }) };

    const rot4 = await rotateIfDue(hb, r4);
    expect(rot4!.epoch).toBe(4);
    for (const pkt of rot4!.packets) {
      for (const x of [m1, m2, p]) {
        if (pkt.kind === 'vfs-key-epoch') await x.vfs.acceptKeyEpoch(pkt, chainCtx);
        else await x.vfs.acceptKeyWrap(pkt, chainCtx);
      }
    }

    const l4 = lookup(r4, all);
    for (const x of [m1, m2]) {
      expect(x.vfs.keyring.listEpochs()).toEqual([1, 4]);
      expect(x.vfs.keyring.activeEpoch).toBe(4);
      expect((await x.vfs.buildHave()).missingEpochs).toEqual([2, 3]);
      // D's VFS records wait (VFS_CUTOFF_PENDING) and D's canvas records wait in the pending cutoff buffer!
      expect(await deliver(x, allowedDoc.outbound, l4)).toEqual(allowedDoc.outbound.map(() => 'VFS_CUTOFF_PENDING'));
      const cvRes = await canvasPull(x, hb, canvasId, l4);
      expect(cvRes.applied).toBe(0);
      expect(cvRes.pending).toBeGreaterThan(0);
    }

    // M1 heals from new Host B, M2 heals from Member P: handleHave serves [3, 2] newest-first!
    for (const [x, from] of [[m1, hb], [m2, p]] as const) {
      const have = await x.vfs.buildHave();
      const served = await from.vfs.handleHave(have);
      const servedEpochOrder = served.keyPackets.filter(pk => pk.kind === 'vfs-key-epoch').map(epochOf);
      expect(servedEpochOrder).toEqual([3, 2]);
      for (const pkt of served.keyPackets) {
        if (pkt.kind === 'vfs-key-epoch') await x.vfs.acceptKeyEpoch(pkt, chainCtx);
        else await x.vfs.acceptKeyWrap(pkt, chainCtx);
      }
      expect(x.vfs.keyring.listEpochs()).toEqual([1, 2, 3, 4]);
      expect(x.vfs.keyring.activeEpoch).toBe(4);
      expect(x.vfs.keyring.hostPin).toBe(B.id);
      expect((await x.vfs.buildHave()).missingEpochs).toBeUndefined();

      // Waiting canvas records drained automatically as soon as Epoch 2 arrived (without another canvas exchange!).
      expect(await objects(x, canvasId, l4)).toBe(1);

      // Now pull VFS records: allowed pre-handoff doc applies; unheld post-removal doc is refused!
      for (const page of served.opsPages) {
        const res = await x.vfs.acceptOps(page, l4, { catchUpMode: true });
        expect(res.rejected).toEqual([]);
      }
      expect(docs(x)).toEqual(['pre-handoff.md']);
      expect(await deliver(x, unheldDoc.outbound, l4)).toEqual(unheldDoc.outbound.map(() => 'VFS_EPOCH_UNAUTHORIZED'));

      const reopened = await reopen(x);
      expect(reopened.vfs.keyring.listEpochs()).toEqual([1, 2, 3, 4]);
      expect(docs(reopened)).toEqual(['pre-handoff.md']);
      expect(await objects(reopened, canvasId, l4)).toBe(1);
    }
  }, 120_000);

  test('backfilling a pre-handoff epoch without cutoffs of its own unblocks and purges records governed by a post-handoff cutoff', async () => {
    const [A, B, M, D] = await four();
    const [E] = await extraPeers(1, 0x340);
    const all = [A, B, M, D, E!];
    const ha = await holder(A, true), hb = await holder(B, false, A.id);
    const m = await holder(M, false, A.id), d = await holder(D, false, A.id);

    const r1 = await roster(1, undefined, A, all);
    const boot = await ha.vfs.bootstrapEpoch1(r1);
    for (const x of [hb, m, d]) await keys(x, boot.packets, r1);
    const l1 = lookup(r1, all);

    // D writes an allowed doc + canvas note synced to Host B, plus an extra doc delivered only to M under r1.
    const good = await d.vfs.createDoc({ path: 'good.md', content: 'held by host B', requestId: rid() });
    await deliver(hb, good.outbound, l1);
    const extra = await d.vfs.createDoc({ path: 'extra.md', content: 'only M saw this before removal', requestId: rid() });
    await deliver(m, extra.outbound, l1);
    expect(docs(m)).toEqual(['extra.md']);

    const canvasId = (await d.cv.createCanvas({ title: 'D board', requestId: rid() })).canvasId;
    await d.cv.addObject({ canvasId, kind: 'note', text: 'held by host B', requestId: rid() });
    await canvasPull(hb, d, canvasId, l1);

    // Host A removes E at r2 -> rotates Epoch 2 (carries E's cutoff ONLY, nothing for D!). M misses Epoch 2.
    const r2 = await roster(2, r1, A, [A, B, M, D], [{ id: E!.id, at: 1_750_000_002_000, revoked: true }]);
    const rot2 = await rotateIfDue(ha, r2);
    expect(rot2!.record.header.body.revocationCutoffs?.[D.id]).toBeUndefined();
    await keys(hb, rot2!.packets, r2);

    // Host A removes D at r3 and hands off to Host B at r4 BEFORE rotating; Host B rotates Epoch 3 (signing D's cutoff!).
    const r3 = await roster(3, r2, A, [A, B, M], [...r2.body.removed.map(r => ({ ...r })), { id: D.id, at: 1_750_000_003_000, revoked: true }]);
    const r4 = await roster(4, r3, B, [A, B, M], r3.body.removed.map(r => ({ ...r })), A);
    const r5 = await roster(5, r4, B, [A, B, M], r3.body.removed.map(r => ({ ...r })), B);
    const chainCtx: VfsKeyAcceptContext = { roster: r5, ...verifiedPriorHosts({ roster: r5, history: [r1, r2, r3, r4] }) };

    const rot3 = await rotateIfDue(hb, r5);
    expect(rot3!.epoch).toBe(3);
    expect(rot3!.record.header.body.revocationCutoffs?.[D.id]).toBeDefined();
    for (const pkt of rot3!.packets) {
      if (pkt.kind === 'vfs-key-epoch') await m.vfs.acceptKeyEpoch(pkt, chainCtx);
      else await m.vfs.acceptKeyWrap(pkt, chainCtx);
    }

    const l5 = lookup(r5, all);
    // Because Epoch 2 is still unheld below Epoch 3's cutoff for D, extra.md stayed provisionally and canvas waits!
    expect(m.vfs.getRevocationCutoffs(D.id).map(c => [c.epoch, !!c.unheld])).toEqual([[2, true], [3, false]]);
    expect(docs(m)).toEqual(['extra.md']);
    expect((await canvasPull(m, hb, canvasId, l5)).pending).toBeGreaterThan(0);

    // M backfills Epoch 2 (signed by Host A, with NO cutoff of its own for D):
    // `{ epoch: 2, unheld: true }` disappears, Epoch 3's cutoff now governs Epoch 1 -> extra.md is purged AND canvas note drains!
    const served = await hb.vfs.handleHave(await m.vfs.buildHave());
    for (const pkt of served.keyPackets) {
      if (pkt.kind === 'vfs-key-epoch') await m.vfs.acceptKeyEpoch(pkt, chainCtx);
      else await m.vfs.acceptKeyWrap(pkt, chainCtx);
    }
    expect(m.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
    expect(docs(m)).toEqual([]);
    expect(await objects(m, canvasId, l5)).toBe(1);
    expect(await deliver(m, good.outbound, l5)).toEqual(good.outbound.map(() => 'ok'));
    expect(docs(m)).toEqual(['good.md']);
  }, 120_000);

  test('engine rejects post-handoff key packets and hash-mismatched pre-handoff packets from former host without cache pollution', async () => {
    const [A, B, M, D] = await four();
    const all = [A, B, M, D];
    const ha = await holder(A, true), hb = await holder(B, false, A.id), m = await holder(M, false, A.id);
    const r1 = await roster(1, undefined, A, all);
    const boot = await ha.vfs.bootstrapEpoch1(r1);
    await keys(hb, boot.packets, r1);
    await keys(m, boot.packets, r1);

    // Host A rotates Epoch 2 (M misses it), then hands off to Host B; Host B rotates Epoch 3.
    const r2 = await roster(2, r1, A, [A, B, M], [{ id: D.id, at: 1_750_000_002_000, revoked: true }]);
    const rot2 = await rotateIfDue(ha, r2);
    await keys(hb, rot2!.packets, r2);

    const r3 = await roster(3, r2, B, [A, B, M], r2.body.removed.map(r => ({ ...r })), A);
    const r4 = await roster(4, r3, B, [A, B, M], r2.body.removed.map(r => ({ ...r })), B);
    const chainCtx: VfsKeyAcceptContext = { roster: r4, ...verifiedPriorHosts({ roster: r4, history: [r1, r2, r3] }) };

    const rot3 = await rotateIfDue(hb, r4);
    for (const pkt of rot3!.packets) {
      if (pkt.kind === 'vfs-key-epoch') await m.vfs.acceptKeyEpoch(pkt, chainCtx);
      else await m.vfs.acceptKeyWrap(pkt, chainCtx);
    }
    expect(m.vfs.keyring.listEpochs()).toEqual([1, 3]);

    // 1. Former Host A mints a post-handoff Epoch 3 -> Epoch 4 locally on stale r2 and tries to feed Epoch 4 to M!
    await ha.vfs.rotateEpoch(r2); // local epoch 3 on stale ha
    const forgedPostHandoff = await ha.vfs.rotateEpoch(r2); // local epoch 4 on stale ha
    for (const pkt of forgedPostHandoff.packets) {
      if (pkt.kind === 'vfs-key-epoch') {
        await expect(m.vfs.acceptKeyEpoch(pkt, chainCtx)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNAUTHORIZED' });
      } else {
        await expect(m.vfs.acceptKeyWrap(pkt, chainCtx)).rejects.toMatchObject({ code: 'VFS_EPOCH_UNAUTHORIZED' });
      }
    }
    expect(m.vfs.keyring.activeEpoch).toBe(3);

    // 2. Former Host A builds an equivocated Epoch 2 (whose hash != Epoch 3.prevEpochHash) and sends header & wrap to M.
    const haFork = await holder(A, true);
    await haFork.vfs.keyring.hydrate([ha.vfs.keyring.getRecord(1)!]);
    const forgedEp2 = await haFork.vfs.rotateEpoch(r2);
    for (const pkt of forgedEp2.packets) {
      if (pkt.kind === 'vfs-key-epoch') {
        await expect(m.vfs.acceptKeyEpoch(pkt, chainCtx)).rejects.toMatchObject({ code: 'VFS_EPOCH_ROLLBACK' });
      } else {
        await expect(m.vfs.acceptKeyWrap(pkt, chainCtx)).rejects.toMatchObject({ code: 'VFS_EPOCH_ROLLBACK' });
      }
    }
    expect(m.vfs.keyring.listEpochs()).toEqual([1, 3]);

    // 3. Authentic Epoch 2 from Host B still installs cleanly!
    for (const pkt of rot2!.packets) {
      if (pkt.kind === 'vfs-key-epoch') await m.vfs.acceptKeyEpoch(pkt, chainCtx);
      else await m.vfs.acceptKeyWrap(pkt, chainCtx);
    }
    expect(m.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
  }, 120_000);
});
