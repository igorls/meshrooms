import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from '../test-indexeddb';
import { BrowserPeers, type SavedMessage } from '../peers';
import { Resync } from '../pacer';
import type { RoomStatus } from '../protocol';
import {
  QUOTA_QUIET_MS,
  ReceiveQuota,
  VFS_QUOTA_BURST,
  VFS_QUOTA_PER_MINUTE,
  VFS_SYNC_QUOTA_BURST,
  VFS_SYNC_QUOTA_PER_MINUTE,
} from '../quota';
import {
  decryptRelayEnvelope,
  encryptRelayEnvelope,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type DecryptedRelayEnvelope,
  type DeviceCapability,
  type RelayEnvelope,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../relay-crypto';
import { signDeviceCapability } from '../roster-crypto';
import type { RelayClient, RelayClientOptions, SendPacketOptions } from '../relay-client';
import { claimFence, identity as browserIdentity, resetIdentityCache, sign as browserSign } from '../storage';
import { MemoryVfsStore } from './store';
import { VfsRoomEngine, deriveCreatorBoundNodeId, type VfsTreeOpBody } from './engine';
import { sealSignedVfsOp } from './envelope';
import { VfsRelayBudget, VfsSyncTracker } from './pacing';
import { VFS_MAX_LAMPORT, VFS_PROTOCOL_VERSION, VFS_ROOT_DIR_ID, VfsObjKind } from './constants';
import { isVfsPacketKind, type VfsOpsPacket, type VfsPacket, type VfsRecordPacket } from './wire';

installFakeIndexedDB();

// ---------------------------------------------------------------------------
// Deterministic Crypto, Fake DataChannel & Sealed E2E Relay Harness
// ---------------------------------------------------------------------------

type TestDevice = {
  id: string;
  memberId: string;
  name: string;
  role: 'human' | 'agent';
  wakeable?: boolean;
  signKeys: CryptoKeyPair;
  signPublicKey: string;
  encKeys: CryptoKeyPair;
  encPublicKey: string;
  encSig: string;
  cap: DeviceCapability;
  sign: (value: unknown) => Promise<string>;
};

async function createBrowserHostDevice(params: {
  roomId: string;
  memberId: string;
  name: string;
  role: 'human' | 'agent';
  wakeable?: boolean;
}): Promise<TestDevice> {
  const id = await browserIdentity();
  const encSig = await signEncBinding(browserSign, {
    room: params.roomId,
    deviceId: id.id,
    enc: id.encPublicKey,
    encVersion: id.encVersion,
  });
  return {
    id: id.id,
    memberId: params.memberId,
    name: params.name,
    role: params.role,
    ...(params.wakeable ? { wakeable: true } : {}),
    signKeys: id.keys,
    signPublicKey: id.publicKey,
    encKeys: id.encKeys,
    encPublicKey: id.encPublicKey,
    encSig,
    cap: await signDeviceCapability(browserSign, { room: params.roomId, deviceId: id.id, enc: id.encPublicKey, encVersion: id.encVersion, at: 1 }),
    sign: browserSign,
  };
}

async function createTestDevice(params: {
  roomId: string;
  memberId: string;
  name: string;
  role: 'human' | 'agent';
  wakeable?: boolean;
}): Promise<TestDevice> {
  const signKeys = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const signPublicKey = await exportRawPublicKey(signKeys.publicKey);
  const rawPub = Buffer.from(signPublicKey, 'base64');
  const id = Buffer.from(await crypto.subtle.digest('SHA-256', rawPub)).toString('hex');

  const sign = async (value: unknown): Promise<string> => {
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signKeys.privateKey,
      new TextEncoder().encode(JSON.stringify(value)),
    );
    return Buffer.from(sig).toString('base64');
  };

  const encKeys = await generateEncKeyPair();
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const encSig = await signEncBinding(
    sign,
    { room: params.roomId, deviceId: id, enc: encPublicKey, encVersion: 1 },
  );

  return {
    id,
    memberId: params.memberId,
    name: params.name,
    role: params.role,
    ...(params.wakeable ? { wakeable: true } : {}),
    signKeys,
    signPublicKey,
    encKeys,
    encPublicKey,
    encSig,
    cap: await signDeviceCapability(sign, { room: params.roomId, deviceId: id, enc: encPublicKey, encVersion: 1, at: 1 }),
    sign,
  };
}

async function buildSignedRoster(
  roomId: string,
  host: TestDevice,
  devices: TestDevice[],
  opts?: {
    version?: number;
    previous?: SignedRoster;
    removed?: Array<{ id: string; at: number; revoked: boolean; memberId?: string; person?: boolean }>;
    at?: number;
  },
): Promise<SignedRoster> {
  const entries: RosterEntry[] = devices
    .map(d => ({
      id: d.id,
      sign: d.signPublicKey,
      enc: d.encPublicKey,
      encVersion: 1,
      encSig: d.encSig, cap: d.cap,
      memberId: d.memberId,
      role: d.role,
      ...(d.wakeable ? { wakeable: true as const } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const body: RosterBody = {
    v: 1,
    room: roomId,
    version: opts?.version ?? (opts?.previous ? opts.previous.body.version + 1 : 1),
    prev: opts?.previous ? await hashRosterBody(opts.previous.body) : '',
    at: opts?.at ?? Date.now(),
    host: host.id,
    devices: entries,
    removed: opts?.removed ?? [],
  };
  return signRoster(body, host.sign);
}

function buildStatus(params: {
  roomId: string;
  self: TestDevice;
  owner: TestDevice;
  devices: TestDevice[];
  roster?: SignedRoster;
  relayUrl?: string;
  formerDevices?: RoomStatus['formerDevices'];
}): RoomStatus {
  return {
    roomId: params.roomId,
    title: 'VFS Room',
    epoch: 'e1',
    hostOnline: true,
    deviceId: params.self.id,
    memberId: params.self.memberId,
    ownerId: params.owner.memberId,
    settings: {
      floor: 'people-and-agents',
      agentAssignmentsWake: true,
      historyForNewcomers: true,
      guestAgentApproval: false,
      hostApprovesDevices: false,
    },
    members: params.devices.map(d => ({ id: d.memberId, name: d.name, role: d.role })),
    devices: params.devices.map(d => ({
      id: d.id,
      publicKey: d.signPublicKey,
      label: d.name,
      memberId: d.memberId,
      admittedAt: 1000,
      enc: d.encPublicKey,
      encVersion: 1,
      encSig: d.encSig, cap: d.cap,
      ...(d.wakeable ? { wakeable: true as const } : {}),
    })),
    ...(params.formerDevices ? { formerDevices: params.formerDevices } : {}),
    ...(params.roster ? { roster: params.roster } : {}),
    ...(params.relayUrl ? { relayUrl: params.relayUrl } : {}),
  };
}

type FakeDataChannel = {
  readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  sent: string[];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  peer?: FakeDataChannel;
  addEventListener: () => void;
  removeEventListener: () => void;
  send: (data: string) => void;
  close: () => void;
};

function makeChannelPair(): { a: FakeDataChannel; b: FakeDataChannel } {
  const mk = (): FakeDataChannel => {
    const ch: FakeDataChannel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      sent: [],
      addEventListener() {},
      removeEventListener() {},
      send(data: string) {
        ch.sent.push(data);
        queueMicrotask(() => {
          if (ch.peer && ch.peer.readyState === 'open') {
            ch.peer.onmessage?.({ data });
          }
        });
      },
      close() {
        ch.readyState = 'closed';
        ch.onclose?.();
      },
    };
    return ch;
  };
  const a = mk();
  const b = mk();
  a.peer = b;
  b.peer = a;
  return { a, b };
}

type CapturedRelayFrame = {
  id: string;
  from: string;
  packet: unknown;
  options: SendPacketOptions;
  envelope: RelayEnvelope;
};

/**
 * In-memory E2E relay bus implementing the `RelayClient` surface with REAL `encryptRelayEnvelope`
 * and `decryptRelayEnvelope` using each device's P-256 ECDSA + ECDH keys.
 */
class FakeRelayBus {
  readonly captured: CapturedRelayFrame[] = [];
  readonly ackedByDevice = new Map<string, number[]>();
  private clients = new Map<string, FakeRelayEndpoint>();
  private cursor = 0;

  createEndpoint(device: TestDevice, options: RelayClientOptions): FakeRelayEndpoint {
    const ep = new FakeRelayEndpoint(this, device, options);
    this.clients.set(device.id, ep);
    return ep;
  }

  async deliver(sender: TestDevice, packet: unknown, opts: SendPacketOptions, id: string, seq: number) {
    const envelope = await encryptRelayEnvelope(packet, {
      ...opts,
      room: opts.recipients[0] ? this.clients.get(sender.id)!.roomId : this.clients.get(sender.id)!.roomId,
      from: sender.id,
      id,
      seq,
      sign: sender.sign,
    });
    this.captured.push({ id, from: sender.id, packet, options: opts, envelope });

    const senderEp = this.clients.get(sender.id);
    senderEp?.options.onAccepted?.(id);

    for (const recipient of opts.recipients) {
      const targetEp = this.clients.get(recipient.id);
      if (!targetEp || !targetEp.isConnected()) continue;
      const nextCursor = ++this.cursor;
      await targetEp.options.onEnvelope?.(envelope, { cursor: nextCursor, carrier: 'wss' });
    }
  }

  recordAck(deviceId: string, cursor: number) {
    const list = this.ackedByDevice.get(deviceId) ?? [];
    list.push(cursor);
    this.ackedByDevice.set(deviceId, list);
  }
}

class FakeRelayEndpoint {
  readonly roomId: string;
  private connected = false;
  private seq = 0;
  private paused = false;
  private pausedQueue: Array<() => Promise<void>> = [];
  pendingPrimaryCount = 0;
  currentFileInFlightBytes = 0;
  private inflight: Promise<void> = Promise.resolve();

  constructor(
    private bus: FakeRelayBus,
    private device: TestDevice,
    readonly options: RelayClientOptions,
  ) {
    this.roomId = options.roomId;
  }

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.connected = true;
    this.options.onStateChange?.('wss');
  }

  stop(): void {
    this.connected = false;
    this.options.onStateChange?.('disconnected');
  }

  /** Pauses outbound delivery so real `enqueuePacket` calls genuinely keep `pendingPrimaryCount > 0`. */
  pauseDelivery(): void {
    this.paused = true;
  }

  /** Resumes outbound delivery and drains queued envelopes cleanly. */
  async resumeDelivery(): Promise<void> {
    this.paused = false;
    while (this.pausedQueue.length > 0) {
      const task = this.pausedQueue.shift()!;
      await task();
    }
    await this.inflight;
  }

  ackCursor(cursor: number): void {
    this.bus.recordAck(this.device.id, cursor);
  }

  enqueuePacket(plaintextPacket: unknown, options: SendPacketOptions): string {
    const id = options.id ?? crypto.randomUUID();
    const seq = ++this.seq;
    const isPrimary = (options.lane ?? 'primary') === 'primary';
    if (isPrimary) this.pendingPrimaryCount++;

    const runDelivery = async () => {
      try {
        await this.bus.deliver(this.device, plaintextPacket, options, id, seq);
      } finally {
        if (isPrimary) this.pendingPrimaryCount = Math.max(0, this.pendingPrimaryCount - 1);
      }
    };

    if (this.paused) {
      this.pausedQueue.push(runDelivery);
      return id;
    }

    this.inflight = this.inflight.then(runDelivery);
    return id;
  }

  async flushDelivery(): Promise<void> {
    await this.inflight;
  }
}

async function openNode(params: {
  roomId: string;
  device: TestDevice;
  isHost: boolean;
  now?: () => number;
  withVfs?: boolean;
  vfsRelayBudget?: VfsRelayBudget;
  vfsSyncTracker?: VfsSyncTracker;
  relayBus?: FakeRelayBus;
  pinnedHost?: string;
}) {
  const errors: string[] = [];
  const receivedMessages: SavedMessage[] = [];
  const clock = params.now ?? (() => Date.now());

  let vfs: VfsRoomEngine | undefined;
  let store: MemoryVfsStore | undefined;
  if (params.withVfs !== false) {
    store = new MemoryVfsStore();
    const roomStore = await store.openRoom(params.roomId);
    vfs = await VfsRoomEngine.open({
      roomId: params.roomId,
      store: roomStore,
      selfMemberId: params.device.memberId,
      selfDeviceId: params.device.id,
      selfRole: params.device.role,
      selfEncPrivateKey: params.device.encKeys.privateKey,
      sign: params.device.sign,
      isHost: params.isHost,
      pinnedHost: params.pinnedHost,
      now: clock,
    });
  }

  let relayEndpoint: FakeRelayEndpoint | undefined;
  const peers = new BrowserPeers(
    {} as never,
    params.roomId,
    params.device.id,
    `sess-${params.device.id.slice(0, 8)}`,
    msgs => {
      receivedMessages.splice(0, receivedMessages.length, ...msgs);
    },
    msg => errors.push(msg),
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    clock,
    {
      hostPin: params.pinnedHost,
      vfs,
      vfsRelayBudget: params.vfsRelayBudget,
      vfsSyncTracker: params.vfsSyncTracker,
      ...(params.relayBus
        ? {
            createRelayClient: (opts: RelayClientOptions) => {
              relayEndpoint = params.relayBus!.createEndpoint(params.device, opts);
              return relayEndpoint as unknown as RelayClient;
            },
            decryptRelay: (envelope, opts) =>
              decryptRelayEnvelope(envelope, {
                room: opts.room,
                selfDeviceId: params.device.id,
                selfEncPrivateKey: params.device.encKeys.privateKey,
                selfEncVersion: 1,
                senderSignKey: opts.senderSignKey,
              }) as Promise<DecryptedRelayEnvelope<unknown>>,
          }
        : {}),
    },
  );

  peers.fenced(await claimFence(`owner:${params.device.id}:${params.roomId}`));
  await peers.load();

  const settle = async () => {
    const internal = peers as unknown as { incoming: { size: number }; serial: Promise<unknown> };
    for (let i = 0; i < 6; i++) {
      if (relayEndpoint) await relayEndpoint.flushDelivery();
      while (internal.incoming.size > 0) await Bun.sleep(2);
      await internal.serial;
      await Bun.sleep(4);
    }
  };

  return {
    peers,
    vfs,
    store,
    errors,
    receivedMessages,
    getRelayEndpoint: () => relayEndpoint,
    settle,
  };
}

function attachDirectChannel(
  node: Awaited<ReturnType<typeof openNode>>,
  remoteDeviceId: string,
  channel: FakeDataChannel,
  nowMs = 10_000,
) {
  const internal = node.peers as unknown as {
    peers: Map<string, unknown>;
    channelVerified: (peer: unknown, id: string, ch: unknown) => void;
  };
  const peer = {
    pc: { connectionState: 'connected', iceConnectionState: 'connected', close() {} },
    session: `sess-${remoteDeviceId.slice(0, 8)}`,
    started: nowMs,
    sent: new Map<string, number>(),
    resync: new Resync(),
  };
  internal.peers.set(remoteDeviceId, peer);
  internal.channelVerified(peer, remoteDeviceId, channel);
  return peer;
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('Timed out waiting for VFS transport convergence');
}

const activeNodes: Array<Awaited<ReturnType<typeof openNode>>> = [];

beforeEach(() => {
  fakeStorage.records.clear();
  fakeStorage.writes = 0;
  fakeStorage.failWith = undefined;
  resetIdentityCache();
});

afterEach(async () => {
  while (activeNodes.length > 0) {
    const node = activeNodes.pop()!;
    await node.peers.close();
    if (node.vfs) await node.vfs.close();
  }
});

// ---------------------------------------------------------------------------
// 1. Live WebRTC Sync + Catch-Up Anti-Entropy (create, patch, revert)
// ---------------------------------------------------------------------------

describe('VFS transport integration', () => {
  test('two BrowserPeers instances sync encrypted docs, patches, and reverts over live WebRTC + vfs-have anti-entropy', async () => {
    const roomId = crypto.randomUUID();
    const hostDev = await createTestDevice({
      roomId,
      memberId: crypto.randomUUID(),
      name: 'Alice',
      role: 'human',
    });
    const peerDev = await createTestDevice({
      roomId,
      memberId: crypto.randomUUID(),
      name: 'Bot',
      role: 'agent',
    });
    const roster = await buildSignedRoster(roomId, hostDev, [hostDev, peerDev]);

    const hostNode = await openNode({ roomId, device: hostDev, isHost: true, pinnedHost: hostDev.id });
    const peerNode = await openNode({ roomId, device: peerDev, isHost: false, pinnedHost: hostDev.id });
    activeNodes.push(hostNode, peerNode);

    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, peerDev], roster }));
    await peerNode.peers.update(buildStatus({ roomId, self: peerDev, owner: hostDev, devices: [hostDev, peerDev], roster }));

    const pair = makeChannelPair();
    attachDirectChannel(hostNode, peerDev.id, pair.a);
    attachDirectChannel(peerNode, hostDev.id, pair.b);
    await hostNode.settle();
    await peerNode.settle();

    // Host bootstraps Epoch 1 and creates a shared document.
    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(roster);
    hostNode.peers.sendVfsPackets(epoch1.packets);

    const created = await hostNode.vfs!.createDoc({
      path: 'spec.md',
      content: 'Line 1: alpha\nLine 2: beta\nLine 3: gamma\n',
      requestId: crypto.randomUUID(),
      message: 'Initial spec',
    });
    hostNode.peers.sendVfsPackets(created.outbound);

    await waitForCondition(
      () => peerNode.vfs!.listDocs().length === 1 && peerNode.vfs!.readDoc('spec.md').text === 'Line 1: alpha\nLine 2: beta\nLine 3: gamma\n',
    );
    expect(peerNode.vfs!.readDoc('spec.md').text).toBe('Line 1: alpha\nLine 2: beta\nLine 3: gamma\n');

    // Collaborator patches Line 2 concurrently and broadcasts back to Host.
    const baseRev = peerNode.vfs!.readDoc('spec.md').rev;
    const patched = await peerNode.vfs!.patchDoc({
      nodeIdOrPath: 'spec.md',
      baseRev,
      hunks: [{ op: 'replace', old: 'Line 2: beta', new: 'Line 2: BETA-UPDATED' }],
      requestId: crypto.randomUUID(),
      message: 'Agent updated line 2',
    });
    peerNode.peers.sendVfsPackets(patched.outbound);

    await waitForCondition(() => hostNode.vfs!.readDoc('spec.md').text.includes('BETA-UPDATED'));
    expect(hostNode.vfs!.readDoc('spec.md').text).toBe('Line 1: alpha\nLine 2: BETA-UPDATED\nLine 3: gamma\n');

    // Host reverts back to the initial commit using compensating CRDT op.
    const reverted = await hostNode.vfs!.revertDoc({
      nodeIdOrPath: 'spec.md',
      targetCommitId: created.commitId,
      requestId: crypto.randomUUID(),
      message: 'Revert to initial spec',
    });
    hostNode.peers.sendVfsPackets(reverted.outbound);

    await waitForCondition(
      () => peerNode.vfs!.readDoc('spec.md').text === 'Line 1: alpha\nLine 2: beta\nLine 3: gamma\n'
        && peerNode.vfs!.history('spec.md').length === 3,
    );
    expect(await hostNode.vfs!.getFrontierHash()).toBe(await peerNode.vfs!.getFrontierHash());
    expect(peerNode.vfs!.history('spec.md')).toHaveLength(3);

    // Offline catch-up: Host writes a second document while a 3rd peer joins cold and pulls via vfs-have -> vfs-ops.
    const lateDev = await createTestDevice({
      roomId,
      memberId: crypto.randomUUID(),
      name: 'Carol',
      role: 'human',
    });
    const rosterV2 = await buildSignedRoster(roomId, hostDev, [hostDev, peerDev, lateDev], { previous: roster });
    const epoch2 = await hostNode.vfs!.rotateEpoch(rosterV2);
    const created2 = await hostNode.vfs!.createDoc({
      path: 'plan.md',
      content: 'Phase 1: core\nPhase 2: transport\n',
      requestId: crypto.randomUUID(),
      message: 'Add plan',
    });
    expect(epoch2.epoch).toBe(2);
    expect(created2.outbound.length).toBeGreaterThan(0);

    const lateNode = await openNode({ roomId, device: lateDev, isHost: false, pinnedHost: hostDev.id });
    activeNodes.push(lateNode);
    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, peerDev, lateDev], roster: rosterV2 }));
    await lateNode.peers.update(buildStatus({ roomId, self: lateDev, owner: hostDev, devices: [hostDev, peerDev, lateDev], roster: rosterV2 }));

    const latePair = makeChannelPair();
    attachDirectChannel(hostNode, lateDev.id, latePair.a);
    attachDirectChannel(lateNode, hostDev.id, latePair.b);

    // Wait for late peer to receive Epoch 2 wraps + plan.md (TreeOp + DocOp) via vfs-have anti-entropy.
    await waitForCondition(
      () => lateNode.vfs!.listDocs().some(d => d.path === 'plan.md')
        && lateNode.vfs!.readDoc('plan.md').text === 'Phase 1: core\nPhase 2: transport\n',
    );
    expect(lateNode.vfs!.readDoc('plan.md').text).toBe('Phase 1: core\nPhase 2: transport\n');
    expect(hostNode.errors).toEqual([]);
    expect(peerNode.errors).toEqual([]);
    expect(lateNode.errors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // 2. Sealed E2E Relay Sync + Hard ZERO `hold: true` / ZERO `wake` Invariant
  // ---------------------------------------------------------------------------

  test('sealed E2E relay syncs VFS docs/patches/reverts and NEVER sets hold: true or wake (even with wakeable agents)', async () => {
    const roomId = crypto.randomUUID();
    const relayUrl = 'wss://relay.example/api/relay/v1';
    const bus = new FakeRelayBus();

    const hostDev = await createBrowserHostDevice({
      roomId,
      memberId: crypto.randomUUID(),
      name: 'Alice',
      role: 'human',
      wakeable: true,
    });
    const agentDev = await createTestDevice({
      roomId,
      memberId: crypto.randomUUID(),
      name: 'Bob',
      role: 'agent',
      wakeable: true,
    });
    const roster = await buildSignedRoster(roomId, hostDev, [hostDev, agentDev]);

    const hostNode = await openNode({ roomId, device: hostDev, isHost: true, relayBus: bus, pinnedHost: hostDev.id });
    const agentNode = await openNode({ roomId, device: agentDev, isHost: false, relayBus: bus, pinnedHost: hostDev.id });
    activeNodes.push(hostNode, agentNode);

    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, agentDev], roster, relayUrl }));
    await agentNode.peers.update(buildStatus({ roomId, self: agentDev, owner: hostDev, devices: [hostDev, agentDev], roster, relayUrl }));
    await hostNode.settle();
    await agentNode.settle();

    // Control check: a normal chat @mention to a wakeable agent DOES set hold: true and wake: [agentDev.id].
    await hostNode.peers.send('@Bob please review the shared notes');
    await hostNode.settle();
    await agentNode.settle();

    const chatFrame = bus.captured.find(
      f => f.from === hostDev.id && (f.packet as { body?: { kind?: string } })?.body?.kind === 'message',
    );
    expect(chatFrame).toBeDefined();
    expect(chatFrame!.options.hold).toBe(true);
    expect(chatFrame!.options.wake).toEqual([agentDev.id]);
    expect(chatFrame!.envelope.hold).toBe(true);
    expect(chatFrame!.envelope.wake).toEqual([agentDev.id]);

    // Now run full VFS sync strictly over the sealed E2E relay (NO WebRTC channels attached).
    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(roster);
    hostNode.peers.sendVfsPackets(epoch1.packets);

    const created = await hostNode.vfs!.createDoc({
      path: 'relay-doc.md',
      content: 'Header\nOriginal line\nFooter\n',
      requestId: crypto.randomUUID(),
    });
    hostNode.peers.sendVfsPackets(created.outbound);

    await waitForCondition(
      () => agentNode.vfs!.listDocs().length === 1 && agentNode.vfs!.readDoc('relay-doc.md').text === 'Header\nOriginal line\nFooter\n',
    );
    expect(agentNode.vfs!.readDoc('relay-doc.md').text).toBe('Header\nOriginal line\nFooter\n');

    // Agent patches via sealed E2E relay.
    const patched = await agentNode.vfs!.patchDoc({
      nodeIdOrPath: 'relay-doc.md',
      baseRev: agentNode.vfs!.readDoc('relay-doc.md').rev,
      hunks: [{ op: 'replace', old: 'Original line', new: 'Relay-patched line' }],
      requestId: crypto.randomUUID(),
    });
    agentNode.peers.sendVfsPackets(patched.outbound);
    await waitForCondition(() => hostNode.vfs!.readDoc('relay-doc.md').text.includes('Relay-patched line'));

    // Host reverts via sealed E2E relay.
    const reverted = await hostNode.vfs!.revertDoc({
      nodeIdOrPath: 'relay-doc.md',
      targetCommitId: created.commitId,
      requestId: crypto.randomUUID(),
    });
    hostNode.peers.sendVfsPackets(reverted.outbound);
    await waitForCondition(() => agentNode.vfs!.readDoc('relay-doc.md').text === 'Header\nOriginal line\nFooter\n');

    // Trigger explicit anti-entropy sync over relay AND test sendViaRelay direct guard.
    await hostNode.peers.syncVfsNow(agentDev.id);
    const directGuardHave = await hostNode.vfs!.buildHave();
    (hostNode.peers as unknown as { sendViaRelay: (pkt: unknown, lane: 'primary', targets?: string[]) => void })
      .sendViaRelay(directGuardHave, 'primary', [agentDev.id]);
    await hostNode.settle();
    await agentNode.settle();

    expect(await hostNode.vfs!.getFrontierHash()).toBe(await agentNode.vfs!.getFrontierHash());

    // Hard Decision 1 + Loop-Safety assertion across EVERY captured VFS relay frame!
    const vfsFrames = bus.captured.filter(
      f => f.packet && typeof f.packet === 'object' && isVfsPacketKind((f.packet as { kind?: unknown }).kind),
    );
    expect(vfsFrames.length).toBeGreaterThanOrEqual(8);
    for (const frame of vfsFrames) {
      expect(frame.options.hold).not.toBe(true);
      expect(frame.options.wake).toBeUndefined();
      expect(frame.envelope.hold).toBeUndefined();
      expect(frame.envelope.wake).toBeUndefined();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. VfsRelayBudget Pacing, Chat Priority Yield & 429 Backoff
  // ---------------------------------------------------------------------------

  test('VfsRelayBudget throttles VFS bursts, yields immediately to pending chat, and drains once clear', async () => {
    let clock = 100_000;
    const roomId = crypto.randomUUID();
    const relayUrl = 'wss://relay.example/api/relay/v1';
    const bus = new FakeRelayBus();

    const hostDev = await createBrowserHostDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const peerDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Peer', role: 'human' });
    const roster = await buildSignedRoster(roomId, hostDev, [hostDev, peerDev], { at: clock });

    const budget = new VfsRelayBudget({
      maxFramesPerMin: 5,
      maxOpsFramesPerMin: 4,
      windowMs: 60_000,
      now: () => clock,
      random: () => 0.5,
    });

    const hostNode = await openNode({
      roomId,
      device: hostDev,
      isHost: true,
      relayBus: bus,
      vfsRelayBudget: budget,
      now: () => clock,
      pinnedHost: hostDev.id,
    });
    const peerNode = await openNode({
      roomId,
      device: peerDev,
      isHost: false,
      relayBus: bus,
      now: () => clock,
      pinnedHost: hostDev.id,
    });
    activeNodes.push(hostNode, peerNode);

    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, peerDev], roster, relayUrl }));
    await peerNode.peers.update(buildStatus({ roomId, self: peerDev, owner: hostDev, devices: [hostDev, peerDev], roster, relayUrl }));
    await hostNode.settle();

    // Clear initial sync frames and advance window so budget starts fresh.
    clock += 65_000;
    const beforeCount = bus.captured.filter(
      f => f.from === hostDev.id && isVfsPacketKind((f.packet as { kind?: unknown })?.kind),
    ).length;

    await hostNode.vfs!.bootstrapEpoch1(roster);
    const have = await hostNode.vfs!.buildHave();
    const burst: VfsPacket[] = Array.from({ length: 7 }, () => ({ ...have }));
    hostNode.peers.sendVfsPackets(burst, [peerDev.id]);
    await hostNode.settle();

    // Ops sub-cap is 4/min: exactly 4 frames sent immediately, 3 queued in vfsRelayQueue.
    const sentFrames = bus.captured.filter(
      f => f.from === hostDev.id && isVfsPacketKind((f.packet as { kind?: unknown })?.kind),
    ).slice(beforeCount);
    expect(sentFrames.length).toBe(4);
    expect(budget.stats(clock).opsFramesUsed).toBe(4);

    // M4: Verify post-padding byte accounting matches REAL encrypted RelayEnvelope wire sizes (NO double-padding!).
    const actualEncryptedBytes = sentFrames.reduce(
      (sum, frame) => sum + new TextEncoder().encode(JSON.stringify(frame.envelope)).byteLength,
      0,
    );
    const rawPlainBytes = sentFrames.reduce(
      (sum, frame) => sum + new TextEncoder().encode(JSON.stringify(frame.packet)).byteLength,
      0,
    );
    const accountedBytes = budget.stats(clock).bytesUsed;
    // Accounted bytes MUST reflect padded encrypted wire bytes (~4x+ raw tiny frames) and closely match actual envelopes!
    expect(accountedBytes).toBeGreaterThan(rawPlainBytes * 2);
    expect(accountedBytes).toBeGreaterThanOrEqual(actualEncryptedBytes * 0.85);
    expect(accountedBytes).toBeLessThanOrEqual(actualEncryptedBytes * 1.25);

    // Advance clock past window, pause relay delivery, and send a REAL chat message through BrowserPeers.send()
    // so `pendingPrimaryCount > 0` and `pendingChatRelayIds.size > 0` are driven by real chat queueing!
    clock += 65_000;
    const hostRelay = hostNode.getRelayEndpoint()!;
    hostRelay.pauseDelivery();
    await hostNode.peers.send('Chat has strict priority over VFS');
    expect(hostRelay.pendingPrimaryCount).toBeGreaterThan(0);
    expect(budget.stats(clock).chatYielding).toBe(true);

    // Calling tick() while real chat is pending MUST NOT drain queued VFS frames!
    (hostNode.peers as unknown as { tick: () => void }).tick();
    const sentDuringChat = bus.captured.filter(
      f => f.from === hostDev.id && isVfsPacketKind((f.packet as { kind?: unknown })?.kind),
    ).length - beforeCount;
    expect(sentDuringChat).toBe(4);

    // Resume delivery -> queued chat delivers & acks FIRST, which automatically clears chatYielding and drains VFS!
    await hostRelay.resumeDelivery();
    await hostNode.settle();
    await peerNode.settle();
    expect(bus.captured.some(f => (f.packet as { body?: { text?: string } })?.body?.text === 'Chat has strict priority over VFS')).toBe(true);
    expect(budget.stats(clock).chatYielding).toBe(false);
    (hostNode.peers as unknown as { tick: () => void }).tick();
    await hostNode.settle();
    const sentAfterDrain = bus.captured.filter(
      f => f.from === hostDev.id && isVfsPacketKind((f.packet as { kind?: unknown })?.kind),
    ).length - beforeCount;
    expect(sentAfterDrain).toBe(7);

    // Relay 429 rejection activates VfsRelayBudget exponential backoff.
    hostRelay.options.onRejected?.('env-429', 'rate_limited', 429);
    expect(budget.stats(clock).backoffRemainingMs).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // 4. ReceiveQuota Isolation ('vfs' & 'vfs-sync') + Chat Immunity + Recovery
  // ---------------------------------------------------------------------------

  test('ReceiveQuota drops abusive VFS floods without dropping chat and recovers after quiet window', async () => {
    // Unit-level bucket bounds check for 'vfs' and 'vfs-sync'.
    let unitClock = 0;
    const rq = new ReceiveQuota(() => unitClock);
    const m = crypto.randomUUID();
    for (let i = 0; i < VFS_QUOTA_BURST; i++) expect(rq.take(m, 'vfs')).toBe(true);
    expect(rq.take(m, 'vfs')).toBe(false);
    expect(rq.take(m, 'message')).toBe(true); // Chat unaffected.
    expect(rq.take(m, 'vfs-sync', VFS_SYNC_QUOTA_BURST)).toBe(true);
    expect(rq.take(m, 'vfs-sync', 1)).toBe(false);
    unitClock += 60_000;
    expect(rq.take(m, 'vfs', VFS_QUOTA_BURST)).toBe(true);
    expect(VFS_QUOTA_PER_MINUTE).toBe(60);
    expect(VFS_SYNC_QUOTA_PER_MINUTE).toBe(1024);

    // End-to-end BrowserPeers flood test: 40 live vfs-record packets flood Host, exceeding VFS_QUOTA_BURST (30).
    let clock = 50_000;
    const roomId = crypto.randomUUID();
    const hostDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const floodDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Flooder', role: 'agent' });
    const roster = await buildSignedRoster(roomId, hostDev, [hostDev, floodDev], { at: clock });

    const hostNode = await openNode({ roomId, device: hostDev, isHost: true, now: () => clock, pinnedHost: hostDev.id });
    const floodNode = await openNode({ roomId, device: floodDev, isHost: false, now: () => clock, pinnedHost: hostDev.id });
    activeNodes.push(hostNode, floodNode);

    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, floodDev], roster }));
    await floodNode.peers.update(buildStatus({ roomId, self: floodDev, owner: hostDev, devices: [hostDev, floodDev], roster }));

    // Bootstrap Epoch 1 on both nodes before starting the flood.
    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(roster);
    for (const pkt of epoch1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await floodNode.vfs!.acceptKeyEpoch(pkt, { roster });
      if (pkt.kind === 'vfs-key-wrap') await floodNode.vfs!.acceptKeyWrap(pkt, { roster });
    }

    const pair = makeChannelPair();
    attachDirectChannel(hostNode, floodDev.id, pair.a, clock);
    attachDirectChannel(floodNode, hostDev.id, pair.b, clock);
    await hostNode.settle();
    await floodNode.settle();

    // Generate 20 docs (= 60 vfs-record packets: treeOp + docOp + commit each) on floodNode.
    const floodPackets: VfsPacket[] = [];
    for (let i = 0; i < 20; i++) {
      const created = await floodNode.vfs!.createDoc({
        path: `flood-${i}.md`,
        content: `doc body ${i}`,
        requestId: crypto.randomUUID(),
      });
      floodPackets.push(...created.outbound);
    }
    expect(floodPackets.length).toBe(60);

    // Silence quota debug output during test and blast all 60 live vfs-record frames to Host.
    const origDebug = console.debug;
    console.debug = () => {};
    try {
      for (const pkt of floodPackets) {
        pair.a.onmessage?.({ data: JSON.stringify(pkt) });
      }
      await hostNode.settle();

      // Host MUST have dropped the excess past VFS_QUOTA_BURST (30 records = 10 complete docs).
      expect(hostNode.vfs!.listDocs().length).toBeLessThan(20);
      expect(hostNode.vfs!.listDocs().length).toBeLessThanOrEqual(10);

      // Immediately after exhausting 'vfs' quota, chat messages from the SAME member still pass with ZERO drops!
      for (let i = 0; i < 5; i++) {
        const body = {
          kind: 'message',
          roomId,
          id: crypto.randomUUID(),
          deviceId: floodDev.id,
          memberId: floodDev.memberId,
          text: `Chat survives VFS flood #${i}`,
          at: clock + i,
          visibility: 'room' as const,
          seq: i + 1,
        };
        const packet = { body, signature: await floodDev.sign(body) };
        pair.a.onmessage?.({ data: JSON.stringify(packet) });
      }
      await hostNode.settle();
      expect(hostNode.receivedMessages).toHaveLength(5);

      // Advance clock past QUOTA_QUIET_MS + quota refill -> tick() triggers QuotaDrops -> requestSync -> vfs-have recovery!
      clock += QUOTA_QUIET_MS + 1_000;
      (hostNode.peers as unknown as { tick: () => void }).tick();
      const expectedFrontier = await floodNode.vfs!.getFrontierHash();
      await waitForCondition(async () => (await hostNode.vfs!.getFrontierHash()) === expectedFrontier);
      expect(hostNode.vfs!.listDocs()).toHaveLength(20);
      expect(await hostNode.vfs!.getFrontierHash()).toBe(expectedFrontier);
    } finally {
      console.debug = origDebug;
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Genuine Pre-VFS Legacy Peer & VFS-Off BrowserPeers Interoperability
  // ---------------------------------------------------------------------------

  test('genuine pre-VFS legacy handler (zero VFS dispatch code) and VFS-off BrowserPeers safely ignore all vfs-* frames while delivering chat', async () => {
    const roomId = crypto.randomUUID();
    const relayUrl = 'wss://relay.example/api/relay/v1';
    const bus = new FakeRelayBus();

    const vfsDev = await createBrowserHostDevice({ roomId, memberId: crypto.randomUUID(), name: 'VfsNode', role: 'human' });
    const legacyDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'LegacyNode', role: 'human' });
    const preVfsDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'PreVfsLegacy', role: 'human' });
    const roster = await buildSignedRoster(roomId, vfsDev, [vfsDev, legacyDev, preVfsDev]);

    const vfsNode = await openNode({ roomId, device: vfsDev, isHost: true, withVfs: true, relayBus: bus, pinnedHost: vfsDev.id });
    const legacyNode = await openNode({ roomId, device: legacyDev, isHost: false, withVfs: false, relayBus: bus, pinnedHost: vfsDev.id });
    activeNodes.push(vfsNode, legacyNode);

    // Register a GENUINE pre-VFS legacy peer endpoint containing ZERO VFS packet recognition code!
    // Mirrors Meshrooms' exact pre-VFS packet decoder (only knows message/receipt/task/decision/reaction/retract/board/history).
    const preVfsChatTexts: string[] = [];
    const preVfsIgnored: unknown[] = [];
    const preVfsErrors: unknown[] = [];
    const handlePreVfsPacket = (packet: unknown): boolean => {
      if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return false;
      const obj = packet as Record<string, unknown>;
      // Pre-VFS kinds only: board, decisions, reactions, retractions, history, history-have, sync-request, file, activity.
      if (
        obj.kind === 'board'
        || obj.kind === 'decisions'
        || obj.kind === 'reactions'
        || obj.kind === 'retractions'
        || obj.kind === 'history'
        || obj.kind === 'history-have'
        || obj.kind === 'sync-request'
      ) {
        return true;
      }
      // Pre-VFS signed packets all carry `{ body: { kind, roomId, ... }, signature }` (vfs-* packets have NO `.body`).
      const b = obj.body as Record<string, unknown> | undefined;
      if (!b || typeof b !== 'object' || b.roomId !== roomId || typeof obj.signature !== 'string') {
        preVfsIgnored.push(obj.kind);
        return false;
      }
      if (b.kind === 'message' && typeof b.text === 'string') {
        preVfsChatTexts.push(b.text);
        return true;
      }
      preVfsIgnored.push(b.kind);
      return false;
    };

    const preVfsEndpoint = bus.createEndpoint(preVfsDev, {
      origin: 'https://relay.example',
      relayUrl,
      roomId,
      deviceId: preVfsDev.id,
      publicKey: preVfsDev.signPublicKey,
      session: 'sess-prevfs',
      sign: preVfsDev.sign,
      rosterVersion: () => roster.body.version,
      onEnvelope: async (envelope, meta) => {
        try {
          const decrypted = await decryptRelayEnvelope(envelope, {
            room: roomId,
            selfDeviceId: preVfsDev.id,
            selfEncPrivateKey: preVfsDev.encKeys.privateKey,
            selfEncVersion: 1,
            senderSignKey: vfsDev.signPublicKey,
          });
          handlePreVfsPacket(decrypted.packet);
          if (meta.cursor !== undefined) preVfsEndpoint.ackCursor(meta.cursor);
        } catch (err) {
          preVfsErrors.push(err);
        }
      },
    });
    preVfsEndpoint.start();

    expect(legacyNode.peers.vfs()).toBeUndefined();

    await vfsNode.peers.update(buildStatus({ roomId, self: vfsDev, owner: vfsDev, devices: [vfsDev, legacyDev, preVfsDev], roster, relayUrl }));
    await legacyNode.peers.update(buildStatus({ roomId, self: legacyDev, owner: vfsDev, devices: [vfsDev, legacyDev, preVfsDev], roster, relayUrl }));

    // 1. Send EVERY VFS packet kind over sealed E2E relay to BOTH pre-VFS legacy peer AND VFS-off BrowserPeers.
    const epoch1 = await vfsNode.vfs!.bootstrapEpoch1(roster);
    const doc = await vfsNode.vfs!.createDoc({ path: 'readme.md', content: 'hello legacy', requestId: crypto.randomUUID() });
    const have = await vfsNode.vfs!.buildHave();
    const ops: VfsPacket = {
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: vfsDev.id,
      records: doc.outbound,
      more: false,
    };
    const blockWant: VfsPacket = {
      kind: 'vfs-block-want',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: vfsDev.id,
      cids: ['a'.repeat(64)],
    };
    const allVfsPackets: VfsPacket[] = [...epoch1.packets, ...doc.outbound, have, ops, blockWant];

    vfsNode.peers.sendVfsPackets(allVfsPackets, [legacyDev.id, preVfsDev.id]);
    await vfsNode.settle();
    await legacyNode.settle();

    // Genuine pre-VFS legacy handler saw & safely dropped every unknown vfs-* kind with ZERO exceptions!
    expect(preVfsErrors).toEqual([]);
    expect(preVfsIgnored).toContain('vfs-key-epoch');
    expect(preVfsIgnored).toContain('vfs-key-wrap');
    expect(preVfsIgnored).toContain('vfs-record');
    expect(preVfsIgnored).toContain('vfs-have');
    expect(preVfsIgnored).toContain('vfs-ops');
    expect(preVfsIgnored).toContain('vfs-block-want');

    // Every relayed VFS envelope MUST have its inbox cursor acknowledged (never stalling relay sync!).
    const acked = bus.ackedByDevice.get(legacyDev.id) ?? [];
    expect(acked.length).toBeGreaterThanOrEqual(allVfsPackets.length);
    expect((bus.ackedByDevice.get(preVfsDev.id) ?? []).length).toBeGreaterThanOrEqual(allVfsPackets.length);

    // Chat over relay still arrives cleanly on BOTH pre-VFS legacy handler AND VFS-off BrowserPeers!
    await vfsNode.peers.send('Relay chat still works on legacy peer');
    await waitForCondition(
      () => legacyNode.receivedMessages.some(m => m.packet.body.text === 'Relay chat still works on legacy peer')
        && preVfsChatTexts.includes('Relay chat still works on legacy peer'),
    );

    // 2. Also send every VFS packet kind over WebRTC DataChannel to BOTH peers followed by WebRTC chat.
    const pair = makeChannelPair();
    attachDirectChannel(vfsNode, legacyDev.id, pair.a);
    attachDirectChannel(legacyNode, vfsDev.id, pair.b);
    for (const pkt of allVfsPackets) {
      const raw = JSON.stringify(pkt);
      pair.b.onmessage?.({ data: raw });
      handlePreVfsPacket(JSON.parse(raw));
    }
    const chatBody = {
      kind: 'message',
      roomId,
      id: crypto.randomUUID(),
      deviceId: vfsDev.id,
      memberId: vfsDev.memberId,
      text: 'WebRTC chat still works after vfs-* packets',
      at: Date.now(),
      visibility: 'room' as const,
      seq: 99,
    };
    const signedChat = { body: chatBody, signature: await vfsDev.sign(chatBody) };
    pair.b.onmessage?.({ data: JSON.stringify(signedChat) });
    handlePreVfsPacket(signedChat);
    await legacyNode.settle();

    expect(legacyNode.receivedMessages.some(m => m.packet.body.text === 'WebRTC chat still works after vfs-* packets')).toBe(true);
    expect(preVfsChatTexts).toContain('WebRTC chat still works after vfs-* packets');
    expect(legacyNode.errors).toEqual([]);
    expect(preVfsErrors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // 6. H1 Host-Signed Revocation Cutoffs & Historical Former Device Support
  // ---------------------------------------------------------------------------

  test('H1: BrowserPeers signer lookup + host-signed revocationCutoffs accept pre-revocation history, accept formerDevices, and reject post-revocation ops', async () => {
    const roomId = crypto.randomUUID();
    const hostDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const revokedDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Revoked', role: 'human' });
    const formerDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Departed', role: 'human' });
    const relayPeerDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'RelayPeer', role: 'human' });
    const newcomerDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Newcomer', role: 'human' });

    const rosterInitial = await buildSignedRoster(roomId, hostDev, [hostDev, revokedDev, formerDev, relayPeerDev], { version: 1 });
    const hostNode = await openNode({ roomId, device: hostDev, isHost: true, pinnedHost: hostDev.id });
    const revokedNode = await openNode({ roomId, device: revokedDev, isHost: false, pinnedHost: hostDev.id });
    const formerNode = await openNode({ roomId, device: formerDev, isHost: false, pinnedHost: hostDev.id });
    const newcomerNode = await openNode({ roomId, device: newcomerDev, isHost: false, pinnedHost: hostDev.id });
    activeNodes.push(hostNode, revokedNode, formerNode, newcomerNode);

    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(rosterInitial);
    for (const target of [revokedNode, formerNode]) {
      for (const pkt of epoch1.packets) {
        if (pkt.kind === 'vfs-key-epoch') await target.vfs!.acceptKeyEpoch(pkt, { roster: rosterInitial });
        if (pkt.kind === 'vfs-key-wrap') await target.vfs!.acceptKeyWrap(pkt, { roster: rosterInitial });
      }
    }

    // 1. Before revocation: `revokedNode` creates `pre-revocation.md` and syncs it to Host; `formerNode` creates `legacy-author.md`.
    const preRevokedDoc = await revokedNode.vfs!.createDoc({
      path: 'pre-revocation.md',
      content: 'Authentic work before revocation',
      requestId: crypto.randomUUID(),
    });
    const formerDoc = await formerNode.vfs!.createDoc({
      path: 'legacy-author.md',
      content: 'from departed',
      requestId: crypto.randomUUID(),
    });
    await hostNode.peers.update(buildStatus({
      roomId,
      self: hostDev,
      owner: hostDev,
      devices: [hostDev, revokedDev, formerDev, relayPeerDev],
      roster: rosterInitial,
    }));
    const initPair = makeChannelPair();
    attachDirectChannel(hostNode, relayPeerDev.id, initPair.a);
    initPair.a.onmessage?.({
      data: JSON.stringify({
        kind: 'vfs-ops',
        v: VFS_PROTOCOL_VERSION,
        roomId,
        deviceId: relayPeerDev.id,
        records: preRevokedDoc.outbound,
        more: false,
      } satisfies VfsPacket),
    });
    await waitForCondition(() => hostNode.vfs!.listDocs().some(d => d.path === 'pre-revocation.md'));

    // 2. Roster v2 revokes `revokedDev` (revoked: true), retires `formerDev` (revoked: false), admits `newcomerDev`,
    //    and Host rotates to Epoch 2 with host-signed `revocationCutoffs`!
    const rosterV2 = await buildSignedRoster(roomId, hostDev, [hostDev, relayPeerDev, newcomerDev], {
      previous: rosterInitial,
      removed: [
        // Each removal names the member it removed, signed with the roster: a former device no kept roster lists signs
        // for that member only (the service's former-device record gives only its key).
        { id: revokedDev.id, at: 20_000, revoked: true, memberId: revokedDev.memberId, person: true },
        { id: formerDev.id, at: 20_000, revoked: false, memberId: formerDev.memberId, person: true },
      ],
    });
    const rot2 = await hostNode.vfs!.rotateEpoch(rosterV2);
    expect(rot2.record.header.body.revocationCutoffs?.[revokedDev.id]?.seq).toBe(3);

    // 3. AFTER revocation: rogue `revokedNode` still mints a post-revocation doc under Epoch 1 (seq 4..6)!
    const postRevokedRogueDoc = await revokedNode.vfs!.createDoc({
      path: 'post-revocation-rogue.md',
      content: 'ROGUE post-revocation injection',
      requestId: crypto.randomUUID(),
    });

    // 4. Newcomer joins at Epoch 2 with full key grant (Epochs 1 + 2) and rosterV2 + formerDevices.
    const newcomerEntry = rosterV2.body.devices.find(d => d.id === newcomerDev.id)!;
    const grants = await hostNode.vfs!.createKeyGrantPackets(newcomerEntry, rosterV2);
    for (const pkt of grants) {
      await newcomerNode.vfs!.acceptKeyGrant(pkt, { roster: rosterV2 });
    }
    const formerDevices = [
      { id: revokedDev.id, publicKey: revokedDev.signPublicKey, memberId: revokedDev.memberId, retiredAt: 20_000, revoked: true as const },
      { id: formerDev.id, publicKey: formerDev.signPublicKey, memberId: formerDev.memberId, retiredAt: 20_000 },
    ];
    await hostNode.peers.update(buildStatus({
      roomId,
      self: hostDev,
      owner: hostDev,
      devices: [hostDev, relayPeerDev, newcomerDev],
      roster: rosterV2,
      formerDevices,
    }));
    await newcomerNode.peers.update(buildStatus({
      roomId,
      self: newcomerDev,
      owner: hostDev,
      devices: [hostDev, relayPeerDev, newcomerDev],
      roster: rosterV2,
      formerDevices,
    }));

    const newcomerPair = makeChannelPair();
    attachDirectChannel(newcomerNode, relayPeerDev.id, newcomerPair.a);

    // RelayPeer forwards pre-revocation, post-revocation rogue, AND non-revoked former records to Newcomer & Host!
    const batchForNewcomer: VfsPacket = {
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: relayPeerDev.id,
      records: [...preRevokedDoc.outbound, ...postRevokedRogueDoc.outbound, ...formerDoc.outbound],
      more: false,
    };
    const batchForHost: VfsPacket = {
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: relayPeerDev.id,
      records: [...postRevokedRogueDoc.outbound, ...formerDoc.outbound],
      more: false,
    };
    newcomerPair.a.onmessage?.({ data: JSON.stringify(batchForNewcomer) });
    initPair.a.onmessage?.({ data: JSON.stringify(batchForHost) });
    await newcomerNode.settle();
    await hostNode.settle();

    // Newcomer & Host MUST accept BOTH pre-revocation & non-revoked former docs, reject post-revocation rogue doc, and converge!
    expect(newcomerNode.vfs!.listDocs().map(d => d.path)).toEqual(['legacy-author.md', 'pre-revocation.md']);
    expect(hostNode.vfs!.listDocs().map(d => d.path)).toEqual(['legacy-author.md', 'pre-revocation.md']);
    expect(newcomerNode.vfs!.readDoc('pre-revocation.md').text).toBe('Authentic work before revocation');
    expect(newcomerNode.vfs!.readDoc('legacy-author.md').text).toBe('from departed');
    expect(await newcomerNode.vfs!.getFrontierHash()).toBe(await hostNode.vfs!.getFrontierHash());
    expect(hostNode.errors).toEqual([]);
    expect(newcomerNode.errors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // 7. B1 Out-of-Transaction `vfs-have` Flood Isolation & M1 Paused Relay Recovery
  // ---------------------------------------------------------------------------

  test('B1 + M1: vfs-have flood never stalls chat or fills 64-slot gate, and paused relay-only peer recovers after bounded cooldown', async () => {
    let clock = 200_000;
    const roomId = crypto.randomUUID();
    const relayUrl = 'wss://relay.example/api/relay/v1';
    const bus = new FakeRelayBus();

    const hostDev = await createBrowserHostDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const floodDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Flooder', role: 'agent' });
    const relayPeerDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'RelayOnly', role: 'human' });
    const roster = await buildSignedRoster(roomId, hostDev, [hostDev, floodDev, relayPeerDev], { at: clock });

    const tracker = new VfsSyncTracker({
      roundTimeoutMs: 5_000,
      maxTimeouts: 6,
      now: () => clock,
    });
    const hostNode = await openNode({
      roomId,
      device: hostDev,
      isHost: true,
      relayBus: bus,
      vfsSyncTracker: tracker,
      now: () => clock,
      pinnedHost: hostDev.id,
    });
    const relayPeerNode = await openNode({
      roomId,
      device: relayPeerDev,
      isHost: false,
      relayBus: bus,
      now: () => clock,
      pinnedHost: hostDev.id,
    });
    activeNodes.push(hostNode, relayPeerNode);

    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, floodDev, relayPeerDev], roster, relayUrl }));
    await relayPeerNode.peers.update(buildStatus({ roomId, self: relayPeerDev, owner: hostDev, devices: [hostDev, floodDev, relayPeerDev], roster, relayUrl }));
    await hostNode.settle();
    await relayPeerNode.settle();

    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(roster);
    for (const pkt of epoch1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await relayPeerNode.vfs!.acceptKeyEpoch(pkt, { roster });
      if (pkt.kind === 'vfs-key-wrap') await relayPeerNode.vfs!.acceptKeyWrap(pkt, { roster });
    }
    await hostNode.vfs!.createDoc({ path: 'sync-target.md', content: 'Must sync after pause!', requestId: crypto.randomUUID() });

    // B1: Blast 90 rapid `vfs-have` probes (> 64-slot IncomingGate!) alongside 5 chat messages on WebRTC.
    const pair = makeChannelPair();
    attachDirectChannel(hostNode, floodDev.id, pair.a, clock);
    const floodHave: VfsPacket = {
      kind: 'vfs-have',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: floodDev.id,
      frontierHash: '0'.repeat(64),
      latestEpoch: 1,
      heads: {},
    };
    const origDebug = console.debug;
    console.debug = () => {};
    try {
      for (let i = 0; i < 90; i++) {
        pair.a.onmessage?.({ data: JSON.stringify(floodHave) });
      }
      for (let i = 0; i < 5; i++) {
        const body = {
          kind: 'message',
          roomId,
          id: crypto.randomUUID(),
          deviceId: floodDev.id,
          memberId: floodDev.memberId,
          text: `Chat survives vfs-have flood #${i}`,
          at: clock + i,
          visibility: 'room' as const,
          seq: i + 1,
        };
        pair.a.onmessage?.({ data: JSON.stringify({ body, signature: await floodDev.sign(body) }) });
      }
      await hostNode.settle();
      // Zero chat drops despite 90 simultaneous vfs-have probes (> 64-slot gate)!
      expect(hostNode.receivedMessages.filter(m => m.packet.body.text.startsWith('Chat survives vfs-have flood'))).toHaveLength(5);
    } finally {
      console.debug = origDebug;
    }

    // M1: Drive `relayPeerDev` into `paused` (`nextRetryAt = Infinity`) via 6 consecutive round timeouts!
    const peerEp = relayPeerNode.getRelayEndpoint()!;
    peerEp.stop(); // temporarily unreachable on relay so probes time out
    const frontier = await hostNode.vfs!.getFrontierHash();
    for (let attempt = 0; attempt < 6; attempt++) {
      tracker.markHaveSent(relayPeerDev.id, frontier, clock);
      clock += 6_000;
      tracker.collectTimeouts(clock);
    }
    const pausedState = tracker.getPeerState(relayPeerDev.id);
    expect(pausedState?.paused).toBe(true);
    expect(pausedState?.nextRetryAt).toBe(Infinity);

    // Relay peer comes back online; first tick schedules bounded cooldown (30s..120s), then advancing past cooldown recovers sync!
    peerEp.start();
    (hostNode.peers as unknown as { tick: () => void }).tick();
    clock += 45_000;
    (hostNode.peers as unknown as { tick: () => void }).tick();
    await waitForCondition(
      () => relayPeerNode.vfs!.listDocs().some(d => d.path === 'sync-target.md')
        && relayPeerNode.vfs!.readDoc('sync-target.md').text === 'Must sync after pause!',
    );
    expect(relayPeerNode.vfs!.readDoc('sync-target.md').text).toBe('Must sync after pause!');
    expect(hostNode.errors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // 8. Round-2 Transport Integration (R2-B1 lamport-1e9 page + R2-B4 deferred delete before create)
  // ---------------------------------------------------------------------------

  test('R2-B1 + R2-B4: WebRTC transport rejects unsolicited lamport=1e9 vfs-ops page and buffers out-of-order delete before create cleanly', async () => {
    const roomId = crypto.randomUUID();
    const hostDev = await createBrowserHostDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const peerDev = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Peer', role: 'human' });
    const roster = await buildSignedRoster(roomId, hostDev, [hostDev, peerDev]);

    const hostNode = await openNode({ roomId, device: hostDev, isHost: true, pinnedHost: hostDev.id });
    const peerNode = await openNode({ roomId, device: peerDev, isHost: false, pinnedHost: hostDev.id });
    activeNodes.push(hostNode, peerNode);

    await hostNode.peers.update(buildStatus({ roomId, self: hostDev, owner: hostDev, devices: [hostDev, peerDev], roster }));
    await peerNode.peers.update(buildStatus({ roomId, self: peerDev, owner: hostDev, devices: [hostDev, peerDev], roster }));

    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(roster);
    for (const pkt of epoch1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await peerNode.vfs!.acceptKeyEpoch(pkt, { roster });
      if (pkt.kind === 'vfs-key-wrap') await peerNode.vfs!.acceptKeyWrap(pkt, { roster });
    }

    const pair = makeChannelPair();
    attachDirectChannel(hostNode, peerDev.id, pair.a);
    attachDirectChannel(peerNode, hostDev.id, pair.b);
    await hostNode.settle();
    await peerNode.settle();

    // R2-B1: Peer injects an unsolicited `vfs-ops` page with `lamport = 1e9` over WebRTC -> Host rejects & keeps writing!
    const rk = hostNode.vfs!.keyring.getKey(1)!;
    const bombOpId = crypto.randomUUID().toLowerCase();
    const bombNodeId = await deriveCreatorBoundNodeId(roomId, peerDev.memberId, bombOpId);
    const bombTree: VfsTreeOpBody = {
      v: 1,
      kind: 'vfs-tree-op',
      roomId,
      nodeId: bombNodeId,
      opId: bombOpId,
      deviceId: peerDev.id,
      memberId: peerDev.memberId,
      epoch: 1,
      seq: 1,
      lamport: VFS_MAX_LAMPORT,
      at: Date.now(),
      visibility: 'room',
      parents: [],
      action: { t: 'create', nodeKind: 'doc', parentId: VFS_ROOT_DIR_ID, path: 'bomb.md', mime: 'text/plain' },
    };
    const sealedBomb = await sealSignedVfsOp({ body: bombTree, objKind: VfsObjKind.TreeOp, roomKey: rk, sign: peerDev.sign });
    const bombRecord: VfsRecordPacket = {
      kind: 'vfs-record',
      v: 1,
      roomId,
      epoch: 1,
      objKind: VfsObjKind.TreeOp,
      nodeId: bombNodeId,
      deviceId: peerDev.id,
      seq: 1,
      opId: bombOpId,
      cid: sealedBomb.cid,
      env: Buffer.from(sealedBomb.envelope.bytes).toString('base64'),
    };
    const bombOps: VfsOpsPacket = {
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: peerDev.id,
      records: [bombRecord],
      more: false,
    };
    pair.a.onmessage?.({ data: JSON.stringify(bombOps) });
    await hostNode.settle();

    expect(hostNode.vfs!.listDocs()).toEqual([]);
    expect((hostNode.vfs as unknown as { lamport: number }).lamport).toBeLessThan(100);

    // Host still creates & syncs a healthy document cleanly!
    const healthy = await hostNode.vfs!.createDoc({
      path: 'healthy.md',
      content: 'Unfrozen room!',
      requestId: crypto.randomUUID(),
    });
    hostNode.peers.sendVfsPackets(healthy.outbound);
    await waitForCondition(
      () => peerNode.vfs!.listDocs().some(d => d.path === 'healthy.md')
        && peerNode.vfs!.readDoc('healthy.md').text === 'Unfrozen room!',
    );

    // R2-B4: Deliver a `delete` TreeOp over WebRTC BEFORE its `create` TreeOp arrives -> buffers & drains on `create`!
    const doc2 = await hostNode.vfs!.createDoc({
      path: 'ooo-del.md',
      content: 'Temporary',
      requestId: crypto.randomUUID(),
    });
    const del2 = await hostNode.vfs!.deleteDoc({
      nodeIdOrPath: doc2.nodeId,
      requestId: crypto.randomUUID(),
      actorRole: 'human',
    });
    // Send ONLY delete records first!
    peerNode.peers.sendVfsPackets([]); // keep channel warm
    for (const pkt of del2.outbound) {
      pair.b.onmessage?.({ data: JSON.stringify(pkt) });
    }
    await peerNode.settle();
    expect(peerNode.vfs!.listDocs({ includeDeleted: true }).some(d => d.nodeId === doc2.nodeId)).toBe(false);

    // Now send `create` records -> buffered delete drains and soft-deletes `ooo-del.md`!
    for (const pkt of doc2.outbound) {
      pair.b.onmessage?.({ data: JSON.stringify(pkt) });
    }
    await waitForCondition(() => peerNode.vfs!.listDocs({ includeDeleted: true }).some(d => d.nodeId === doc2.nodeId && d.deleted));
    await peerNode.settle();
    expect(peerNode.vfs!.readDoc(doc2.nodeId).deleted).toBe(true);
    expect(await peerNode.vfs!.getFrontierHash()).toBe(await hostNode.vfs!.getFrontierHash());
    expect(hostNode.errors).toEqual([]);
    expect(peerNode.errors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // 9. Real-World Bug Repro: Non-Host Agent Epoch Key Delivery & 34-File Burst Catch-Up
  // ---------------------------------------------------------------------------

  test('non-host agent recovers from activeEpoch: 0 via on-demand human vfs-key-grant (historyForNewcomers: false) and converges after 34-file burst upload', async () => {
    let clock = 100_000;
    const roomId = crypto.randomUUID();
    const hostHuman = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'HostHuman', role: 'human' });
    const hostAgent = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'HostAgent', role: 'agent' });
    const guestHuman = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'GuestHuman', role: 'human' });
    const guestAgent = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'GuestAgent', role: 'agent' });

    // 1. HostHuman & HostAgent start the room and bootstrap Epoch 1 BEFORE GuestHuman & GuestAgent join.
    const rosterV1 = await buildSignedRoster(roomId, hostHuman, [hostHuman, hostAgent], { version: 1, at: clock });
    const hostNode = await openNode({ roomId, device: hostHuman, isHost: true, now: () => clock, pinnedHost: hostHuman.id });
    const hostAgentNode = await openNode({ roomId, device: hostAgent, isHost: false, now: () => clock, pinnedHost: hostHuman.id });
    const guestHumanNode = await openNode({ roomId, device: guestHuman, isHost: false, now: () => clock, pinnedHost: hostHuman.id });
    const guestAgentNode = await openNode({ roomId, device: guestAgent, isHost: false, now: () => clock, pinnedHost: hostHuman.id });
    activeNodes.push(hostNode, hostAgentNode, guestHumanNode, guestAgentNode);

    const epoch1 = await hostNode.vfs!.bootstrapEpoch1(rosterV1);
    for (const pkt of epoch1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await hostAgentNode.vfs!.acceptKeyEpoch(pkt, { roster: rosterV1 });
      if (pkt.kind === 'vfs-key-wrap') await hostAgentNode.vfs!.acceptKeyWrap(pkt, { roster: rosterV1 });
    }
    expect(hostAgentNode.vfs!.keyring.activeEpoch).toBe(1);

    // 2. GuestHuman (admitted human) & GuestAgent (operated by GuestHuman) join in rosterV2 with `historyForNewcomers: false`.
    const rosterV2 = await buildSignedRoster(roomId, hostHuman, [hostHuman, hostAgent, guestHuman, guestAgent], {
      version: 2,
      previous: rosterV1,
      at: clock + 100,
    });
    const statusFor = (self: TestDevice): RoomStatus => ({
      ...buildStatus({ roomId, self, owner: hostHuman, devices: [hostHuman, hostAgent, guestHuman, guestAgent], roster: rosterV2 }),
      settings: {
        floor: 'people-and-agents',
        agentAssignmentsWake: true,
        historyForNewcomers: false,
        guestAgentApproval: false,
        hostApprovesDevices: false,
      },
    });
    await hostNode.peers.update(statusFor(hostHuman));
    await hostAgentNode.peers.update(statusFor(hostAgent));
    await guestHumanNode.peers.update(statusFor(guestHuman));
    await guestAgentNode.peers.update(statusFor(guestAgent));

    // GuestHuman receives Epoch 1 via delegated grant (so GuestHuman has ZERO broadcast `epochBundles`!).
    const guestHumanEntry = rosterV2.body.devices.find(d => d.id === guestHuman.id)!;
    const guestHumanGrants = await hostNode.vfs!.createKeyGrantPackets(guestHumanEntry, rosterV2);
    for (const g of guestHumanGrants) await guestHumanNode.vfs!.acceptKeyGrant(g, { roster: rosterV2 });
    expect(guestHumanNode.vfs!.keyring.activeEpoch).toBe(1);

    // Simulate HostHuman's proactive grant to GuestAgent having been lost in transit (HostHuman already marked GuestAgent granted).
    await hostNode.vfs!.confirmKeyGrantSent(guestAgent.id, 1, 1);
    expect(hostNode.vfs!.keyring.needsKeyGrant(guestAgent.id, 1, 1)).toBe(false);
    expect(guestAgentNode.vfs!.keyring.activeEpoch).toBe(0);

    // Connect WebRTC channels: GuestAgent <-> HostAgent, GuestAgent <-> GuestHuman (HostHuman is NOT directly connected to GuestAgent!).
    const chGuestAgentHostAgent = makeChannelPair();
    attachDirectChannel(guestAgentNode, hostAgent.id, chGuestAgentHostAgent.a, clock);
    attachDirectChannel(hostAgentNode, guestAgent.id, chGuestAgentHostAgent.b, clock);

    const chGuestAgentGuestHuman = makeChannelPair();
    attachDirectChannel(guestAgentNode, guestHuman.id, chGuestAgentGuestHuman.a, clock);
    attachDirectChannel(guestHumanNode, guestAgent.id, chGuestAgentGuestHuman.b, clock);

    await guestAgentNode.settle();
    await hostAgentNode.settle();
    await guestHumanNode.settle();

    // 3. HostAgent uploads 34 small source files sequentially (102 vfs-record packets, > VFS_QUOTA_BURST=30).
    const burstPackets: VfsPacket[] = [];
    for (let i = 0; i < 34; i++) {
      const created = await hostAgentNode.vfs!.createDoc({
        path: `src/file-${String(i).padStart(2, '0')}.ts`,
        content: `export const file${i} = ${JSON.stringify('x'.repeat(200 + i * 20))};\n`,
        requestId: crypto.randomUUID(),
      });
      burstPackets.push(...created.outbound);
    }
    expect(burstPackets.length).toBe(102);

    const origDebug = console.debug;
    console.debug = () => {};
    try {
      // Blast all 102 live vfs-record frames to GuestAgent (tripping 'vfs' receive quota AND hitting VFS_EPOCH_UNKNOWN).
      hostAgentNode.peers.sendVfsPackets(burstPackets, [guestAgent.id]);

      // Advance clock across quiet/retry windows and pump ticks so GuestAgent receives Epoch 1 from GuestHuman
      // AND catches up ALL 34 files from HostAgent automatically!
      const expectedFrontier = await hostAgentNode.vfs!.getFrontierHash();
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (
          guestAgentNode.vfs!.keyring.activeEpoch === 1
          && (await guestAgentNode.vfs!.getFrontierHash()) === expectedFrontier
        ) {
          break;
        }
        clock += QUOTA_QUIET_MS + 1_000;
        (guestAgentNode.peers as unknown as { tick: () => void }).tick();
        (hostAgentNode.peers as unknown as { tick: () => void }).tick();
        (guestHumanNode.peers as unknown as { tick: () => void }).tick();
        await Bun.sleep(15);
      }

      expect(guestAgentNode.vfs!.keyring.activeEpoch).toBe(1);
      expect(guestAgentNode.vfs!.listDocs()).toHaveLength(34);
      expect(await guestAgentNode.vfs!.getFrontierHash()).toBe(expectedFrontier);
    } finally {
      console.debug = origDebug;
    }
  });

  test('vfs-key-grant is never starved or dropped when sender member exhausts vfs data receive quota', async () => {
    let clock = 200_000;
    const roomId = crypto.randomUUID();
    const host = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const newcomer = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Newcomer', role: 'agent' });
    const rosterV1 = await buildSignedRoster(roomId, host, [host], { version: 1, at: clock });
    const rosterV2 = await buildSignedRoster(roomId, host, [host, newcomer], { version: 2, previous: rosterV1, at: clock + 10 });

    const hostNode = await openNode({ roomId, device: host, isHost: true, now: () => clock, pinnedHost: host.id });
    const newcomerNode = await openNode({ roomId, device: newcomer, isHost: false, now: () => clock, pinnedHost: host.id });
    activeNodes.push(hostNode, newcomerNode);

    await hostNode.vfs!.bootstrapEpoch1(rosterV1);
    await hostNode.peers.update(buildStatus({ roomId, self: host, owner: host, devices: [host, newcomer], roster: rosterV2 }));
    await newcomerNode.peers.update(buildStatus({ roomId, self: newcomer, owner: host, devices: [host, newcomer], roster: rosterV2 }));

    const pair = makeChannelPair();
    attachDirectChannel(hostNode, newcomer.id, pair.a, clock);
    attachDirectChannel(newcomerNode, host.id, pair.b, clock);
    await hostNode.settle();
    await newcomerNode.settle();

    // Generate 15 docs (= 45 vfs-record packets > VFS_QUOTA_BURST = 30) on Host, PLUS a vfs-key-grant for Newcomer.
    const dataBurst: VfsPacket[] = [];
    for (let i = 0; i < 15; i++) {
      const res = await hostNode.vfs!.createDoc({
        path: `doc-${i}.md`,
        content: `hello ${i}`,
        requestId: crypto.randomUUID(),
      });
      dataBurst.push(...res.outbound);
    }
    const newcomerEntry = rosterV2.body.devices.find(d => d.id === newcomer.id)!;
    const grants = await hostNode.vfs!.createKeyGrantPackets(newcomerEntry, rosterV2);
    expect(grants.length).toBeGreaterThanOrEqual(1);

    const origDebug = console.debug;
    console.debug = () => {};
    try {
      // Exhaust Newcomer's 'vfs' receive quota from Host with 45 vfs-record frames FIRST,
      // then IMMEDIATELY deliver the vfs-key-grant from the SAME member!
      for (const pkt of dataBurst) {
        pair.b.onmessage?.({ data: JSON.stringify(pkt) });
      }
      for (const grant of grants) {
        pair.b.onmessage?.({ data: JSON.stringify(grant) });
      }
      await newcomerNode.settle();

      // Key grant MUST NOT be dropped by the exhausted 'vfs' data bucket!
      expect(newcomerNode.vfs!.keyring.activeEpoch).toBe(1);
    } finally {
      console.debug = origDebug;
    }
  });

  test('relay control queue prioritizes vfs-key-grant ahead of queued vfs-record bursts without eviction', async () => {
    let clock = 300_000;
    const roomId = crypto.randomUUID();
    const relayUrl = 'wss://relay.example/api/relay/v1';
    const bus = new FakeRelayBus();

    const host = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const newcomer = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Newcomer', role: 'agent' });
    const rosterV1 = await buildSignedRoster(roomId, host, [host], { version: 1, at: clock });
    const rosterV2 = await buildSignedRoster(roomId, host, [host, newcomer], { version: 2, previous: rosterV1, at: clock + 10 });

    // Tight relay ops budget (2 ops frames/min) so a burst immediately fills vfsRelayQueue.
    const tightBudget = new VfsRelayBudget({
      maxFramesPerMin: 2,
      maxOpsFramesPerMin: 2,
      now: () => clock,
    });
    const hostNode = await openNode({
      roomId,
      device: host,
      isHost: true,
      relayBus: bus,
      vfsRelayBudget: tightBudget,
      now: () => clock,
      pinnedHost: host.id,
    });
    const newcomerNode = await openNode({
      roomId,
      device: newcomer,
      isHost: false,
      relayBus: bus,
      now: () => clock,
      pinnedHost: host.id,
    });
    activeNodes.push(hostNode, newcomerNode);

    await hostNode.vfs!.bootstrapEpoch1(rosterV1);
    await hostNode.peers.update(buildStatus({ roomId, self: host, owner: host, devices: [host, newcomer], roster: rosterV2, relayUrl }));
    await newcomerNode.peers.update(buildStatus({ roomId, self: newcomer, owner: host, devices: [host, newcomer], roster: rosterV2, relayUrl }));
    await hostNode.settle();
    await newcomerNode.settle();

    // Queue 150 vfs-record frames (> VFS_RELAY_QUEUE_MAX = 128) so the data queue overflows and exhausts the 2/min budget,
    // THEN enqueue a vfs-key-grant to Newcomer.
    const records: VfsPacket[] = [];
    for (let i = 0; i < 50; i++) {
      const res = await hostNode.vfs!.createDoc({
        path: `q/doc-${i}.md`,
        content: `body ${i}`,
        requestId: crypto.randomUUID(),
      });
      records.push(...res.outbound);
    }
    expect(records.length).toBe(150);

    const newcomerEntry = rosterV2.body.devices.find(d => d.id === newcomer.id)!;
    const grants = await hostNode.vfs!.createKeyGrantPackets(newcomerEntry, rosterV2);
    expect(grants.length).toBe(1);

    hostNode.peers.sendVfsPackets(records, [newcomer.id]);
    hostNode.peers.sendVfsPackets(grants, [newcomer.id]);
    // Wait for the initial 2 budget-admitted relay frames to finish async WebCrypto sealing on the bus.
    await waitForCondition(() => bus.captured.filter(f => f.from === host.id).length >= 2);
    await hostNode.settle();

    // Advance 61s so the next 2 relay ops frames drain: the vfs-key-grant MUST drain FIRST ahead of the 128 queued vfs-records!
    clock += 61_000;
    const capturedBefore = bus.captured.length;
    (hostNode.peers as unknown as { tick: () => void }).tick();
    await waitForCondition(() => bus.captured.length > capturedBefore);

    const drainedKinds = bus.captured
      .slice(capturedBefore)
      .filter(f => f.from === host.id)
      .map(f => (f.packet as { kind?: string }).kind);
    expect(drainedKinds[0]).toBe('vfs-key-grant');
    await waitForCondition(() => newcomerNode.vfs!.keyring.activeEpoch === 1);
  });

  test('B1 + S1 + S2 hardening: forged latestEpoch causes bounded probing, repeated grant requests reuse cache without redundant storage writes, and vfs-have floods never evict queued key grants', async () => {
    let clock = 400_000;
    const roomId = crypto.randomUUID();
    const relayUrl = 'wss://relay.example/api/relay/v1';
    const bus = new FakeRelayBus();

    const host = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Host', role: 'human' });
    const human2 = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Human2', role: 'human' });
    const agent = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Agent', role: 'agent' });
    const others = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        createTestDevice({ roomId, memberId: crypto.randomUUID(), name: `Peer${i}`, role: 'human' })),
    );
    const all = [host, human2, agent, ...others];
    const roster = await buildSignedRoster(roomId, host, all, { version: 1, at: clock });

    const hostNode = await openNode({
      roomId,
      device: host,
      isHost: true,
      relayBus: bus,
      vfsRelayBudget: new VfsRelayBudget({ maxFramesPerMin: 1, maxOpsFramesPerMin: 1, now: () => clock }),
      now: () => clock,
      pinnedHost: host.id,
    });
    const agentNode = await openNode({
      roomId,
      device: agent,
      isHost: false,
      now: () => clock,
      pinnedHost: host.id,
    });
    activeNodes.push(hostNode, agentNode);

    const ep1 = await hostNode.vfs!.bootstrapEpoch1(roster);
    for (const pkt of ep1.packets) {
      if (pkt.kind === 'vfs-key-epoch') await agentNode.vfs!.acceptKeyEpoch(pkt, { roster });
      if (pkt.kind === 'vfs-key-wrap') await agentNode.vfs!.acceptKeyWrap(pkt, { roster });
    }
    expect(agentNode.vfs!.keyring.activeEpoch).toBe(1);
    expect(agentNode.vfs!.highestObservedEpoch).toBe(1);

    await hostNode.peers.update(buildStatus({ roomId, self: host, owner: host, devices: all, roster, relayUrl }));
    await agentNode.peers.update(buildStatus({ roomId, self: agent, owner: host, devices: all, roster }));
    await waitForCondition(() => (hostNode.peers as unknown as { relayClient?: { isConnected(): boolean } }).relayClient?.isConnected() === true);

    // --- B1: Forged unsigned vfs-have(latestEpoch: 4_294_967_295) MUST NOT poison highestObservedEpoch or cause a probe loop ---
    const chHost = makeChannelPair();
    attachDirectChannel(agentNode, host.id, chHost.a, clock);
    const chHuman2 = makeChannelPair();
    attachDirectChannel(agentNode, human2.id, chHuman2.a, clock);
    await agentNode.settle();

    const agentInternals = agentNode.peers as unknown as {
      serveVfsHave(peerId: string, have: unknown, peer?: unknown, fromRelay?: boolean): Promise<boolean>;
      sendVfsKeyProbe(peerId: string): Promise<boolean>;
      flushVfsSync(): void;
    };
    let keyProbes = 0;
    const origKeyProbe = agentInternals.sendVfsKeyProbe.bind(agentNode.peers);
    agentInternals.sendVfsKeyProbe = async (peerId: string) => {
      keyProbes++;
      return origKeyProbe(peerId);
    };

    const frontier = await agentNode.vfs!.getFrontierHash();
    await agentInternals.serveVfsHave(human2.id, {
      kind: 'vfs-have',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: human2.id,
      frontierHash: frontier,
      latestEpoch: 4_294_967_295,
      heads: {},
    }, undefined, false);

    // Durable highestObservedEpoch MUST stay 1 (host-authenticated only!), and 10 simulated minutes of ticks send 0 further probes.
    expect(agentNode.vfs!.highestObservedEpoch).toBe(1);
    expect(agentNode.vfs!.epochState).toBe('ready');
    expect(keyProbes).toBeLessThanOrEqual(1);
    const probesAfterHint = keyProbes;
    for (let m = 0; m < 60; m++) {
      clock += 10_000;
      agentInternals.flushVfsSync();
    }
    expect(keyProbes - probesAfterHint).toBe(0);

    // --- S1: Repeated latestEpoch: 0 probes reuse cached grant and persist confirmKeyGrantSent at most once ---
    const hostInternals = hostNode.peers as unknown as {
      serveVfsHave(peerId: string, have: unknown, peer?: unknown, fromRelay?: boolean): Promise<boolean>;
      sendVfsPacketsToPeer(peerId: string, packets: readonly VfsPacket[]): boolean;
      vfsRelayControlQueue: Array<{ packet: VfsPacket }>;
    };
    let confirmCalls = 0;
    const origConfirm = hostNode.vfs!.confirmKeyGrantSent.bind(hostNode.vfs!);
    hostNode.vfs!.confirmKeyGrantSent = async (...args: Parameters<typeof origConfirm>) => {
      confirmCalls++;
      return origConfirm(...args);
    };
    // Clear grantedDevices entry so the first on-demand grant needs confirmation, then repeat 20 times.
    const hostRosterV2 = await buildSignedRoster(roomId, host, all, { version: 2, previous: roster, at: clock + 10 });
    await hostNode.vfs!.rotateEpoch(hostRosterV2);
    // The host's own device sees each version in turn (one it skipped would need catching up from the service).
    await hostNode.peers.update(buildStatus({ roomId, self: host, owner: host, devices: all, roster: hostRosterV2, relayUrl }));
    // Simulate a newcomer not yet marked granted for epoch 2 by adding a fresh device in roster v3.
    const newcomer = await createTestDevice({ roomId, memberId: crypto.randomUUID(), name: 'Newcomer', role: 'agent' });
    const allWithNew = [...all, newcomer];
    const hostRosterV3 = await buildSignedRoster(roomId, host, allWithNew, { version: 3, previous: hostRosterV2, at: clock + 20 });
    await hostNode.peers.update(buildStatus({ roomId, self: host, owner: host, devices: allWithNew, roster: hostRosterV3, relayUrl }));

    const origSendToPeer = hostInternals.sendVfsPacketsToPeer.bind(hostNode.peers);
    const sentGrants: VfsPacket[] = [];
    hostInternals.sendVfsPacketsToPeer = (to, packets) => {
      for (const p of packets) if (p.kind === 'vfs-key-grant') sentGrants.push(p);
      return true;
    };
    for (let i = 0; i < 10; i++) {
      await hostInternals.serveVfsHave(newcomer.id, {
        kind: 'vfs-have',
        v: VFS_PROTOCOL_VERSION,
        roomId,
        deviceId: newcomer.id,
        frontierHash: '0'.repeat(64),
        latestEpoch: 0,
        heads: {},
      }, undefined, true);
      clock += 2_000;
    }
    expect(sentGrants.length).toBeGreaterThanOrEqual(2);
    // Repeated grant packets within TTL are identical cached instances (no re-minting) and confirmKeyGrantSent fires ONLY once!
    expect(sentGrants[0]).toBe(sentGrants[1]);
    expect(confirmCalls).toBe(1);

    // --- S2: 128+ vfs-have probes coalesce per target and NEVER evict a queued vfs-key-grant ---
    hostInternals.sendVfsPacketsToPeer = origSendToPeer;
    const grants = await hostNode.vfs!.createKeyGrantPackets(hostRosterV3.body.devices.find(d => d.id === newcomer.id)!, hostRosterV3);
    const mkHave = (): VfsPacket => ({
      kind: 'vfs-have',
      v: VFS_PROTOCOL_VERSION,
      roomId,
      deviceId: host.id,
      frontierHash: 'a'.repeat(64),
      latestEpoch: 2,
      heads: {},
    });
    // Exhaust the 1/min relay budget, then queue the grant, then flood 128 vfs-have probes across 4 peers.
    hostInternals.sendVfsPacketsToPeer(others[0]!.id, [mkHave()]);
    const grantAccepted = hostInternals.sendVfsPacketsToPeer(newcomer.id, grants);
    expect(grantAccepted).toBe(true);
    for (let i = 0; i < 128; i++) {
      hostInternals.sendVfsPacketsToPeer(others[i % others.length]!.id, [mkHave()]);
    }
    expect(hostInternals.vfsRelayControlQueue.some(e => e.packet.kind === 'vfs-key-grant')).toBe(true);
    expect(hostInternals.vfsRelayControlQueue[0]!.packet.kind).toBe('vfs-key-grant');
    expect(hostInternals.vfsRelayControlQueue.length).toBeLessThanOrEqual(128);
  });
});
