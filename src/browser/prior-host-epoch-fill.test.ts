import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createCanvasEngineFromVfs, type CanvasRoomEngine } from './canvas/engine';
import { BrowserPeers } from './peers';
import { keyRotationDue, type RoomStatus } from './protocol';
import {
  canonicalJson,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RemovedRosterEntry,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';
import { MAX_LOCAL_ROSTER_HISTORY } from './roster-trust';
import { claimFence, write } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { VfsRoomEngine, type VfsSignerLookup } from './vfs/engine';
import { MemoryVfsStore } from './vfs/store';
import { buildKeyGrantPackets, type VfsPacket } from './vfs/wire';

installFakeIndexedDB();

type Dev = {
  id: string;
  memberId: string;
  publicKey: string;
  signFn: (value: unknown) => Promise<string>;
  encKeys: CryptoKeyPair;
  encPublicKey: string;
  encVersion: number;
  encSig: string;
  cap: Awaited<ReturnType<typeof signDeviceCapability>>;
};

async function makeDev(roomId: string, memberId: string): Promise<Dev> {
  const signKeys = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', signKeys.publicKey)).toString('base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(publicKey, 'base64'))).toString('hex');
  const signFn = async (value: unknown) =>
    Buffer.from(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        signKeys.privateKey,
        new TextEncoder().encode(JSON.stringify(value)),
      ),
    ).toString('base64');
  const encKeys = await generateEncKeyPair(false);
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const encVersion = 1;
  const encSig = await signEncBinding(signFn, { room: roomId, deviceId: id, enc: encPublicKey, encVersion });
  const cap = await signDeviceCapability(signFn, { room: roomId, deviceId: id, enc: encPublicKey, encVersion, at: 1 });
  return { id, memberId, publicKey, signFn, encKeys, encPublicKey, encVersion, encSig, cap };
}

function toEntry(d: Dev, admittedAt?: number): RosterEntry {
  return {
    id: d.id,
    memberId: d.memberId,
    sign: d.publicKey,
    enc: d.encPublicKey,
    encVersion: d.encVersion,
    encSig: d.encSig,
    cap: d.cap,
    role: 'human',
    ...(admittedAt !== undefined ? { admittedAt } : {}),
  };
}

async function rotateDevEncKey(roomId: string, dev: Dev): Promise<Dev> {
  const encKeys = await generateEncKeyPair(false);
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const encVersion = dev.encVersion + 1;
  const encSig = await signEncBinding(dev.signFn, { room: roomId, deviceId: dev.id, enc: encPublicKey, encVersion });
  const cap = await signDeviceCapability(dev.signFn, { room: roomId, deviceId: dev.id, enc: encPublicKey, encVersion, at: encVersion });
  return { ...dev, encKeys, encPublicKey, encVersion, encSig, cap };
}

async function buildRoster(opts: {
  roomId: string;
  version: number;
  prev?: SignedRoster;
  host: Dev;
  signer?: Dev;
  devices: Dev[];
  removed?: RemovedRosterEntry[];
  memberJoins?: RosterBody['memberJoins'];
  historyForNewcomers?: true;
  at?: number;
}): Promise<SignedRoster> {
  const signer = opts.signer ?? opts.host;
  const joinAtByMember = new Map((opts.memberJoins ?? []).map(j => [j.id, j.at]));
  const body: RosterBody = {
    v: 1,
    hv: 1,
    room: opts.roomId,
    version: opts.version,
    prev: opts.prev ? await hashRosterBody(opts.prev.body) : '',
    at: opts.at ?? (Date.now() + opts.version * 10),
    host: opts.host.id,
    devices: opts.devices
      .map(d => toEntry(d, joinAtByMember.get(d.memberId)))
      .sort((a, b) => a.id.localeCompare(b.id)),
    removed: opts.removed ?? [],
    ...(opts.memberJoins ? { memberJoins: [...opts.memberJoins].sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    ...(opts.historyForNewcomers ? { historyForNewcomers: true as const } : {}),
  };
  return signRoster(body, signer.signFn);
}

function makeStatus(roomId: string, self: Dev, roster: SignedRoster, activeDevs: Dev[], formerDevs: Dev[] = []): RoomStatus {
  const ownerMember = activeDevs.find(d => d.id === roster.body.host)?.memberId ?? self.memberId;
  return {
    roomId,
    title: 'Prior Host Fill Room',
    epoch: 'e1',
    hostOnline: true,
    deviceId: self.id,
    memberId: self.memberId,
    ownerId: ownerMember,
    roster,
    members: activeDevs.map((d, idx) => ({ id: d.memberId, name: `M${idx}`, role: 'human' as const })),
    devices: activeDevs.map(d => ({
      id: d.id,
      publicKey: d.publicKey,
      label: 'Browser',
      memberId: d.memberId,
      admittedAt: 1,
      session: `s-${d.id.slice(0, 8)}`,
      enc: d.encPublicKey,
      encVersion: d.encVersion,
      encSig: d.encSig,
      cap: d.cap,
    })),
    ...(formerDevs.length
      ? {
          formerDevices: formerDevs.map(d => ({
            id: d.id,
            publicKey: d.publicKey,
            memberId: d.memberId,
            retiredAt: 1,
            revoked: true,
          })),
        }
      : {}),
  };
}

function lookupFor(roster: SignedRoster, allDevs: Dev[]): VfsSignerLookup {
  return (id: string) => {
    const listed = roster.body.devices.find(d => d.id === id);
    if (listed) {
      return {
        deviceId: id,
        memberId: listed.memberId,
        signPublicKey: listed.sign,
        role: listed.role,
        revoked: false,
        listed: true,
      };
    }
    const removed = roster.body.removed.find(r => r.id === id);
    const known = allDevs.find(d => d.id === id);
    if (removed && known) {
      return {
        deviceId: id,
        memberId: known.memberId,
        signPublicKey: known.publicKey,
        role: 'human',
        revoked: removed.revoked,
        listed: false,
        cut: removed.cut === true,
      };
    }
    return undefined;
  };
}

type NodePeer = {
  dev: Dev;
  peers: any;
  vfs: VfsRoomEngine;
  cv: CanvasRoomEngine;
  sentToPeer: Array<{ to: string; packets: VfsPacket[] }>;
};

const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  fakeStorage.records.clear();
  fakeStorage.writes = 0;
  fakeStorage.failWith = undefined;
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function openNode(
  roomId: string,
  dev: Dev,
  chainLog: SignedRoster[],
  opts: {
    isHost: boolean;
    hostPin?: string;
    pageSize?: number;
    maxBytes?: number;
    compactRefreshes?: boolean;
    onChainFetch?: (since: number) => void;
    onChainPayload?: (payload: { since: number; include?: boolean }) => void;
  },
): Promise<NodePeer> {
  const isRefreshOf = async (prev: SignedRoster, curr: SignedRoster): Promise<boolean> => {
    const rebuilt = {
      ...prev.body,
      version: curr.body.version,
      at: curr.body.at,
      prev: await hashRosterBody(prev.body),
    };
    return canonicalJson(rebuilt) === canonicalJson(curr.body);
  };
  const api = {
    command: async (action: string, _room: string, payload: Record<string, unknown>) => {
      if (action === 'roster-chain') {
        const since = Number(payload.since ?? 0);
        const include = payload.include === true;
        opts.onChainFetch?.(since);
        opts.onChainPayload?.(include ? { since, include: true } : { since });
        const steps: Array<{ roster: SignedRoster } | { refresh: { version: number; at: number; signature: string; head?: string } }> = [];
        let bytes = 0;
        if (include) {
          const anchor = chainLog.find(r => r.body.version === since);
          if (anchor) {
            steps.push({ roster: anchor });
            bytes += JSON.stringify(anchor).length;
          }
        }
        const allAfter = chainLog.filter(r => r.body.version > since);
        const maxSteps = opts.pageSize ?? allAfter.length;
        let complete = true;
        for (let i = 0; i < allAfter.length; i++) {
          const r = allAfter[i]!;
          const idxInChain = chainLog.indexOf(r);
          const prevInChain = idxInChain > 0 ? chainLog[idxInChain - 1] : undefined;
          const asRefresh =
            !!opts.compactRefreshes
            && !!prevInChain
            && prevInChain.body.version + 1 === r.body.version
            && await isRefreshOf(prevInChain, r);
          const stepObj = asRefresh
            ? {
                refresh: {
                  version: r.body.version,
                  at: r.body.at,
                  signature: r.signature,
                  ...(r.head === undefined ? {} : { head: r.head }),
                },
              }
            : { roster: r };
          const stepLen = JSON.stringify(stepObj).length;
          if (i >= maxSteps || (opts.maxBytes !== undefined && steps.length > 0 && bytes + stepLen > opts.maxBytes)) {
            complete = false;
            break;
          }
          steps.push(stepObj);
          bytes += stepLen;
        }
        return {
          roomId,
          since,
          current: chainLog.at(-1)?.body.version ?? 0,
          steps,
          complete,
        };
      }
      return {};
    },
  };
  const peers: any = new BrowserPeers(
    api as never,
    roomId,
    dev.id,
    `s-${dev.id.slice(0, 8)}`,
    () => {},
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.hostPin ? { hostPin: opts.hostPin } : undefined,
  );
  peers.fenced(await claimFence(`owner:${dev.id}:${roomId}`));
  await peers.load();

  const mem = new MemoryVfsStore();
  const roomStore = await mem.openRoom(roomId);
  const sealKey = new Uint8Array(32).fill(dev.id.charCodeAt(0) & 0xff);
  const vfs = await VfsRoomEngine.open({
    roomId,
    store: roomStore,
    selfMemberId: dev.memberId,
    selfDeviceId: dev.id,
    selfSignPublicKey: dev.publicKey,
    selfRole: 'human',
    selfEncPrivateKey: dev.encKeys.privateKey,
    selfEncVersion: dev.encVersion,
    sign: dev.signFn,
    deviceSealKey: sealKey,
    isHost: opts.isHost,
    ...(opts.hostPin ? { pinnedHost: opts.hostPin } : {}),
  });
  const cv = await createCanvasEngineFromVfs({
    vfsEngine: vfs,
    store: roomStore,
    sign: dev.signFn,
    deviceSealKey: sealKey,
  });

  const sentToPeer: Array<{ to: string; packets: VfsPacket[] }> = [];
  peers.sendVfsPacketsToPeer = (peerId: string, pkts: readonly VfsPacket[]) => {
    sentToPeer.push({ to: peerId, packets: [...pkts] });
    return true;
  };
  peers.setVfsEngine(vfs, { manageEpochs: false });
  cleanups.push(async () => {
    await vfs.close();
    await peers.close();
  });
  return { dev, peers, vfs, cv, sentToPeer };
}

describe('BrowserPeers prior-host epoch fill-in across transfer-host (#431)', () => {
  test('heals a missed pre-handoff epoch across >64 roster refreshes, reconciles pending VFS & canvas records, and rejects post-handoff or forged headers from former host', async () => {
    const roomId = crypto.randomUUID();
    const hostA = await makeDev(roomId, crypto.randomUUID());
    const hostB = await makeDev(roomId, crypto.randomUUID());
    const memberM = await makeDev(roomId, crypto.randomUUID());
    const writerD = await makeDev(roomId, crypto.randomUUID());
    const allDevs = [hostA, hostB, memberM, writerD];

    const chainLog: SignedRoster[] = [];
    const r1 = await buildRoster({ roomId, version: 1, host: hostA, devices: allDevs });
    chainLog.push(r1);

    const nodeA = await openNode(roomId, hostA, chainLog, { isHost: true });
    const nodeB = await openNode(roomId, hostB, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    const nodeM = await openNode(roomId, memberM, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    const nodeD = await openNode(roomId, writerD, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });

    for (const n of [nodeA, nodeB, nodeM, nodeD]) {
      await n.peers.update(makeStatus(roomId, n.dev, r1, allDevs));
    }

    // Host A bootstraps Epoch 1; B, M, and D accept it through BrowserPeers.acceptVfsPacket.
    const boot1 = await nodeA.vfs.bootstrapEpoch1(r1);
    for (const target of [nodeB, nodeM, nodeD]) {
      for (const pkt of boot1.packets) {
        await target.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
      }
      expect(target.vfs.keyring.activeEpoch).toBe(1);
    }

    // Writer D creates a VFS document and a Canvas note, synced to Host A and Host B (missed by M).
    const docCreated = await nodeD.vfs.createDoc({
      path: 'handoff-doc.md',
      content: 'authored before removal and handoff',
      requestId: crypto.randomUUID(),
    });
    const l1 = lookupFor(r1, allDevs);
    for (const rec of docCreated.outbound) {
      await nodeA.vfs.acceptRecord(rec, l1);
      await nodeB.vfs.acceptRecord(rec, l1);
    }
    const { canvasId } = await nodeD.cv.createCanvas({ title: 'D Canvas', requestId: crypto.randomUUID() });
    await nodeD.cv.addObject({ canvasId, kind: 'note', text: 'D pre-handoff note', requestId: crypto.randomUUID() });
    const cvPage1 = await nodeD.cv.handleHave(await nodeB.cv.buildHave({ canvasId }), l1);
    expect(cvPage1).not.toBeNull();
    await nodeA.cv.acceptOps(cvPage1!, l1);
    await nodeB.cv.acceptOps(cvPage1!, l1);

    // Host A removes Writer D at r2 (cut: true) and rotates to Epoch 2 (carrying D's VFS & canvas cutoffs).
    // Host B receives Epoch 2; Member M misses Epoch 2 and goes offline across the handoff!
    const activeAfterRemoval = [hostA, hostB, memberM];
    const removedList: RemovedRosterEntry[] = [{ id: writerD.id, at: Date.now() + 20, revoked: true, cut: true }];
    const r2 = await buildRoster({ roomId, version: 2, prev: r1, host: hostA, devices: activeAfterRemoval, removed: removedList });
    chainLog.push(r2);
    await nodeA.peers.update(makeStatus(roomId, hostA, r2, activeAfterRemoval, [writerD]));
    await nodeB.peers.update(makeStatus(roomId, hostB, r2, activeAfterRemoval, [writerD]));

    const dueA = keyRotationDue(r2.body.removed, undefined, nodeA.vfs.keyring);
    expect(dueA.revoked).toEqual([writerD.id]);
    const rot2 = await nodeA.vfs.rotateEpoch(r2);
    expect(rot2.epoch).toBe(2);
    for (const pkt of rot2.packets) {
      await nodeB.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    expect(nodeB.vfs.keyring.activeEpoch).toBe(2);

    // Host A transfers host to Host B at r3 (signed by Host A, host = Host B), followed by 66 periodic refreshes
    // by Host B (r4..r69, exceeding the 64-entry history window) and Host B's post-handoff Epoch 3 rotation!
    const r3 = await buildRoster({
      roomId,
      version: 3,
      prev: r2,
      host: hostB,
      signer: hostA,
      devices: activeAfterRemoval,
      removed: removedList,
    });
    chainLog.push(r3);
    let latestRoster = r3;
    for (let v = 4; v <= 69; v++) {
      latestRoster = await buildRoster({
        roomId,
        version: v,
        prev: latestRoster,
        host: hostB,
        devices: activeAfterRemoval,
        removed: removedList,
      });
      chainLog.push(latestRoster);
    }

    await nodeB.peers.update(makeStatus(roomId, hostB, latestRoster, activeAfterRemoval, [writerD]));
    const dueB = keyRotationDue(latestRoster.body.removed, undefined, nodeB.vfs.keyring);
    expect(dueB.revoked).toEqual([writerD.id]);
    const rot3 = await nodeB.vfs.rotateEpoch(latestRoster);
    expect(rot3.epoch).toBe(3);

    // Member M wakes up at v69: catches up across v1 -> v2 -> v3 (handoff!) -> ... -> v69, preserving (v2, v3) in history!
    await nodeM.peers.update(makeStatus(roomId, memberM, latestRoster, activeAfterRemoval, [writerD]));
    expect(nodeM.peers.roster()?.body.version).toBe(69);
    const mHistoryVersions = nodeM.peers.rosterHistory().map((r: SignedRoster) => r.body.version);
    expect(mHistoryVersions).toContain(2);
    expect(mHistoryVersions).toContain(3);

    // Member M receives Host B's Epoch 3 via BrowserPeers (holds [1, 3], missing Epoch 2!).
    for (const pkt of rot3.packets) {
      await nodeM.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 3]);
    expect(nodeM.vfs.keyring.activeEpoch).toBe(3);
    expect(nodeM.vfs.keyring.hostPin).toBe(hostB.id);

    // Before Epoch 2 fills in: D's records wait on M (VFS_CUTOFF_PENDING and canvas pending cutoff buffer)!
    const lLatest = lookupFor(latestRoster, allDevs);
    for (const rec of docCreated.outbound) {
      await expect(nodeM.vfs.acceptRecord(rec, lLatest)).rejects.toMatchObject({ code: 'VFS_CUTOFF_PENDING' });
    }
    const cvOfferFromB = await nodeB.cv.handleHave(await nodeM.cv.buildHave({ canvasId }), lLatest);
    expect(cvOfferFromB).not.toBeNull();
    const cvBeforeFill = await nodeM.cv.acceptOps(cvOfferFromB!, lLatest);
    expect(cvBeforeFill.applied).toBe(0);
    expect(cvBeforeFill.pending).toBeGreaterThan(0);

    // NEGATIVE SECURITY CHECKS on BrowserPeers:
    // 1) Former Host A mints post-handoff Epoch 3 -> Epoch 4 on stale r2 and sends broadcast + signed key grant to M!
    await nodeA.vfs.rotateEpoch(r2);
    const forgedPostHandoff4 = await nodeA.vfs.rotateEpoch(r2);
    for (const pkt of forgedPostHandoff4.packets) {
      await nodeM.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    const forgedGrants = await buildKeyGrantPackets(nodeA.vfs.keyring, {
      recipient: toEntry(memberM),
      roster: r2,
      epochs: [4],
    });
    for (const pkt of forgedGrants) {
      await nodeM.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 3]);
    expect(nodeM.vfs.keyring.activeEpoch).toBe(3);

    // 2) Former Host A sends an equivocated Epoch 2 whose hash does not match Epoch 3.prevEpochHash!
    const forkNodeA = await openNode(roomId, hostA, chainLog, { isHost: true });
    await forkNodeA.vfs.keyring.hydrate([nodeA.vfs.keyring.getRecord(1)!]);
    const forgedEp2 = await forkNodeA.vfs.rotateEpoch(r2);
    for (const pkt of forgedEp2.packets) {
      await nodeM.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 3]);

    // POSITIVE HEALING PATH on BrowserPeers:
    // Member M sends `vfs-have` (missingEpochs: [2]) to Host B; Host B answers with Host A's original Epoch 2 + ops!
    nodeB.sentToPeer.length = 0;
    const mHave = await nodeM.vfs.buildHave({ peerId: hostB.id });
    expect(mHave.missingEpochs).toEqual([2]);
    await nodeB.peers.acceptVfsPacket(memberM.id, memberM.memberId, mHave, true);

    const repliesToM = nodeB.sentToPeer.filter(x => x.to === memberM.id).flatMap(x => x.packets);
    expect(repliesToM.length).toBeGreaterThan(0);
    // Prime M's pending have marker so solicited `vfs-ops` applies in catch-up mode.
    nodeM.peers.vfsPendingHavePeers.set(hostB.id, Date.now());
    for (const pkt of repliesToM) {
      await nodeM.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }

    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
    expect(nodeM.vfs.keyring.activeEpoch).toBe(3);
    expect(nodeM.vfs.listDocs().map(d => d.path)).toEqual(['handoff-doc.md']);
    expect(nodeM.vfs.readDoc('handoff-doc.md').text).toBe('authored before removal and handoff');
    // Waiting canvas note unblocked and applied automatically when Epoch 2 installed!
    expect((await nodeM.cv.getCanvasState(canvasId, lLatest)).liveCount).toBe(1);
  });

  test('newcomer joining after transfer-host backfills roster-chain on demand to verify pre-handoff epochs in a key grant', async () => {
    const roomId = crypto.randomUUID();
    const hostA = await makeDev(roomId, crypto.randomUUID());
    const hostB = await makeDev(roomId, crypto.randomUUID());
    const newcomer = await makeDev(roomId, crypto.randomUUID());

    const chainLog: SignedRoster[] = [];
    const r1 = await buildRoster({ roomId, version: 1, host: hostA, devices: [hostA, hostB] });
    chainLog.push(r1);

    const nodeA = await openNode(roomId, hostA, chainLog, { isHost: true });
    const nodeB = await openNode(roomId, hostB, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    await nodeA.peers.update(makeStatus(roomId, hostA, r1, [hostA, hostB]));
    await nodeB.peers.update(makeStatus(roomId, hostB, r1, [hostA, hostB]));

    const boot1 = await nodeA.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) {
      await nodeB.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    await nodeA.vfs.createDoc({ path: 'early.md', content: 'under host A', requestId: crypto.randomUUID() });

    // Host A hands off to Host B at r2; Host B admits newcomer at r3 and rotates Epoch 2.
    const r2 = await buildRoster({ roomId, version: 2, prev: r1, host: hostB, signer: hostA, devices: [hostA, hostB] });
    const r3 = await buildRoster({ roomId, version: 3, prev: r2, host: hostB, devices: [hostA, hostB, newcomer] });
    chainLog.push(r2, r3);

    await nodeB.peers.update(makeStatus(roomId, hostB, r3, [hostA, hostB, newcomer]));
    const rot2 = await nodeB.vfs.rotateEpoch(r3);
    expect(rot2.epoch).toBe(2);

    // Newcomer joins fresh at r3 (pinned to Host B; local rosterHistory only starts at v3!).
    const nodeNew = await openNode(roomId, newcomer, chainLog, { isHost: false, hostPin: hostB.id.slice(0, 32) });
    await nodeNew.peers.update(makeStatus(roomId, newcomer, r3, [hostA, hostB, newcomer]));
    expect(nodeNew.peers.rosterHistory().map((r: SignedRoster) => r.body.version)).toEqual([3]);

    // Host B grants [Epoch 1 (by Host A), Epoch 2 (by Host B)] to newcomer; newcomer backfills roster-chain once and installs both!
    const grants = await buildKeyGrantPackets(nodeB.vfs.keyring, { recipient: toEntry(newcomer), roster: r3 });
    for (const pkt of grants) {
      await nodeNew.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeNew.vfs.keyring.listEpochs()).toEqual([1, 2]);
    expect(nodeNew.vfs.keyring.activeEpoch).toBe(2);
    expect(nodeNew.vfs.keyring.hostPin).toBe(hostB.id);
  });

  test('serveVfsHave recovers explicit historical missingEpochs via delegated vfs-key-grant (encVersion > 1 & grant-only responders) while enforcing workspace authorization', async () => {
    const roomId = crypto.randomUUID();
    const hostA = await makeDev(roomId, crypto.randomUUID());
    const hostB = await makeDev(roomId, crypto.randomUUID());
    let rotatedMember = await makeDev(roomId, crypto.randomUUID());
    const grantOnlyPeer = await makeDev(roomId, crypto.randomUUID());
    const seeker = await makeDev(roomId, crypto.randomUUID());
    const unshared = await makeDev(roomId, crypto.randomUUID());

    const chainLog: SignedRoster[] = [];
    const joinsWithWorkspace = [hostA, hostB, rotatedMember, grantOnlyPeer, seeker].map((d, idx) => ({
      id: d.memberId,
      at: idx + 1,
      workspace: true as const,
    }));
    const allJoins = [...joinsWithWorkspace, { id: unshared.memberId, at: 99 }];

    const r1 = await buildRoster({
      roomId,
      version: 1,
      host: hostA,
      devices: [hostA, hostB, rotatedMember, grantOnlyPeer, seeker, unshared],
      memberJoins: allJoins,
    });
    chainLog.push(r1);

    const nodeA = await openNode(roomId, hostA, chainLog, { isHost: true });
    const nodeB = await openNode(roomId, hostB, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    const nodeSeeker = await openNode(roomId, seeker, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    const nodeGrantOnly = await openNode(roomId, grantOnlyPeer, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    const nodeUnshared = await openNode(roomId, unshared, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });

    const initialDevs = [hostA, hostB, rotatedMember, grantOnlyPeer, seeker, unshared];
    for (const n of [nodeA, nodeB, nodeSeeker, nodeGrantOnly, nodeUnshared]) {
      await n.peers.update(makeStatus(roomId, n.dev, r1, initialDevs));
    }

    const boot1 = await nodeA.vfs.bootstrapEpoch1(r1);
    const rot2 = await nodeA.vfs.rotateEpoch(r1);
    for (const pkt of [...boot1.packets, ...rot2.packets]) {
      await nodeB.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    for (const pkt of boot1.packets) {
      await nodeSeeker.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }

    // `rotatedMember` upgrades its encryption key to `encVersion: 2` before Host A hands off to Host B!
    const ep1Rec = nodeA.vfs.keyring.getRecord(1)!;
    rotatedMember = await rotateDevEncKey(roomId, rotatedMember);

    const r2 = await buildRoster({
      roomId,
      version: 2,
      prev: r1,
      host: hostB,
      signer: hostA,
      devices: [hostA, hostB, rotatedMember, grantOnlyPeer, seeker, unshared],
      memberJoins: allJoins,
    });
    const r3 = await buildRoster({
      roomId,
      version: 3,
      prev: r2,
      host: hostB,
      devices: [hostA, hostB, rotatedMember, grantOnlyPeer, seeker, unshared],
      memberJoins: allJoins,
    });
    chainLog.push(r2, r3);

    const nodeRotated = await openNode(roomId, rotatedMember, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    await nodeRotated.peers.update(makeStatus(roomId, rotatedMember, r1, initialDevs));
    await nodeRotated.vfs.keyring.hydrate([ep1Rec]);

    const activeDevs = [hostA, hostB, rotatedMember, grantOnlyPeer, seeker, unshared];
    for (const n of [nodeB, nodeRotated, nodeSeeker, nodeGrantOnly, nodeUnshared]) {
      await n.peers.update(makeStatus(roomId, n.dev, r3, activeDevs));
    }

    // Host B rotates Epoch 3 (wrapping `rotatedMember` at `encVersion: 2`, and `seeker` at `encVersion: 1`).
    const rot3 = await nodeB.vfs.rotateEpoch(r3);
    for (const pkt of rot3.packets) {
      await nodeRotated.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
      await nodeSeeker.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeRotated.vfs.keyring.listEpochs()).toEqual([1, 3]);
    expect(nodeSeeker.vfs.keyring.listEpochs()).toEqual([1, 3]);

    // `nodeGrantOnly` receives [1, 2, 3] ONLY via delegated `acceptKeyGrant` (zero `epochBundles` broadcast wraps!).
    const fullGrants = await buildKeyGrantPackets(nodeB.vfs.keyring, { recipient: toEntry(grantOnlyPeer), roster: r3 });
    for (const pkt of fullGrants) {
      await nodeGrantOnly.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeGrantOnly.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
    expect((await nodeGrantOnly.vfs.handleHave(await nodeSeeker.vfs.buildHave())).keyPackets).toEqual([]);

    // Subcase A: `nodeRotated` (`encVersion: 2`, holding [1, 3]) sends `vfs-have` (`latestEpoch: 3, missingEpochs: [2]`)
    // to Host B -> Host B mints a delegated `vfs-key-grant` for `[2]`, and `nodeRotated` installs Epoch 2!
    nodeB.sentToPeer.length = 0;
    const rotatedHave = await nodeRotated.vfs.buildHave({ peerId: hostB.id });
    expect(rotatedHave.latestEpoch).toBe(3);
    expect(rotatedHave.missingEpochs).toEqual([2]);
    await nodeB.peers.acceptVfsPacket(rotatedMember.id, rotatedMember.memberId, rotatedHave, true);
    const toRotated = nodeB.sentToPeer.filter(x => x.to === rotatedMember.id).flatMap(x => x.packets);
    expect(toRotated.some(p => p.kind === 'vfs-key-grant')).toBe(true);
    for (const pkt of toRotated) {
      await nodeRotated.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeRotated.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);

    // Subcase B: `nodeSeeker` (`encVersion: 1`, holding [1, 3]) queries `nodeGrantOnly` (which holds zero `epochBundles`)
    // -> `nodeGrantOnly` mints a delegated `vfs-key-grant` for `[2]`, and `nodeSeeker` installs Epoch 2!
    nodeGrantOnly.sentToPeer.length = 0;
    const seekerHave = await nodeSeeker.vfs.buildHave({ peerId: grantOnlyPeer.id });
    expect(seekerHave.latestEpoch).toBe(3);
    expect(seekerHave.missingEpochs).toEqual([2]);
    await nodeGrantOnly.peers.acceptVfsPacket(seeker.id, seeker.memberId, seekerHave, true);
    const toSeeker = nodeGrantOnly.sentToPeer.filter(x => x.to === seeker.id).flatMap(x => x.packets);
    expect(toSeeker.some(p => p.kind === 'vfs-key-grant')).toBe(true);
    for (const pkt of toSeeker) {
      await nodeSeeker.peers.acceptVfsPacket(grantOnlyPeer.id, grantOnlyPeer.memberId, pkt, true);
    }
    expect(nodeSeeker.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);

    // Subcase C (Authorization gate): `unshared` (member without workspace flag while historyForNewcomers is off)
    // sends a crafted `vfs-have` asking for `missingEpochs: [2]` -> receives NO key packets or grants!
    nodeB.sentToPeer.length = 0;
    const unsharedHave = {
      ...(await nodeUnshared.vfs.buildHave({ peerId: hostB.id })),
      latestEpoch: 3,
      missingEpochs: [2],
    };
    await nodeB.peers.acceptVfsPacket(unshared.id, unshared.memberId, unsharedHave, true);
    const toUnshared = nodeB.sentToPeer
      .filter(x => x.to === unshared.id)
      .flatMap(x => x.packets)
      .filter(p => p.kind === 'vfs-key-grant' || p.kind === 'vfs-key-epoch' || p.kind === 'vfs-key-wrap');
    expect(toUnshared).toEqual([]);
  });

  test('resolves returning-host (Host A -> Host B -> Host A) same-host compacted interval across >16 byte-limited pages only on eligible headers, and preserves handoffs across browser restart with unpublished rosters', async () => {
    const roomId = crypto.randomUUID();
    const hostA = await makeDev(roomId, crypto.randomUUID());
    const hostB = await makeDev(roomId, crypto.randomUUID());
    const memberM = await makeDev(roomId, crypto.randomUUID());
    const activeDevs = [hostA, hostB, memberM];

    // Build a 45-version chain:
    // v1 (Host A, Ep 1) -> v2 (Host B, signed by A) -> v3 (Host B, Ep 2) -> v4 (Host A, signed by B) -> v5..v45 (Host A, Ep 3 @ v45).
    const chainLog: SignedRoster[] = [];
    const r1 = await buildRoster({ roomId, version: 1, host: hostA, devices: activeDevs });
    const r2 = await buildRoster({ roomId, version: 2, prev: r1, host: hostB, signer: hostA, devices: activeDevs });
    const r3 = await buildRoster({ roomId, version: 3, prev: r2, host: hostB, devices: activeDevs });
    const r4 = await buildRoster({ roomId, version: 4, prev: r3, host: hostA, signer: hostB, devices: activeDevs });
    chainLog.push(r1, r2, r3, r4);
    let rLatest = r4;
    for (let v = 5; v <= 45; v++) {
      rLatest = await buildRoster({ roomId, version: v, prev: rLatest, host: hostA, devices: activeDevs });
      chainLog.push(rLatest);
    }

    const nodeA = await openNode(roomId, hostA, chainLog, { isHost: true });
    const nodeB = await openNode(roomId, hostB, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    await nodeA.peers.update(makeStatus(roomId, hostA, r1, activeDevs));
    await nodeB.peers.update(makeStatus(roomId, hostB, r1, activeDevs));

    const boot1 = await nodeA.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) await nodeB.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);

    await nodeB.peers.update(makeStatus(roomId, hostB, r3, activeDevs));
    await nodeA.peers.update(makeStatus(roomId, hostA, r3, activeDevs));
    const rot2ByB = await nodeB.vfs.rotateEpoch(r3);
    expect(rot2ByB.epoch).toBe(2);
    for (const pkt of rot2ByB.packets) await nodeA.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);

    await nodeA.peers.update(makeStatus(roomId, hostA, rLatest, activeDevs));
    const rot3ByA = await nodeA.vfs.rotateEpoch(rLatest);
    expect(rot3ByA.epoch).toBe(3);

    // Pre-seed Member M's IndexedDB with compacted same-host history `[v1 (Host A), v45 (Host A)]` (both ends Host A!)
    // and configure a byte-limited `roster-chain` returning 2 steps per page (`22` pages > `16`!).
    await write(`roster-history:${memberM.id}:${roomId}`, [r1, rLatest]);
    await write(`roster-anchor-host:${memberM.id}:${roomId}`, hostA.id);
    await write(`roster-high:${memberM.id}:${roomId}`, 45);
    await write(`roster-marked:${memberM.id}:${roomId}`, true);

    const fetchedSince: number[] = [];
    const nodeM = await openNode(roomId, memberM, chainLog, {
      isHost: false,
      hostPin: hostA.id.slice(0, 32),
      pageSize: 2,
      onChainFetch: since => fetchedSince.push(since),
    });
    await nodeM.peers.update(makeStatus(roomId, memberM, rLatest, activeDevs));
    expect(nodeM.peers.rosterHistory().map((r: SignedRoster) => r.body.version)).toEqual([1, 45]);

    for (const pkt of [...boot1.packets, ...rot3ByA.packets]) {
      await nodeM.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    }
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 3]);
    expect(fetchedSince).toEqual([]);

    // 1) Ineligible/forged historical header signed by Host B (wrong hash != Epoch 3.prevEpochHash) MUST NOT trigger `roster-chain`!
    const nodeBFork = await openNode(roomId, hostB, chainLog, { isHost: true });
    await nodeBFork.vfs.keyring.hydrate([nodeA.vfs.keyring.getRecord(1)!]);
    const forgedEp2ByB = await nodeBFork.vfs.rotateEpoch(r3);
    for (const pkt of forgedEp2ByB.packets) {
      await nodeM.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(fetchedSince).toEqual([]);
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 3]);

    // 2) Authentic Epoch 2 (signed by Host B @ v3, matching Epoch 3.prevEpochHash):
    //    Packet 1 (`vfs-key-epoch`) runs Pass 1 (16 pages: v1 -> v33), preserves verified progress without error backoff,
    //    and Packet 2 / follow-up runs Pass 2 (remaining 6 pages: v33 -> v45) with ZERO duplicate fetches of pages 1..16!
    const grantsForEp2 = await buildKeyGrantPackets(nodeA.vfs.keyring, {
      recipient: toEntry(memberM),
      roster: rLatest,
      epochs: [2],
    });
    // Pass 1 (16 pages, triggers follow-up `vfs-have`)
    nodeM.sentToPeer.length = 0;
    await nodeM.peers.acceptVfsPacket(hostA.id, hostA.memberId, grantsForEp2[0]!, true);
    expect(fetchedSince.length).toBe(16);
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 3]);
    // Follow-up `vfs-have` was emitted to drive Pass 2!
    expect(nodeM.sentToPeer.some(s => s.to === hostA.id && s.packets.some(p => p.kind === 'vfs-have'))).toBe(true);

    // Pass 2 resumes directly from v33 (6 remaining pages, no re-fetch of since < 33!) and installs Epoch 2!
    const pass1Count = fetchedSince.length;
    await nodeM.peers.acceptVfsPacket(hostA.id, hostA.memberId, grantsForEp2[0]!, true);
    expect(fetchedSince.slice(pass1Count)[0]).toBe(33);
    expect(fetchedSince.length).toBe(22);
    expect(nodeM.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
    const mRecoveredVersions = nodeM.peers.rosterHistory().map((r: SignedRoster) => r.body.version);
    expect(mRecoveredVersions).toContain(2);
    expect(mRecoveredVersions).toContain(3);
    expect(mRecoveredVersions).toContain(4);

    // 3) Browser restart retention with 64 stored rosters + unpublished host rosters pushing merged total > 64:
    let tail = rLatest;
    for (let v = 46; v <= 72; v++) {
      tail = await buildRoster({ roomId, version: v, prev: tail, host: hostA, devices: activeDevs });
      chainLog.push(tail);
    }
    const stored64 = chainLog.slice(0, 4).concat(chainLog.slice(12, 72)); // 64 stored entries including (v1, v2, v3, v4)
    expect(stored64.length).toBe(MAX_LOCAL_ROSTER_HISTORY);
    const unpub1 = await buildRoster({ roomId, version: 73, prev: tail, host: hostA, devices: activeDevs });
    const unpub2 = await buildRoster({ roomId, version: 74, prev: unpub1, host: hostA, devices: activeDevs });
    const unpub3 = await buildRoster({ roomId, version: 75, prev: unpub2, host: hostA, devices: activeDevs });

    await write(`roster-history:${hostA.id}:${roomId}`, stored64);
    await write(`roster-unpublished:${hostA.id}:${roomId}`, [unpub1, unpub2, unpub3]);
    await write(`roster-anchor-host:${hostA.id}:${roomId}`, hostA.id);
    await write(`roster-high:${hostA.id}:${roomId}`, 75);
    await write(`roster-marked:${hostA.id}:${roomId}`, true);

    const restartedHost = await openNode(roomId, hostA, chainLog, { isHost: true });
    const afterLoadVersions = restartedHost.peers.rosterHistory().map((r: SignedRoster) => r.body.version);
    expect(afterLoadVersions.length).toBe(MAX_LOCAL_ROSTER_HISTORY);
    expect(afterLoadVersions).toContain(1);
    expect(afterLoadVersions).toContain(2);
    expect(afterLoadVersions).toContain(3);
    expect(afterLoadVersions).toContain(4);
    expect(afterLoadVersions).toContain(75);
  }, 60_000);

  test('upgraded browser with persisted VFS hostPin for Host A and retained history containing only Host B backfills on forward epoch or current-host grant', async () => {
    const roomId = crypto.randomUUID();
    const hostA = await makeDev(roomId, crypto.randomUUID());
    const hostB = await makeDev(roomId, crypto.randomUUID());
    const upgradedBroadcastPeer = await makeDev(roomId, crypto.randomUUID());
    const upgradedGrantPeer = await makeDev(roomId, crypto.randomUUID());
    const allDevs = [hostA, hostB, upgradedBroadcastPeer, upgradedGrantPeer];

    // v1 (Host A) -> v2 (Host B, signed by A) -> v3..v68 (Host B: 66 versions of Host B so pre-upgrade slice(-64) kept only v5..v68!).
    const chainLog: SignedRoster[] = [];
    const r1 = await buildRoster({ roomId, version: 1, host: hostA, devices: allDevs });
    const r2 = await buildRoster({ roomId, version: 2, prev: r1, host: hostB, signer: hostA, devices: allDevs });
    chainLog.push(r1, r2);
    let rCur = r2;
    for (let v = 3; v <= 68; v++) {
      rCur = await buildRoster({ roomId, version: v, prev: rCur, host: hostB, devices: allDevs });
      chainLog.push(rCur);
    }

    const nodeA = await openNode(roomId, hostA, chainLog, { isHost: true });
    const nodeB = await openNode(roomId, hostB, chainLog, { isHost: false, hostPin: hostA.id.slice(0, 32) });
    await nodeA.peers.update(makeStatus(roomId, hostA, r1, allDevs));
    await nodeB.peers.update(makeStatus(roomId, hostB, r1, allDevs));
    const boot1 = await nodeA.vfs.bootstrapEpoch1(r1);
    for (const pkt of boot1.packets) await nodeB.peers.acceptVfsPacket(hostA.id, hostA.memberId, pkt, true);
    await nodeB.peers.update(makeStatus(roomId, hostB, rCur, allDevs));
    const rot2ByB = await nodeB.vfs.rotateEpoch(rCur);
    expect(rot2ByB.epoch).toBe(2);

    // Pre-upgrade state on both peers: local `roster-history` holds ONLY `[v5..v68]` (64 rosters, all Host B!),
    // while `VfsKeyring` restored `hostPin = hostA.id` from Epoch 1!
    const onlyHostB64 = chainLog.slice(4); // v5..v68 (64 entries, every entry has host === hostB.id)
    expect(onlyHostB64.length).toBe(MAX_LOCAL_ROSTER_HISTORY);
    expect(onlyHostB64.every(r => r.body.host === hostB.id)).toBe(true);

    for (const dev of [upgradedBroadcastPeer, upgradedGrantPeer]) {
      await write(`roster-history:${dev.id}:${roomId}`, onlyHostB64);
      await write(`roster-anchor-host:${dev.id}:${roomId}`, hostB.id);
      await write(`roster-high:${dev.id}:${roomId}`, 68);
      await write(`roster-marked:${dev.id}:${roomId}`, true);
    }

    const nodeUpBroadcast = await openNode(roomId, upgradedBroadcastPeer, chainLog, {
      isHost: false,
      hostPin: hostB.id.slice(0, 32),
    });
    const nodeUpGrant = await openNode(roomId, upgradedGrantPeer, chainLog, {
      isHost: false,
      hostPin: hostB.id.slice(0, 32),
    });
    await nodeUpBroadcast.peers.update(makeStatus(roomId, upgradedBroadcastPeer, rCur, allDevs));
    await nodeUpGrant.peers.update(makeStatus(roomId, upgradedGrantPeer, rCur, allDevs));

    // Hydrate Epoch 1 AND set VFS keyring's persisted `pinnedHost` to `hostA.id` (simulating pre-upgrade VFS meta).
    await nodeUpBroadcast.vfs.keyring.hydrate([nodeA.vfs.keyring.getRecord(1)!], { pinnedHost: hostA.id });
    await nodeUpGrant.vfs.keyring.hydrate([nodeA.vfs.keyring.getRecord(1)!], { pinnedHost: hostA.id });
    expect(nodeUpBroadcast.vfs.keyring.hostPin).toBe(hostA.id);
    expect(nodeUpGrant.vfs.keyring.hostPin).toBe(hostA.id);

    // 1) Forward Epoch 2 broadcast from Host B triggers `0:5` backfill via persisted VFS `hostPin` eligibility and installs!
    for (const pkt of rot2ByB.packets) {
      await nodeUpBroadcast.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeUpBroadcast.vfs.keyring.listEpochs()).toEqual([1, 2]);
    expect(nodeUpBroadcast.vfs.keyring.activeEpoch).toBe(2);
    expect(nodeUpBroadcast.vfs.keyring.hostPin).toBe(hostB.id);

    // 2) Current-host grant `[Epoch 2]` from Host B also triggers `0:5` backfill via persisted VFS `hostPin` and installs!
    const forwardGrant = await buildKeyGrantPackets(nodeB.vfs.keyring, {
      recipient: toEntry(upgradedGrantPeer),
      roster: rCur,
      epochs: [2],
    });
    for (const pkt of forwardGrant) {
      await nodeUpGrant.peers.acceptVfsPacket(hostB.id, hostB.memberId, pkt, true);
    }
    expect(nodeUpGrant.vfs.keyring.listEpochs()).toEqual([1, 2]);
    expect(nodeUpGrant.vfs.keyring.activeEpoch).toBe(2);
    expect(nodeUpGrant.vfs.keyring.hostPin).toBe(hostB.id);
  }, 60_000);

  test('verifies retained service suffix when local anchor predates retention floor, and preserves backfilled older tenure across 64-handoff compaction and reload for documents & canvas', async () => {
    // Part A: Local anchor `v1` predates service retention floor `v12..v30`, while `v12..v30` contains `(v15 -> v16)`
    // (`Host A -> Host B`, `Epoch 2 @ v18` by `Host B`) and `(v22 -> v23)` (`Host B -> Host C`, `Epoch 3 @ v30` by `Host C`).
    const roomA = crypto.randomUUID();
    const hA = await makeDev(roomA, crypto.randomUUID());
    const hB = await makeDev(roomA, crypto.randomUUID());
    const hC = await makeDev(roomA, crypto.randomUUID());
    const peerP = await makeDev(roomA, crypto.randomUUID());
    const devsA = [hA, hB, hC, peerP];

    const fullChainA: SignedRoster[] = [];
    let curA = await buildRoster({ roomId: roomA, version: 1, host: hA, devices: devsA });
    fullChainA.push(curA);
    for (let v = 2; v <= 11; v++) {
      curA = await buildRoster({ roomId: roomA, version: v, prev: curA, host: hA, devices: devsA });
      fullChainA.push(curA);
    }
    // `v12` (the oldest retained row at the service retention floor!) is a host handoff `hA -> hB` signed by `hA`,
    // followed by compact `{ refresh }` rows `v13..v22` signed by `hB` (`Epoch 2 @ v18` by `hB`), then `v23` handoff
    // `hB -> hC` signed by `hB`, followed by compact `{ refresh }` rows `v24..v30` signed by `hC` (`Epoch 3 @ v30`).
    curA = await buildRoster({ roomId: roomA, version: 12, prev: curA, host: hB, signer: hA, devices: devsA });
    fullChainA.push(curA);
    for (let v = 13; v <= 22; v++) {
      curA = await buildRoster({ roomId: roomA, version: v, prev: curA, host: hB, devices: devsA });
      fullChainA.push(curA);
    }
    const r18AtB = fullChainA[17]!;
    curA = await buildRoster({ roomId: roomA, version: 23, prev: curA, host: hC, signer: hB, devices: devsA });
    fullChainA.push(curA);
    for (let v = 24; v <= 30; v++) {
      curA = await buildRoster({ roomId: roomA, version: v, prev: curA, host: hC, devices: devsA });
      fullChainA.push(curA);
    }
    const r1AtA = fullChainA[0]!;
    const r30AtC = fullChainA[29]!;
    // Service retention floor: versions 1..11 aged out; oldest retained row `v12` is the `hA -> hB` handoff,
    // and every periodic update (`v13..v22`, `v24..v30`) is served as a compact `{ refresh }` step!
    const retainedFloorChain = fullChainA.filter(r => r.body.version >= 12);

    const nodeHA = await openNode(roomA, hA, fullChainA, { isHost: true });
    const nodeHB = await openNode(roomA, hB, fullChainA, { isHost: false, hostPin: hA.id.slice(0, 32) });
    const nodeHC = await openNode(roomA, hC, fullChainA, { isHost: false, hostPin: hA.id.slice(0, 32) });
    await nodeHA.peers.update(makeStatus(roomA, hA, r1AtA, devsA));
    await nodeHB.peers.update(makeStatus(roomA, hB, r1AtA, devsA));
    const bootA1 = await nodeHA.vfs.bootstrapEpoch1(r1AtA);
    for (const pkt of bootA1.packets) await nodeHB.peers.acceptVfsPacket(hA.id, hA.memberId, pkt, true);
    await nodeHB.peers.update(makeStatus(roomA, hB, r18AtB, devsA));
    const rotA2ByB = await nodeHB.vfs.rotateEpoch(r18AtB);
    await nodeHC.peers.update(makeStatus(roomA, hC, r1AtA, devsA));
    for (const pkt of bootA1.packets) await nodeHC.peers.acceptVfsPacket(hA.id, hA.memberId, pkt, true);
    await nodeHC.peers.update(makeStatus(roomA, hC, r18AtB, devsA));
    for (const pkt of rotA2ByB.packets) await nodeHC.peers.acceptVfsPacket(hB.id, hB.memberId, pkt, true);
    await nodeHC.peers.update(makeStatus(roomA, hC, r30AtC, devsA));
    const rotA3ByC = await nodeHC.vfs.rotateEpoch(r30AtC);

    // Sub-case A1: Same-page handoff (`{ roster: v12 }`) + compact `{ refresh }` rows (`v13..v17`) on page 1 (`pageSize: 6`).
    await write(`roster-history:${peerP.id}:${roomA}`, [r1AtA, r30AtC]);
    await write(`roster-anchor-host:${peerP.id}:${roomA}`, hC.id);
    await write(`roster-high:${peerP.id}:${roomA}`, 30);
    await write(`roster-marked:${peerP.id}:${roomA}`, true);

    const nodeP = await openNode(roomA, peerP, retainedFloorChain, {
      isHost: false,
      hostPin: hA.id.slice(0, 32),
      pageSize: 6,
      compactRefreshes: true,
    });
    await nodeP.peers.update(makeStatus(roomA, peerP, r30AtC, devsA));
    await nodeP.vfs.keyring.hydrate([nodeHA.vfs.keyring.getRecord(1)!], { pinnedHost: hC.id });
    for (const pkt of rotA3ByC.packets) {
      await nodeP.peers.acceptVfsPacket(hC.id, hC.memberId, pkt, true);
    }
    expect(nodeP.vfs.keyring.listEpochs()).toEqual([1, 3]);

    const ep2GrantFromC = await buildKeyGrantPackets(nodeHC.vfs.keyring, {
      recipient: toEntry(peerP),
      roster: r30AtC,
      epochs: [2],
    });
    for (const pkt of ep2GrantFromC) {
      await nodeP.peers.acceptVfsPacket(hC.id, hC.memberId, pkt, true);
    }
    expect(nodeP.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);

    // Sub-case A2: Byte-limited page 1 ends immediately after the retention-floor handoff `{ roster: v12 }` (`maxBytes: 1`),
    // so `HandoffBackfillTracker` advances its search cursor and materializes `{ refresh: v13 }` via `{ since: 13, include: true }`
    // without ever retrying `{ since: 1 }`!
    const peerP2 = await makeDev(roomA, crypto.randomUUID());
    const devsAWithP2 = [...devsA, peerP2];
    void devsAWithP2;
    // Reuse `peerP` identity on a fresh storage slot (`roomA` reset for `peerP`) to test 1-row-per-page `include: true` materialization:
    await write(`roster-history:${peerP.id}:${roomA}`, [r1AtA, r30AtC]);
    await write(`roster-anchor-host:${peerP.id}:${roomA}`, hC.id);
    await write(`roster-high:${peerP.id}:${roomA}`, 30);
    await write(`roster-marked:${peerP.id}:${roomA}`, true);

    const p2Payloads: Array<{ since: number; include?: boolean }> = [];
    const nodePByteSplit = await openNode(roomA, peerP, retainedFloorChain, {
      isHost: false,
      hostPin: hA.id.slice(0, 32),
      pageSize: 6,
      maxBytes: 1,
      compactRefreshes: true,
      onChainPayload: pl => p2Payloads.push(pl),
    });
    await nodePByteSplit.peers.update(makeStatus(roomA, peerP, r30AtC, devsA));
    await nodePByteSplit.vfs.keyring.hydrate([nodeHA.vfs.keyring.getRecord(1)!], { pinnedHost: hC.id });
    for (const pkt of rotA3ByC.packets) {
      await nodePByteSplit.peers.acceptVfsPacket(hC.id, hC.memberId, pkt, true);
    }
    expect(nodePByteSplit.vfs.keyring.listEpochs()).toEqual([1, 3]);
    // With `maxBytes: 1` (1 step per page across 19 steps `v12..v30`), Pass 1 walks 16 bounded pages (`since: 1`, `{ since: 13, include: true }`, ...)
    // and Pass 2 finishes `v27..v30` and installs Epoch 2!
    for (const pkt of ep2GrantFromC) {
      await nodePByteSplit.peers.acceptVfsPacket(hC.id, hC.memberId, pkt, true);
    }
    if (!nodePByteSplit.vfs.keyring.listEpochs().includes(2)) {
      for (const pkt of ep2GrantFromC) {
        await nodePByteSplit.peers.acceptVfsPacket(hC.id, hC.memberId, pkt, true);
      }
    }
    expect(nodePByteSplit.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
    expect(p2Payloads.filter(p => p.since === 1)).toEqual([{ since: 1 }]);
    expect(p2Payloads[1]).toEqual({ since: 13, include: true });

    // Part B: 36 newer handoffs fill all 64 retained slots (`v12..v75`, all `Host C <-> Host D` handoffs), while
    // `Epoch 2 @ v2` (signed by `Host A`, cutting off removed `Writer W`) is requested on demand.
    const roomB = crypto.randomUUID();
    const host1 = await makeDev(roomB, crypto.randomUUID());
    const host2 = await makeDev(roomB, crypto.randomUUID());
    const host3 = await makeDev(roomB, crypto.randomUUID());
    const host4 = await makeDev(roomB, crypto.randomUUID());
    const writerW = await makeDev(roomB, crypto.randomUUID());
    const readerR = await makeDev(roomB, crypto.randomUUID());
    const initialB = [host1, host2, host3, host4, writerW, readerR];
    const afterCutB = [host1, host2, host3, host4, readerR];
    const removedW: RemovedRosterEntry[] = [{ id: writerW.id, at: Date.now() + 15, revoked: true, cut: true }];

    const chainB: SignedRoster[] = [];
    const b1 = await buildRoster({ roomId: roomB, version: 1, host: host1, devices: initialB });
    const b2 = await buildRoster({ roomId: roomB, version: 2, prev: b1, host: host1, devices: afterCutB, removed: removedW });
    const b3 = await buildRoster({ roomId: roomB, version: 3, prev: b2, host: host2, signer: host1, devices: afterCutB, removed: removedW });
    chainB.push(b1, b2, b3);
    let bPrev = b3;
    let curHost = host2;
    for (let v = 4; v <= 75; v++) {
      const nextHost = v % 2 === 0 ? host3 : host4;
      bPrev = await buildRoster({
        roomId: roomB,
        version: v,
        prev: bPrev,
        host: nextHost,
        signer: curHost,
        devices: afterCutB,
        removed: removedW,
      });
      curHost = nextHost;
      chainB.push(bPrev);
    }
    const b76 = await buildRoster({
      roomId: roomB,
      version: 76,
      prev: bPrev,
      host: host4,
      signer: host4,
      devices: afterCutB,
      removed: removedW,
    });
    chainB.push(b76);
    const b75 = b76; // host === host4 (standalone self-signed refresh so `resumeRosterAnchor` resumes cleanly!)

    const nodeH1 = await openNode(roomB, host1, chainB, { isHost: true });
    const nodeW = await openNode(roomB, writerW, chainB, { isHost: false, hostPin: host1.id.slice(0, 32) });
    const nodeH4 = await openNode(roomB, host4, chainB, { isHost: false, hostPin: host1.id.slice(0, 32) });
    await nodeH1.peers.update(makeStatus(roomB, host1, b1, initialB));
    await nodeW.peers.update(makeStatus(roomB, writerW, b1, initialB));
    await nodeH4.peers.update(makeStatus(roomB, host4, b1, initialB));

    const bootB1 = await nodeH1.vfs.bootstrapEpoch1(b1);
    for (const pkt of bootB1.packets) {
      await nodeW.peers.acceptVfsPacket(host1.id, host1.memberId, pkt, true);
      await nodeH4.peers.acceptVfsPacket(host1.id, host1.memberId, pkt, true);
    }
    const wDoc = await nodeW.vfs.createDoc({ path: 'early-cut.md', content: 'from v1 writer', requestId: crypto.randomUUID() });
    const lB1 = lookupFor(b1, initialB);
    for (const rec of wDoc.outbound) {
      await nodeH1.vfs.acceptRecord(rec, lB1);
      await nodeH4.vfs.acceptRecord(rec, lB1);
    }
    const { canvasId: wCanvas } = await nodeW.cv.createCanvas({ title: 'W Canvas', requestId: crypto.randomUUID() });
    await nodeW.cv.addObject({ canvasId: wCanvas, kind: 'note', text: 'W note at v1', requestId: crypto.randomUUID() });
    const wCvPage = await nodeW.cv.handleHave(await nodeH1.cv.buildHave({ canvasId: wCanvas }), lB1);
    await nodeH1.cv.acceptOps(wCvPage!, lB1);
    await nodeH4.cv.acceptOps(wCvPage!, lB1);

    await nodeH1.peers.update(makeStatus(roomB, host1, b2, afterCutB));
    const rotB2 = await nodeH1.vfs.rotateEpoch(b2);
    await nodeH4.peers.update(makeStatus(roomB, host4, b2, afterCutB));
    for (const pkt of rotB2.packets) await nodeH4.peers.acceptVfsPacket(host1.id, host1.memberId, pkt, true);
    await nodeH4.peers.update(makeStatus(roomB, host4, b75, afterCutB));
    const rotB3 = await nodeH4.vfs.rotateEpoch(b75);

    // Seed `readerR` with ONLY the last 64 rosters `v13..v76` (63 `host3 <-> host4` handoffs + self-signed `b76`,
    // and `formerDevices` is omitted from status so `Writer W`'s key proof MUST come from backfilled `v1` in `rosterHistory`!).
    const newest64Handoffs = chainB.slice(-MAX_LOCAL_ROSTER_HISTORY);
    expect(newest64Handoffs[0]!.body.version).toBe(13);
    await write(`roster-history:${readerR.id}:${roomB}`, newest64Handoffs);
    await write(`roster-anchor-host:${readerR.id}:${roomB}`, host4.id);
    await write(`roster-high:${readerR.id}:${roomB}`, 76);
    await write(`roster-marked:${readerR.id}:${roomB}`, true);

    const nodeR = await openNode(roomB, readerR, chainB, { isHost: false, hostPin: host4.id.slice(0, 32) });
    // Note: pass `[]` for `formerDevs` so `vfsSignerLookup` can ONLY authenticate `writerW` if `v1` survived in `rosterHistoryCache`!
    await nodeR.peers.update(makeStatus(roomB, readerR, b75, afterCutB, []));
    await nodeR.vfs.keyring.hydrate([nodeH1.vfs.keyring.getRecord(1)!], { pinnedHost: host4.id });
    for (const pkt of rotB3.packets) await nodeR.peers.acceptVfsPacket(host4.id, host4.memberId, pkt, true);
    expect(nodeR.vfs.keyring.listEpochs()).toEqual([1, 3]);

    // Deliver Host 1's `Epoch 2 @ v2` via grant from Host 4: `0:12` backfills `(v1, v2, v3)` and pins them so they
    // survive compaction despite 64 newer handoffs!
    const grantEp2B = await buildKeyGrantPackets(nodeH4.vfs.keyring, {
      recipient: toEntry(readerR),
      roster: b75,
      epochs: [2],
    });
    for (const pkt of grantEp2B) await nodeR.peers.acceptVfsPacket(host4.id, host4.memberId, pkt, true);
    expect(nodeR.vfs.keyring.listEpochs()).toEqual([1, 2, 3]);
    const rHistVersions = nodeR.peers.rosterHistory().map((r: SignedRoster) => r.body.version);
    expect(rHistVersions.length).toBe(MAX_LOCAL_ROSTER_HISTORY);
    expect(rHistVersions).toContain(1);
    expect(rHistVersions).toContain(2);
    expect(rHistVersions).toContain(3);

    // Document & canvas records signed by removed `writerW` at `v1` verify via `BrowserPeers`'s `vfsSignerLookup`
    // (using `formerSigner` on the survived `v1` in `rosterHistoryCache`) and pass `Epoch 2`'s cutoff!
    const peerLookup = nodeR.peers.vfsSignerLookup(true) as VfsSignerLookup;
    for (const rec of wDoc.outbound) {
      const res = await nodeR.vfs.acceptRecord(rec, peerLookup);
      expect(res.accepted).toBe(true);
    }
    expect(nodeR.vfs.readDoc('early-cut.md').text).toBe('from v1 writer');
    const cvOffer = await nodeH4.cv.handleHave(await nodeR.cv.buildHave({ canvasId: wCanvas }), peerLookup);
    const cvRes = await nodeR.cv.acceptOps(cvOffer!, peerLookup);
    expect(cvRes.applied).toBeGreaterThan(0);
    expect((await nodeR.cv.getCanvasState(wCanvas, peerLookup)).liveCount).toBe(1);

    // Reload `readerR` (and even merge unpublished rosters on `host4`-style startup) -> `(v1, v2, v3)` STILL survives!
    const unpub77 = await buildRoster({ roomId: roomB, version: 77, prev: b75, host: host4, devices: afterCutB, removed: removedW });
    await write(`roster-unpublished:${readerR.id}:${roomB}`, [unpub77]);
    const reloadedR = await openNode(roomB, readerR, chainB, { isHost: false, hostPin: host4.id.slice(0, 32) });
    const reloadedVersions = reloadedR.peers.rosterHistory().map((r: SignedRoster) => r.body.version);
    expect(reloadedVersions.length).toBe(MAX_LOCAL_ROSTER_HISTORY);
    expect(reloadedVersions).toContain(1);
    expect(reloadedVersions).toContain(2);
    expect(reloadedVersions).toContain(3);
  }, 60_000);
});
