// Round 10: a device a host bridge removed and admitted again (a new join request, under the same member id or a new one)
// writes a document and a canvas note; the host bridge, a continuing member and the writer hold them live, after the host
// restarts, and after the member reopens. Drives runBridge (the room's roster, trust, local removals and admissions, the
// VFS runtime the bridge opens and its relay intake); the member and the writer are product VfsRoomEngine / canvas engines.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RTCPeerConnection } from 'werift';
import { base64, deviceId, encode, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient } from '../../src/browser/relay-client';
import {
  encryptRelayEnvelope, exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster,
  type RelayEnvelope, type RosterEntry, type SignFn, type SignedRoster,
} from '../../src/browser/relay-crypto';
import { createCanvasEngineFromVfs, type CanvasRoomEngine } from '../../src/browser/canvas/engine';
import { signDeviceCapability } from '../../src/browser/roster-crypto';
import { VfsRoomEngine, type VfsSignerLookup } from '../../src/browser/vfs/engine';
import { MemoryVfsStore } from '../../src/browser/vfs/store';
import { BrowserAgent, readLocalAdmissions, readLocalRemovals, recordLocalAdmission, recordLocalRemoval, runBridge } from '../browser-agent';
import { openBridgeVfsRuntime, type BridgeVfsRuntime } from '../vfs-runtime';

const origin = 'http://127.0.0.1:1';
const dirs: string[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const until = async (done: () => boolean | Promise<boolean>, what: string) => {
  for (const by = Date.now() + 30_000; !(await done());) { if (Date.now() > by) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20); }
};
const sealKey = (seed: number) => { const k = new Uint8Array(new ArrayBuffer(32)); for (let i = 0; i < 32; i++) k[i] = (seed * 37 + i * 11 + 3) & 0xff; return k; };
const rid = () => crypto.randomUUID();

type Dev = { id: string; signPub: string; sign: SignFn; enc: CryptoKeyPair; encPub: string; seed: number };
async function device(seed: number): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async v => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(v)));
  return { id: await deviceId(signPub), signPub, sign, enc, encPub: await exportRawPublicKey(enc.publicKey), seed };
}
const entryOf = async (roomId: string, d: Dev, memberId: string): Promise<RosterEntry> => ({
  id: d.id, sign: d.signPub, enc: d.encPub, encVersion: 1,
  encSig: await signEncBinding(d.sign, { room: roomId, deviceId: d.id, enc: d.encPub, encVersion: 1 }),
  cap: await signDeviceCapability(d.sign, { room: roomId, deviceId: d.id, enc: d.encPub, encVersion: 1, at: 1 }), memberId, role: 'human',
});
function stubPc(): RTCPeerConnection {
  const channel = () => ({ readyState: 'connecting', bufferedAmount: 0, bufferedAmountLowThreshold: 0, bufferedAmountLow: { subscribe() {} }, stateChanged: { subscribe() {} }, onMessage: { subscribe() {} }, send() {}, close() {} });
  return {
    connectionState: 'connecting', iceConnectionState: 'checking', signalingState: 'stable',
    onDataChannel: { subscribe() {} }, connectionStateChange: { subscribe() {} }, iceConnectionStateChange: { subscribe() {} },
    onIceCandidate: { subscribe() { return { unSubscribe() {} }; } }, createDataChannel: channel,
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }), createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\n' }),
    async setLocalDescription() {}, async setRemoteDescription() {}, setConfiguration: () => {}, close: async () => {},
  } as unknown as RTCPeerConnection;
}

/** An in-process holder (the continuing member, the writer): the product engines on a memory store it can reopen. */
type Holder = { dev: Dev; memberId: string; base: MemoryVfsStore; vfs: VfsRoomEngine; cv: CanvasRoomEngine };
async function openHolder(roomId: string, dev: Dev, memberId: string, hostId: string, base = new MemoryVfsStore()): Promise<Holder> {
  const store = await base.openRoom(roomId);
  const vfs = await VfsRoomEngine.open({ roomId, store, selfMemberId: memberId, selfDeviceId: dev.id, selfRole: 'human',
    selfEncPrivateKey: dev.enc.privateKey, selfEncVersion: 1, sign: dev.sign, deviceSealKey: sealKey(dev.seed), isHost: false, pinnedHost: hostId });
  const cv = await createCanvasEngineFromVfs({ vfsEngine: vfs, store, sign: dev.sign, deviceSealKey: sealKey(dev.seed) });
  return { dev, memberId, base, vfs, cv };
}

/** The product lookup's shape (peers.ts vfsSignerLookup) on a roster: listed -> listed; named removed -> revoked/cut. */
function lookupOn(r: SignedRoster, known: Array<{ dev: Dev; memberId: string }>): VfsSignerLookup {
  return (id: string) => {
    const e = r.body.devices.find(d => d.id === id);
    if (e) return { deviceId: id, memberId: e.memberId, signPublicKey: e.sign, role: e.role, revoked: false, listed: true };
    const removed = r.body.removed.find(x => x.id === id), k = known.find(x => x.dev.id === id);
    if (removed && k) return { deviceId: id, memberId: k.memberId, signPublicKey: k.dev.signPub, role: 'human', revoked: !!removed.revoked, listed: false, cut: removed.cut === true };
    return undefined;
  };
}

async function room(sameMember: boolean) {
  const roomId = crypto.randomUUID(), deskMember = crypto.randomUUID(), mateMember = crypto.randomUUID(), writerMember = crypto.randomUUID(), newMember = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), 'mr-readmit-vfs-')); dirs.push(home);
  const make = () => {
    const agent = new BrowserAgent(home, origin, roomId, { person: { identityFile: join(home, 'identity.json') } });
    mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin, roomId }));
    return agent;
  };
  const bridge = make();
  const self = await bridge.ensureIdentity();
  const deskEntry: RosterEntry = { id: self.id, sign: self.publicKey, ...await bridge.encBinding(), memberId: deskMember, role: 'human' };
  const mate = await device(2), writer = await device(3);
  const mateEntry = await entryOf(roomId, mate, mateMember);
  const v1 = await signRoster({ v: 1, room: roomId, version: 1, prev: '', at: Date.now(), host: self.id,
    devices: [deskEntry, mateEntry, await entryOf(roomId, writer, writerMember)].sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, v => bridge.sign(v));
  bridge.recordVerifiedRoster(v1, self.id);
  const svc = { served: v1, writerListed: true, writerMember };
  const rec = (d: { id: string; signPub: string }, memberId: string, e: RosterEntry, session: string) =>
    ({ id: d.id, memberId, publicKey: d.signPub, label: 'd', admittedAt: 1, session, enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, cap: e.cap });
  const status = async (): Promise<RoomStatus> => ({
    roomId, epoch: 'e1', hostOnline: true, deviceId: self.id, memberId: deskMember, ownerId: deskMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: [{ id: deskMember, name: 'Desk', role: 'human' }, { id: mateMember, name: 'Mate', role: 'human' }, { id: svc.writerMember, name: 'Writer', role: 'human' }],
    devices: [
      rec({ id: self.id, signPub: self.publicKey }, deskMember, deskEntry, 's-desk'),
      rec(mate, mateMember, mateEntry, 's-mate'),
      ...(svc.writerListed ? [rec(writer, svc.writerMember, await entryOf(roomId, writer, svc.writerMember), 's-writer')] : []),
    ],
    roster: svc.served,
    settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
  } as RoomStatus);
  let current: RoomStatus = await status();
  const refresh = async () => { current = await status(); };

  let onEnvelope: ((e: RelayEnvelope, m: { cursor?: number }) => unknown) | undefined;
  let rt: BridgeVfsRuntime | undefined;
  let polls = 0;
  const start = (agent: BrowserAgent) => {
    rt = undefined;
    onEnvelope = undefined;
    const relay = {
      isConnected: () => true, statusLive: false, currentFileInFlightBytes: 0, pendingPrimaryCount: 0, abandonedCursors: 0, lastHeardAt: 0,
      queueStats: () => ({}), start() {}, stop() {}, reconnect() {}, watchStatus() {}, ackStatus() {}, ackCursor() {},
      getSealedState: async () => ({}), putSealedState: async () => ({}), drainOnce: async () => ({ frames: [] }), ackCursors: async () => {},
      enqueuePacket: () => crypto.randomUUID(),
    } as unknown as RelayClient;
    (agent as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
    (agent as unknown as { command: (a: string, p?: any) => Promise<unknown> }).command = async (action, payload) => {
      if (action === 'status') { polls++; void refresh(); return current; }
      if (action === 'roster-publish') { svc.served = payload.roster; void refresh(); return { roster: payload.roster }; }
      return {};
    };
    const abort = new AbortController();
    const loop = runBridge(agent, () => {}, {
      signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 50,
      createPeerConnection: () => stubPc(), hostPin: self.id.slice(0, 32), vfsEnabled: true, canvasEnabled: true,
      openVfsRuntime: async (opts: Parameters<typeof openBridgeVfsRuntime>[0]) => { const r = await openBridgeVfsRuntime(opts); rt = r; return r; },
    } as never).catch(e => e);
    const stop = async () => { abort.abort(); await loop; };
    stops.push(stop);
    return stop;
  };
  let seq = 0;
  /** What the writer sends the host bridge over the relay, as its own signed envelope. */
  const send = async (packets: readonly unknown[]) => {
    for (const p of packets) {
      await onEnvelope!(await encryptRelayEnvelope(p, { room: roomId, from: writer.id, id: rid(), seq: ++seq, rosterVersion: svc.served.body.version,
        lane: 'primary', recipients: [deskEntry], sign: writer.sign }), { cursor: seq });
    }
  };
  /** The host's engine grants `to` every epoch it holds, under the roster it serves (as its grant pass delivers). */
  const grant = async (to: Holder) => {
    const e = svc.served.body.devices.find(d => d.id === to.dev.id)!;
    for (const pkt of await rt!.engine.createKeyGrantPackets(e, svc.served)) await to.vfs.acceptKeyGrant(pkt, { roster: svc.served });
  };
  const admit = () => {
    if (!sameMember) svc.writerMember = newMember;
    svc.writerListed = true;
    recordLocalAdmission(bridge.dir, { id: writer.id, publicKey: writer.signPub }, { bound: true, decided: true }, sameMember ? { memberId: writerMember, role: 'human' } : { role: 'human' }, Date.now(), svc.served, { workspace: true });
    void refresh();
  };
  return {
    roomId, bridge, make, self, mate, mateMember, writer, writerMember, newMember, svc, start, send, grant, admit, refresh,
    rt: () => rt, polls: () => polls, envelope: () => onEnvelope,
    lists: () => svc.served.body.devices.some(d => d.id === writer.id),
    removes: () => svc.served.body.removed.some(r => r.id === writer.id),
  };
}

const docs = (vfs: VfsRoomEngine) => vfs.listDocs().map(d => d.path).sort();
/** Notes on the board as a holder folds it, judging each record with `l` (as the product's canvas views pass one). */
const notes = async (cv: CanvasRoomEngine, canvasId: string, l?: VfsSignerLookup) => { try { return (await cv.getCanvasState(canvasId, l)).liveCount; } catch { return -1; } };

for (const sameMember of [true, false]) {
  test(`round 10 (bridge host): a device removed and admitted again${sameMember ? '' : ' as a new member'} writes a document and a note; host, member and writer hold them live, after the host restarts and after the member reopens`, async () => {
    const r = await room(sameMember);
    const stop1 = r.start(r.bridge);
    await until(() => r.rt()?.engine.keyring.activeEpoch === 1 && !!r.envelope(), 'epoch 1 and the relay');
    let mate = await openHolder(r.roomId, r.mate, r.mateMember, r.self.id);
    let writer = await openHolder(r.roomId, r.writer, r.writerMember, r.self.id);
    await r.grant(mate); await r.grant(writer);
    const known = () => [{ dev: r.mate, memberId: r.mateMember }, { dev: r.writer, memberId: r.svc.writerMember }];
    const L = () => lookupOn(r.svc.served, known());

    // First membership: a document and a board with one note, to the host over the relay and to the member.
    const first = await writer.vfs.createDoc({ path: 'first.md', content: 'first membership', requestId: rid() });
    const board = await writer.cv.createCanvas({ title: 'board', requestId: rid() });
    const note1 = await writer.cv.addObject({ canvasId: board.canvasId, kind: 'note', text: 'one', requestId: rid() });
    const firstOut = [...first.outbound, ...board.outbound, ...note1.outbound];
    await r.send(firstOut);
    for (const p of first.outbound) await mate.vfs.acceptRecord(p, lookupOn(r.svc.served, known()));
    for (const p of [...board.outbound, ...note1.outbound]) await mate.cv.acceptRecord(p, lookupOn(r.svc.served, known()));
    await until(async () => docs(r.rt()!.engine).includes('first.md') && await notes(r.rt()!.canvasEngine!, board.canvasId, L()) === 1, 'the host holding the first document and note');

    // The host removes the writer; its next roster names the removal and the key turns.
    recordLocalRemoval(r.bridge.dir, r.self.id, { deviceId: r.writer.id }, r.svc.served);
    r.svc.writerListed = false; await r.refresh();
    await until(() => r.removes() && !r.lists() && r.rt()!.engine.keyring.activeEpoch === 2, 'the removal signed and the key turned');
    expect(r.rt()!.engine.getRevocationCutoffs(r.writer.id).filter(c => !c.unheld).map(c => c.epoch)).toEqual([2]);
    await r.grant(mate);

    // Admitted again on a new join request: listed, the admission taken up and the earlier removal ended.
    await Bun.sleep(5);
    r.admit();
    await until(() => r.lists() && readLocalAdmissions(r.bridge.dir).length === 0 && !readLocalRemovals(r.bridge.dir).some(x => x.id === r.writer.id), 'listed again, the removal ended');
    if (!sameMember) {
      // The writer's device under its new member, on the same store; it opens the board, as a canvas view does.
      await writer.vfs.close();
      writer = await openHolder(r.roomId, r.writer, r.newMember, r.self.id, writer.base);
      expect(await notes(writer.cv, board.canvasId, L())).toBe(1);
    }
    await r.grant(writer);

    // Second membership: a document and a note at the new epoch.
    const second = await writer.vfs.createDoc({ path: 'second.md', content: 'second membership', requestId: rid() });
    const note2 = await writer.cv.addObject({ canvasId: board.canvasId, kind: 'note', text: 'two', requestId: rid() });
    await r.send([...second.outbound, ...note2.outbound]);
    const l = lookupOn(r.svc.served, known());
    for (const p of second.outbound) await mate.vfs.acceptRecord(p, l);
    for (const p of note2.outbound) await mate.cv.acceptRecord(p, l);
    const host = () => r.rt()!;
    await until(async () => docs(host().engine).includes('second.md') && await notes(host().canvasEngine!, board.canvasId, L()) === 2, 'the host holding the second document and note');
    for (const vfs of [host().engine, mate.vfs, writer.vfs]) expect(docs(vfs)).toEqual(['first.md', 'second.md']);
    for (const cv of [host().canvasEngine!, mate.cv, writer.cv]) expect(await notes(cv, board.canvasId, L())).toBe(2);

    // More passes, then the host restarts on the same folder: it still lists the writer and holds both.
    const at = r.polls();
    await until(() => r.polls() >= at + 10, 'more passes');
    await stop1();
    const listedVersion = r.svc.served.body.version;
    r.start(r.make());
    await until(() => !!r.rt() && r.rt()!.engine.keyring.activeEpoch >= 2 && !!r.envelope(), 'the host back with its documents');
    const after = r.polls();
    await until(() => r.polls() >= after + 20, 'passes after the restart');
    expect(r.lists()).toBe(true);
    expect(r.svc.served.body.version).toBe(listedVersion);
    expect(docs(host().engine)).toEqual(['first.md', 'second.md']);
    expect(await notes(host().canvasEngine!, board.canvasId, L())).toBe(2);
    // Live after the restart: the writer's next document and note are taken.
    const third = await writer.vfs.createDoc({ path: 'third.md', content: 'after the restart', requestId: rid() });
    const note3 = await writer.cv.addObject({ canvasId: board.canvasId, kind: 'note', text: 'three', requestId: rid() });
    await r.send([...third.outbound, ...note3.outbound]);
    await until(async () => docs(host().engine).includes('third.md') && await notes(host().canvasEngine!, board.canvasId, L()) === 3, 'the host taking what the writer sends after the restart');

    // The member reopens: it keeps both memberships.
    await mate.vfs.close();
    mate = await openHolder(r.roomId, r.mate, r.mateMember, r.self.id, mate.base);
    expect(docs(mate.vfs)).toEqual(['first.md', 'second.md']);
    expect(await notes(mate.cv, board.canvasId, L())).toBe(2);
    // And the writer reopens.
    await writer.vfs.close();
    writer = await openHolder(r.roomId, r.writer, sameMember ? r.writerMember : r.newMember, r.self.id, writer.base);
    expect(docs(writer.vfs)).toEqual(['first.md', 'second.md', 'third.md']);
    expect(await notes(writer.cv, board.canvasId, L())).toBe(3);
  }, 120_000);
}
