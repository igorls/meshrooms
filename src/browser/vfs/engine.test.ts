import { afterEach, describe, expect, test } from 'bun:test';
import { BunFileVfsStore } from '../../../server/persistence/vfs-bunfile';
import { testDirectory } from '../../../server/test-directory';
import { base64, deviceId, encode, keyRotationDue } from '../protocol';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from '../relay-crypto';
import { signDelegatedEntry, signDeviceCapability } from '../roster-crypto';
import {
  VFS_ENVELOPE_HEADER_BYTES,
  VFS_ENVELOPE_IV_BYTES,
  VFS_ENVELOPE_MAGIC,
  VFS_ENVELOPE_VERSION,
  VFS_KEY_BYTES,
  VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES,
  VFS_MAX_LAMPORT,
  VFS_OP_COMPACTION_CEILING,
  VFS_OP_HKDF_DOMAIN,
  VFS_OP_MAX_PLAINTEXT_BYTES,
  VFS_PENDING_OP_TTL_MS,
  VFS_ROOT_DIR_ID,
  VFS_SNAP_EVERY_OPS,
  VfsError,
  VfsObjKind,
  vfsMetaKey,
  vfsObjKey,
  vfsOpKey,
  vfsSnapPrefix,
  type VfsErrorCode,
} from './constants';
import {
  VfsRoomEngine,
  VfsUnauthorizedError,
  deriveCreatorBoundNodeId,
  type VfsChangeEvent,
  type VfsSignerInfo,
  type VfsSignerLookup,
  type VfsTreeOpBody,
} from './engine';
import {
  buildVfsEnvelopeAad,
  bytesToHex,
  computeCid,
  computeOpHash,
  concatBytes,
  deriveDeterministicOpSalt,
  sealSignedVfsOp,
  sealVfsEnvelope,
  utf8Bytes,
} from './envelope';
import { FugueMaxDoc, computeDocOpHash, type VfsDocOpBody } from './fuguemax';
import { VfsConflictError } from './patch';
import { MemoryVfsStore, type VfsRoomStore, type VfsStore } from './store';
import { IndexedDbVfsStore } from './store-indexeddb';
import {
  VFS_KEY_PACKET_MAX_BYTES,
  VFS_OPS_MAX_BYTES,
  type VfsKeyEpochPacket,
  type VfsKeyWrapPacket,
  type VfsOpsSkipReason,
  type VfsRecordPacket,
} from './wire';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const HOST_MEMBER = 'aaaa1111-1111-4111-8111-111111111111';
const GUEST_MEMBER = 'bbbb2222-2222-4222-8222-222222222222';
const AGENT_MEMBER = 'cccc3333-3333-4333-8333-333333333333';

const tempDirs: ReturnType<typeof testDirectory>[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    tempDirs.pop()!.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Test Peer, Roster & Mesh Helpers
// ---------------------------------------------------------------------------

type TestPeerIdentity = {
  id: string;
  memberId: string;
  role: 'human' | 'agent';
  operatorId?: string;
  signPub: string;
  signKeys: CryptoKeyPair;
  encPub: string;
  encKeys: CryptoKeyPair;
  encVersion: number;
  sign: SignFn;
};

async function createPeerIdentity(opts: {
  memberId: string;
  role: 'human' | 'agent';
  operatorId?: string;
}): Promise<TestPeerIdentity> {
  const signKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const signPub = base64(await crypto.subtle.exportKey('raw', signKeys.publicKey));
  const id = await deviceId(signPub);
  const encKeys = await generateEncKeyPair(false);
  const encPub = await exportRawPublicKey(encKeys.publicKey);
  const sign: SignFn = async value =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKeys.privateKey, encode(value)));
  return {
    id,
    memberId: opts.memberId,
    role: opts.role,
    operatorId: opts.operatorId,
    signPub,
    signKeys,
    encPub,
    encKeys,
    encVersion: 1,
    sign,
  };
}

async function toRosterEntry(peer: TestPeerIdentity, room = ROOM_ID): Promise<RosterEntry> {
  const encSig = await signEncBinding(peer.sign, {
    room,
    deviceId: peer.id,
    enc: peer.encPub,
    encVersion: peer.encVersion,
  });
  return {
    id: peer.id,
    sign: peer.signPub,
    enc: peer.encPub,
    encVersion: peer.encVersion,
    encSig,
    cap: await signDeviceCapability(peer.sign, { room, deviceId: peer.id, enc: peer.encPub, encVersion: peer.encVersion, at: 1 }),
    memberId: peer.memberId,
    role: peer.role,
    ...(peer.operatorId ? { operatorId: peer.operatorId } : {}),
  };
}

async function buildRoster(opts: {
  version: number;
  prev?: SignedRoster;
  host: TestPeerIdentity;
  peers: TestPeerIdentity[];
  removed?: Array<{ id: string; at: number; revoked: boolean; cut?: true }>;
  at?: number;
}): Promise<SignedRoster> {
  const devices = await Promise.all(opts.peers.map(p => toRosterEntry(p)));
  const body: RosterBody = {
    v: 1,
    room: ROOM_ID,
    version: opts.version,
    prev: opts.prev ? await hashRosterBody(opts.prev.body) : '',
    at: opts.at ?? 1_750_000_000_000 + opts.version * 1_000,
    host: opts.host.id,
    devices,
    removed: opts.removed ?? [],
  };
  return signRoster(body, opts.host.sign);
}

function makeSignerLookup(
  roster: SignedRoster,
  extraKnown: ReadonlyMap<string, TestPeerIdentity> = new Map(),
): VfsSignerLookup {
  const removedMap = new Map(roster.body.removed.map(r => [r.id, r]));
  const activeMap = new Map(roster.body.devices.map(d => [d.id, d]));

  return (devId: string): VfsSignerInfo | undefined => {
    const rem = removedMap.get(devId);
    const active = activeMap.get(devId);
    if (active) {
      return {
        deviceId: active.id,
        memberId: active.memberId,
        signPublicKey: active.sign,
        role: active.role,
        revoked: false,
      };
    }
    const extra = extraKnown.get(devId);
    if (extra) {
      return {
        deviceId: extra.id,
        memberId: extra.memberId,
        signPublicKey: extra.signPub,
        role: extra.role,
        revoked: rem?.revoked ?? false,
      };
    }
    return undefined;
  };
}

async function openEngineForPeer(opts: {
  peer: TestPeerIdentity;
  store?: VfsStore;
  roomStore?: VfsRoomStore;
  isHost?: boolean;
  pinnedHost?: string;
  now?: () => number;
  maxAppliedOpsPerDoc?: number;
  hotKvPerMemberFraction?: number;
  coalesce?: Parameters<typeof VfsRoomEngine.open>[0]['coalesce'];
}): Promise<{ engine: VfsRoomEngine; store: VfsStore; roomStore: VfsRoomStore }> {
  const store = opts.store ?? new MemoryVfsStore();
  const roomStore = opts.roomStore ?? await store.openRoom(ROOM_ID);
  const engine = await VfsRoomEngine.open({
    roomId: ROOM_ID,
    store: roomStore,
    selfMemberId: opts.peer.memberId,
    selfDeviceId: opts.peer.id,
    selfRole: opts.peer.role,
    selfEncPrivateKey: opts.peer.encKeys.privateKey,
    selfEncVersion: opts.peer.encVersion,
    sign: opts.peer.sign,
    isHost: opts.isHost ?? false,
    pinnedHost: opts.pinnedHost,
    now: opts.now,
    maxAppliedOpsPerDoc: opts.maxAppliedOpsPerDoc,
    hotKvPerMemberFraction: opts.hotKvPerMemberFraction,
    coalesce: opts.coalesce,
  });
  return { engine, store, roomStore };
}

async function deliverKeyPackets(
  target: VfsRoomEngine,
  packets: ReadonlyArray<VfsKeyEpochPacket | VfsKeyWrapPacket>,
  roster: SignedRoster,
): Promise<void> {
  for (const pkt of packets) {
    if (pkt.kind === 'vfs-key-epoch') {
      await target.acceptKeyEpoch(pkt, { roster });
    } else {
      await target.acceptKeyWrap(pkt, { roster });
    }
  }
}

async function deliverRecords(
  targets: readonly VfsRoomEngine[],
  records: readonly VfsRecordPacket[],
  signerLookup: VfsSignerLookup,
): Promise<void> {
  for (const target of targets) {
    for (const rec of records) {
      await target.acceptRecord(rec, signerLookup);
    }
  }
}

async function pullAllPages(
  receiver: VfsRoomEngine,
  sender: VfsRoomEngine,
  roster: SignedRoster,
  signerLookup: VfsSignerLookup,
): Promise<number> {
  let pages = 0;
  let cursor: string | undefined;
  for (let i = 0; i < 64; i++) {
    const have = await receiver.buildHave(cursor !== undefined ? { cursor } : undefined);
    const resp = await sender.handleHave(have);
    await deliverKeyPackets(receiver, resp.keyPackets, roster);
    if (resp.opsPages.length === 0) break;
    for (const page of resp.opsPages) {
      pages++;
      const res = await receiver.acceptOps(page, signerLookup, { catchUpMode: true });
      expect(res.rejected).toEqual([]);
      if (page.more && page.nextCursor) {
        cursor = page.nextCursor;
      } else {
        return pages;
      }
    }
  }
  return pages;
}

async function syncPair(
  a: VfsRoomEngine,
  b: VfsRoomEngine,
  roster: SignedRoster,
  signerLookup: VfsSignerLookup,
): Promise<void> {
  // Pull B -> A, then A -> B with cursor pagination until frontiers match.
  for (let round = 0; round < 8; round++) {
    const hashA = await a.getFrontierHash();
    const hashB = await b.getFrontierHash();
    if (hashA === hashB && a.keyring.activeEpoch === b.keyring.activeEpoch) break;

    await pullAllPages(a, b, roster, signerLookup);
    await pullAllPages(b, a, roster, signerLookup);
  }
}

async function expectErrorCode(promise: Promise<unknown>, code: VfsErrorCode | 'VFS_UNAUTHORIZED') {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  if (code === 'VFS_UNAUTHORIZED') {
    expect(caught).toBeInstanceOf(VfsUnauthorizedError);
    expect((caught as VfsUnauthorizedError).code).toBe('VFS_UNAUTHORIZED');
  } else {
    expect(caught).toBeInstanceOf(VfsError);
    expect((caught as VfsError).code).toBe(code);
  }
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

// ---------------------------------------------------------------------------
// Minimal In-Memory IDBFactory for IndexedDbVfsStore Reopen Test
// ---------------------------------------------------------------------------

function createMiniIdbFactory(): IDBFactory {
  type DbData = Map<string, Map<string, unknown>>;
  const dbs = new Map<string, DbData>();

  const makeReq = <T>() => {
    const req: Record<string, unknown> = {
      result: undefined as T | undefined,
      error: null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onupgradeneeded: null as ((ev: Event) => void) | null,
    };
    return req;
  };

  const factory = {
    open(name: string) {
      const req = makeReq<IDBDatabase>();
      const existed = dbs.has(name);
      if (!existed) dbs.set(name, new Map());
      const stores = dbs.get(name)!;

      const db: Record<string, unknown> = {
        name,
        version: 1,
        objectStoreNames: {
          contains: (s: string) => stores.has(s),
        },
        createObjectStore(s: string) {
          if (!stores.has(s)) stores.set(s, new Map());
          return {};
        },
        transaction(storeNames: string | string[]) {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          let pending = 0;
          let completed = false;
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            abort() {
              if (!completed) {
                completed = true;
                queueMicrotask(() => (tx.onabort as (() => void) | null)?.());
              }
            },
            objectStore(storeName: string) {
              if (!names.includes(storeName)) throw new Error(`Unknown store ${storeName}`);
              const map = stores.get(storeName)!;
              const schedule = <T>(fn: () => T) => {
                const r = makeReq<T>();
                pending++;
                queueMicrotask(() => {
                  try {
                    r.result = fn();
                    (r.onsuccess as ((ev: Event) => void) | null)?.({ target: r } as unknown as Event);
                  } catch (err) {
                    r.error = err;
                    (r.onerror as ((ev: Event) => void) | null)?.({ target: r } as unknown as Event);
                  } finally {
                    pending--;
                    if (pending === 0 && !completed) {
                      completed = true;
                      (tx.oncomplete as (() => void) | null)?.();
                    }
                  }
                });
                return r;
              };
              return {
                get: (key: string) => schedule(() => map.get(key)),
                put: (value: unknown, key: string) => schedule(() => {
                  map.set(key, structuredClone(value));
                  return key;
                }),
                delete: (key: string) => schedule(() => {
                  map.delete(key);
                  return undefined;
                }),
                openCursor(range?: { lower?: string; upper?: string; lowerOpen?: boolean; upperOpen?: boolean }) {
                  const r = makeReq<unknown>();
                  pending++;
                  const keys = [...map.keys()]
                    .filter(k => {
                      if (!range) return true;
                      if (range.lower !== undefined) {
                        if (range.lowerOpen ? k <= range.lower : k < range.lower) return false;
                      }
                      if (range.upper !== undefined) {
                        if (range.upperOpen ? k >= range.upper : k > range.upper) return false;
                      }
                      return true;
                    })
                    .sort();
                  let idx = 0;
                  const emit = () => {
                    queueMicrotask(() => {
                      if (idx < keys.length) {
                        const key = keys[idx]!;
                        const cursor = {
                          key,
                          value: structuredClone(map.get(key)),
                          continue() {
                            idx++;
                            emit();
                          },
                          delete() {
                            map.delete(key);
                          },
                        };
                        r.result = cursor;
                        (r.onsuccess as ((ev: Event) => void) | null)?.({ target: r } as unknown as Event);
                      } else {
                        r.result = null;
                        (r.onsuccess as ((ev: Event) => void) | null)?.({ target: r } as unknown as Event);
                        pending--;
                        if (pending === 0 && !completed) {
                          completed = true;
                          (tx.oncomplete as (() => void) | null)?.();
                        }
                      }
                    });
                  };
                  emit();
                  return r;
                },
              };
            },
          };
          return tx;
        },
        close() {
          // no-op
        },
      };

      queueMicrotask(() => {
        req.result = db;
        if (!existed) {
          (req.onupgradeneeded as ((ev: Event) => void) | null)?.({ target: req } as unknown as Event);
        }
        (req.onsuccess as ((ev: Event) => void) | null)?.({ target: req } as unknown as Event);
      });
      return req;
    },
  };

  return factory as unknown as IDBFactory;
}

// ---------------------------------------------------------------------------
// 3-Peer Simulated Mesh Tests
// ---------------------------------------------------------------------------

describe('VfsRoomEngine — 3-Peer Mesh, Key Epochs, CRDT Sync & Crash Recovery', () => {
  test('Host bootstraps Epoch 1, Guest receives wraps (even out-of-order), Host goes offline, Guest delegates key grant to Agent', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: GUEST_MEMBER });

    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });

    // Delegate Agent admission signed by Guest while Host is offline!
    const rawAgentEntry = await toRosterEntry(agentPeer);
    const delegatedAgentEntry: RosterEntry = {
      ...rawAgentEntry,
      cert: await signDelegatedEntry(guestPeer.sign, ROOM_ID, rawAgentEntry, guestPeer.id),
    };

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id.slice(0, 32) });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id.slice(0, 32) });

    // Uninitialized peers fail closed with VFS_EPOCH_UNINITIALIZED; non-hosts cannot bootstrap Epoch 1.
    await expectErrorCode(
      guest.createDoc({ path: 'early.md', content: 'nope', requestId: uuid(1) }),
      'VFS_EPOCH_UNINITIALIZED',
    );
    await expectErrorCode(guest.bootstrapEpoch1(rosterV1), 'VFS_EPOCH_UNAUTHORIZED');

    // Host bootstraps Epoch 1 and creates an initial document.
    const boot = await host.bootstrapEpoch1(rosterV1);
    expect(boot.epoch).toBe(1);
    expect(boot.packets.length).toBe(2); // 1 epoch header + 1 wrap chunk for guest

    // Guest receives wrap chunk BEFORE epoch header (out-of-order buffering!).
    const [epochPkt, wrapPkt] = boot.packets;
    const wrapFirst = await guest.acceptKeyWrap(wrapPkt as VfsKeyWrapPacket, { roster: rosterV1 });
    expect(wrapFirst.installed).toBeNull();
    const epochSecond = await guest.acceptKeyEpoch(epochPkt as VfsKeyEpochPacket, { roster: rosterV1 });
    expect(epochSecond.installed?.epoch).toBe(1);

    const created = await host.createDoc({
      path: 'plan.md',
      content: '# Room Plan\nInitial draft\n',
      requestId: uuid(2),
      message: 'Initial plan',
    });

    const knownPeers = new Map([
      [hostPeer.id, hostPeer],
      [guestPeer.id, guestPeer],
      [agentPeer.id, agentPeer],
    ]);
    const lookup = makeSignerLookup(rosterV1, knownPeers);
    await deliverRecords([guest], created.outbound, lookup);
    expect(guest.readDoc('plan.md').text).toBe('# Room Plan\nInitial draft\n');

    // Host is now offline: Guest creates a delegated VfsKeyGrantPacket for Agent!
    const grantPkt = await guest.createKeyGrant(delegatedAgentEntry, rosterV1);
    const installedForAgent = await agent.acceptKeyGrant(grantPkt, { roster: rosterV1 });
    expect(installedForAgent.length).toBe(1);
    expect(installedForAgent[0]!.epoch).toBe(1);

    // Agent syncs from Guest via buildHave / handleHave / acceptOps while Host stays offline.
    await syncPair(agent, guest, rosterV1, lookup);
    expect(agent.readDoc('plan.md').text).toBe('# Room Plan\nInitial draft\n');
    expect(await agent.getFrontierHash()).toBe(await guest.getFrontierHash());

    await host.close();
    await guest.close();
    await agent.close();
  });

  test('Concurrent human + agent edits: patchDoc disjoint auto-rebase succeeds, overlapping mid-span fails VFS_CONFLICT', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);
    await deliverKeyPackets(agent, boot.packets, roster);

    const initial = '# Spec\n\n## Intro\nHello team.\n\n## Tasks\n- Item A\n- Item B\n';
    const created = await host.createDoc({ path: 'spec.md', content: initial, requestId: uuid(10) });
    await deliverRecords([guest, agent], created.outbound, lookup);
    const baseRev = agent.readDoc('spec.md').rev;

    // Guest edits the Intro section while Agent still holds `baseRev`.
    const guestPatch = await guest.patchDoc({
      nodeIdOrPath: 'spec.md',
      baseRev,
      hunks: [{ op: 'replace', old: 'Hello team.', new: 'Hello Meshrooms team!' }],
      requestId: uuid(11),
      message: 'Refine intro',
    });
    await deliverRecords([host, agent], guestPatch.outbound, lookup);

    // Agent patches the disjoint Tasks section against the older `baseRev` -> auto-rebases cleanly!
    const agentPatch = await agent.patchDoc({
      nodeIdOrPath: 'spec.md',
      baseRev,
      hunks: [{ op: 'insert_after', anchor: '- Item B\n', text: '- Item C\n' }],
      requestId: uuid(12),
      message: 'Add Item C',
    });
    expect(agentPatch.rebased).toBe(true);
    await deliverRecords([host, guest], agentPatch.outbound, lookup);

    const expected = '# Spec\n\n## Intro\nHello Meshrooms team!\n\n## Tasks\n- Item A\n- Item B\n- Item C\n';
    expect(host.readDoc('spec.md').text).toBe(expected);
    expect(guest.readDoc('spec.md').text).toBe(expected);
    expect(agent.readDoc('spec.md').text).toBe(expected);
    expect(await host.getFrontierHash()).toBe(await agent.getFrontierHash());

    // Now Agent tries to patch the Intro text using the stale `baseRev` -> fails closed VFS_CONFLICT!
    let conflictErr: unknown;
    try {
      await agent.patchDoc({
        nodeIdOrPath: 'spec.md',
        baseRev,
        hunks: [{ op: 'replace', old: 'Hello team.', new: 'Stale rewrite.' }],
        requestId: uuid(13),
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(VfsConflictError);
    expect((conflictErr as VfsConflictError).code).toBe('VFS_CONFLICT');

    await host.close();
    await guest.close();
    await agent.close();
  });

  test('revertDoc emits compensating op (zero offline resurrection) and surfaces concurrent-edit-during-revert in history()', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);
    await deliverKeyPackets(agent, boot.packets, roster);

    // v1 -> v2 synced to all 3 peers
    const v1 = await host.createDoc({
      path: 'runbook.md',
      content: 'Step 1: Verify backup\nStep 2: Deploy\n',
      requestId: uuid(20),
      message: 'Good runbook',
    });
    await deliverRecords([guest, agent], v1.outbound, lookup);

    const v2 = await guest.patchDoc({
      nodeIdOrPath: 'runbook.md',
      baseRev: guest.readDoc('runbook.md').rev,
      hunks: [{ op: 'replace', old: 'Step 2: Deploy', new: 'Step 2: BAD_DEPLOY_CMD' }],
      requestId: uuid(21),
      message: 'Accidental bad deploy command',
    });
    await deliverRecords([host, agent], v2.outbound, lookup);
    expect(agent.readDoc('runbook.md').text).toContain('BAD_DEPLOY_CMD');

    // Agent goes OFFLINE and makes a concurrent edit on top of v2 (before seeing Host's revert).
    const offlineEdit = await agent.patchDoc({
      nodeIdOrPath: 'runbook.md',
      baseRev: agent.readDoc('runbook.md').rev,
      hunks: [{ op: 'append', text: 'Note: checked metrics\n' }],
      requestId: uuid(22),
      message: 'Offline metrics note',
    });
    expect(offlineEdit.outbound.length).toBe(2);

    // Meanwhile, Host reverts back to v1 commit!
    const reverted = await host.revertDoc({
      nodeIdOrPath: 'runbook.md',
      targetCommitId: v1.commitId,
      requestId: uuid(23),
      message: 'Revert bad deploy command',
    });
    expect(host.readDoc('runbook.md').text).toBe('Step 1: Verify backup\nStep 2: Deploy\n');

    // Sync Host <-> Guest, then Agent reconnects and syncs with Host & Guest!
    await syncPair(host, guest, roster, lookup);
    await syncPair(agent, host, roster, lookup);
    await syncPair(agent, guest, roster, lookup);

    // Zero resurrection: BAD_DEPLOY_CMD is gone on ALL 3 peers, and all 3 converge identically!
    const finalHost = host.readDoc('runbook.md');
    const finalGuest = guest.readDoc('runbook.md');
    const finalAgent = agent.readDoc('runbook.md');
    expect(finalHost.text).not.toContain('BAD_DEPLOY_CMD');
    expect(finalHost.text).toContain('Step 2: Deploy');
    expect(finalGuest.text).toBe(finalHost.text);
    expect(finalAgent.text).toBe(finalHost.text);
    expect(finalGuest.rev).toBe(finalHost.rev);
    expect(finalAgent.rev).toBe(finalHost.rev);
    expect(await host.getFrontierHash()).toBe(await agent.getFrontierHash());

    // history() dynamically surfaces the concurrent-edit-during-revert warning!
    const hist = host.history('runbook.md');
    const revertEntry = hist.find(h => h.commitId === reverted.commitId);
    expect(revertEntry).toBeDefined();
    expect(revertEntry!.revertsCommit).toBe(v1.commitId);
    expect(revertEntry!.concurrentEditsDuringRevert?.length).toBe(1);
    expect(revertEntry!.concurrentEditsDuringRevert![0]!.kind).toBe('concurrent-edit-during-revert');
    expect(revertEntry!.concurrentEditsDuringRevert![0]!.concurrentAuthors.some(a => a.deviceId === agentPeer.id)).toBe(true);

    // diff() works cleanly between v1 and v2 historical commits.
    const diffRes = host.diff('runbook.md', v1.commitId, v2.commitId);
    expect(diffRes.identical).toBe(false);
    expect(diffRes.removedLines).toBe(1);
    expect(diffRes.addedLines).toBe(1);
    expect(diffRes.unified).toContain('-Step 2: Deploy');
    expect(diffRes.unified).toContain('+Step 2: BAD_DEPLOY_CMD');

    await host.close();
    await guest.close();
    await agent.close();
  });

  test('Concurrent doc creation at the same path converges deterministically with (conflict-<id>) suffix across all 3 peers', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);
    await deliverKeyPackets(agent, boot.packets, roster);

    // Host and Guest both create `notes.md` while partitioned!
    const hostDoc = await host.createDoc({ path: 'notes.md', content: 'Host notes', requestId: uuid(30) });
    const guestDoc = await guest.createDoc({ path: 'notes.md', content: 'Guest notes', requestId: uuid(31) });

    // Deliver in opposite orders to Host/Guest vs Agent to prove arrival-order invariance.
    await deliverRecords([host], guestDoc.outbound, lookup);
    await deliverRecords([guest], hostDoc.outbound, lookup);
    await deliverRecords([agent], [...guestDoc.outbound, ...hostDoc.outbound], lookup);

    const hostList = host.listDocs();
    const guestList = guest.listDocs();
    const agentList = agent.listDocs();

    expect(hostList.length).toBe(2);
    expect(guestList.map(d => [d.nodeId, d.path, d.hasConflict])).toEqual(
      hostList.map(d => [d.nodeId, d.path, d.hasConflict]),
    );
    expect(agentList.map(d => [d.nodeId, d.path, d.hasConflict])).toEqual(
      hostList.map(d => [d.nodeId, d.path, d.hasConflict]),
    );

    const clean = hostList.find(d => !d.hasConflict)!;
    const conflicted = hostList.find(d => d.hasConflict)!;
    expect(clean.path).toBe('notes.md');
    expect(conflicted.path).toBe(`notes (conflict-${conflicted.nodeId.slice(0, 8)}).md`);
    // Both documents are intact and readable by their resolved display paths.
    expect(new Set([host.readDoc(clean.path).text, host.readDoc(conflicted.path).text])).toEqual(
      new Set(['Host notes', 'Guest notes']),
    );
    expect(hostDoc.nodeId).not.toBe(guestDoc.nodeId);

    await host.close();
    await guest.close();
    await agent.close();
  });

  test('Decision 4 permissions: agent cannot soft-delete human doc, can soft-delete own draft, human can restore', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, agentPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(agent, boot.packets, roster);

    const humanDoc = await host.createDoc({ path: 'architecture.md', content: 'Human spec', requestId: uuid(40) });
    const agentDraft = await agent.createDoc({ path: 'draft.md', content: 'Agent draft', requestId: uuid(41) });
    await deliverRecords([agent], humanDoc.outbound, lookup);
    await deliverRecords([host], agentDraft.outbound, lookup);

    // Agent CANNOT soft-delete human's document.
    await expectErrorCode(
      agent.deleteDoc({
        nodeIdOrPath: 'architecture.md',
        requestId: uuid(42),
        actorRole: 'agent',
        actorMemberId: AGENT_MEMBER,
      }),
      'VFS_UNAUTHORIZED',
    );

    // Agent CAN soft-delete its own draft.
    const deletedDraft = await agent.deleteDoc({
      nodeIdOrPath: 'draft.md',
      requestId: uuid(43),
      actorRole: 'agent',
      actorMemberId: AGENT_MEMBER,
    });
    expect(deletedDraft.deleted).toBe(true);
    await deliverRecords([host], deletedDraft.outbound, lookup);
    expect(host.listDocs().map(d => d.path)).toEqual(['architecture.md']);
    expect(host.listDocs({ includeDeleted: true }).find(d => d.nodeId === agentDraft.nodeId)?.deleted).toBe(true);

    // Agent CANNOT restore even its own soft-deleted draft (humans-only restore).
    await expectErrorCode(
      agent.restoreDoc({
        nodeIdOrPath: agentDraft.nodeId,
        requestId: uuid(44),
        actorRole: 'agent',
      }),
      'VFS_UNAUTHORIZED',
    );

    // Human CAN restore the soft-deleted draft.
    const restored = await host.restoreDoc({
      nodeIdOrPath: agentDraft.nodeId,
      requestId: uuid(45),
      actorRole: 'human',
    });
    expect(restored.deleted).toBe(false);
    await deliverRecords([agent], restored.outbound, lookup);
    expect(agent.listDocs().map(d => d.path)).toEqual(['architecture.md', 'draft.md']);

    // Remote enforcement: even if a malicious agent signs a delete for human's doc by spoofing local role,
    // honest peers reject it in acceptRecord() based on roster signer role!
    const spoofedDelete = await agent.deleteDoc({
      nodeIdOrPath: 'architecture.md',
      requestId: uuid(46),
      actorRole: 'human', // bypassed locally by compromised client
      actorMemberId: AGENT_MEMBER,
    });
    await expectErrorCode(host.acceptRecord(spoofedDelete.outbound[0]!, lookup), 'VFS_UNAUTHORIZED');
    expect(host.readDoc('architecture.md').deleted).toBe(false);

    await host.close();
    await agent.close();
  });

  test('Revocation rotateEpoch locks out revoked device from Epoch 2 and rejects its new records', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const lookupV1 = makeSignerLookup(rosterV1);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(rosterV1);
    await deliverKeyPackets(guest, boot.packets, rosterV1);
    await deliverKeyPackets(agent, boot.packets, rosterV1);

    const created = await host.createDoc({ path: 'secret.md', content: 'Epoch 1 text', requestId: uuid(50) });
    await deliverRecords([guest, agent], created.outbound, lookupV1);

    // Host revokes Agent and rotates to Epoch 2!
    const rosterV2 = await buildRoster({
      version: 2,
      prev: rosterV1,
      host: hostPeer,
      peers: [hostPeer, guestPeer],
      removed: [{ id: agentPeer.id, at: 1_750_000_050_000, revoked: true }],
    });
    const knownPeers = new Map([
      [hostPeer.id, hostPeer],
      [guestPeer.id, guestPeer],
      [agentPeer.id, agentPeer],
    ]);
    const lookupV2 = makeSignerLookup(rosterV2, knownPeers);

    const rot = await host.rotateEpoch(rosterV2);
    expect(rot.epoch).toBe(2);
    await deliverKeyPackets(guest, rot.packets, rosterV2);
    expect(guest.keyring.activeEpoch).toBe(2);

    // Revoked Agent has no wrap in Epoch 2 packets and stays stuck at Epoch 1.
    await deliverKeyPackets(agent, rot.packets, rosterV2);
    expect(agent.keyring.activeEpoch).toBe(1);

    // Host writes confidential Epoch 2 update -> Guest decrypts cleanly, Agent cannot read it!
    const secretEdit = await host.writeDoc({
      nodeIdOrPath: 'secret.md',
      content: 'Epoch 2 confidential update',
      requestId: uuid(51),
    });
    await deliverRecords([guest], secretEdit.outbound, lookupV2);
    expect(guest.readDoc('secret.md').text).toBe('Epoch 2 confidential update');
    await expectErrorCode(agent.acceptRecord(secretEdit.outbound[0]!, lookupV2), 'VFS_EPOCH_UNKNOWN');

    // Revoked Agent signs a new Epoch 1 write -> rejected by Host & Guest as VFS_EPOCH_UNAUTHORIZED!
    const rogueWrite = await agent.writeDoc({
      nodeIdOrPath: 'secret.md',
      content: 'Rogue revoked edit',
      requestId: uuid(52),
    });
    await expectErrorCode(host.acceptRecord(rogueWrite.outbound[0]!, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');
    await expectErrorCode(guest.acceptRecord(rogueWrite.outbound[0]!, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');
    expect(host.readDoc('secret.md').text).toBe('Epoch 2 confidential update');

    await host.close();
    await guest.close();
    await agent.close();
  });

  test('a device retired by a handoff (not revoked) gets no Epoch-2 key, and its rotation is remembered', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(rosterV1);
    await deliverKeyPackets(guest, boot.packets, rosterV1);
    await deliverKeyPackets(agent, boot.packets, rosterV1);

    // The agent's old device was handed off: retired, not revoked, so no cutoff is signed for it.
    const rosterV2 = await buildRoster({
      version: 2, prev: rosterV1, host: hostPeer, peers: [hostPeer, guestPeer],
      removed: [{ id: agentPeer.id, at: 1_750_000_050_000, revoked: false }],
    });
    const rot = await host.rotateEpoch(rosterV2, { retiredIds: [agentPeer.id] });
    expect(rot.epoch).toBe(2);
    expect(rot.record.header.body.revocationCutoffs).toBeUndefined();
    await deliverKeyPackets(guest, rot.packets, rosterV2);
    await deliverKeyPackets(agent, rot.packets, rosterV2);
    expect(guest.keyring.activeEpoch).toBe(2);
    expect(agent.keyring.activeEpoch).toBe(1);
    // Not among the recipients of the new key, and not rotated for again.
    const recipients = rot.packets.flatMap(p => p.kind === 'vfs-key-wrap' ? Object.keys(p.chunk.body.wraps) : []);
    expect(recipients).toEqual([guestPeer.id]);
    // Remembered as rotated for its retirement, apart from revocations.
    expect(host.keyring.hasRotatedRetired(agentPeer.id)).toBe(true);
    expect(host.keyring.hasRotatedRevoked(agentPeer.id)).toBe(false);
    const lookupV2 = makeSignerLookup(rosterV2, new Map([[hostPeer.id, hostPeer], [guestPeer.id, guestPeer], [agentPeer.id, agentPeer]]));
    const after = await host.createDoc({ path: 'after.md', content: 'Written after the handoff', requestId: uuid(60) });
    await deliverRecords([guest], after.outbound, lookupV2);
    expect(guest.readDoc('after.md').text).toBe('Written after the handoff');
    await expectErrorCode(agent.acceptRecord(after.outbound[0]!, lookupV2), 'VFS_EPOCH_UNKNOWN');
    await host.close();
    await guest.close();
    await agent.close();
  });

  test('keyRotationDue (round 8, R8-4; round 9): every removal the signed roster lists is due once, whatever its revoked flag and whatever handoffs the service reports', () => {
    const removed = [
      { id: 'revoked', at: 10, revoked: true },
      { id: 'handed-off', at: 11, revoked: false },
      { id: 'left', at: 12, revoked: false },
      { id: 'done', at: 13, revoked: true },
    ];
    const handoffs = [{ id: 'h', at: 1, memberId: 'm', by: 'o', from: ['handed-off'], to: 'new' }];
    const none = { hasRotatedRevoked: () => false, hasTurnedForRemoval: () => false };
    const turned = (pairs: string[]) => (id: string, at: number) => pairs.includes(`${id}@${at}`);
    expect(keyRotationDue(removed, handoffs, { hasRotatedRevoked: id => id === 'done', hasTurnedForRemoval: turned(['done@13']) })).toEqual({ revoked: ['revoked'], retired: ['handed-off', 'left'] });
    // The service leaving handoffs out, or making one up, changes nothing.
    expect(keyRotationDue(removed, undefined, none)).toEqual({ revoked: ['revoked', 'done'], retired: ['handed-off', 'left'] });
    expect(keyRotationDue(removed, [{ ...handoffs[0]!, from: ['left'] }], none)).toEqual(keyRotationDue(removed, undefined, none));
    expect(keyRotationDue(removed, handoffs, { hasRotatedRevoked: () => true, hasTurnedForRemoval: () => true })).toEqual({ revoked: [], retired: [] });
    // Turned for its retirement, then revoked: the revocation (and its cutoff) is still due. Revoked first, nothing more.
    const later = [{ id: 'handed-off', at: 11, revoked: true }];
    expect(keyRotationDue(later, handoffs, { hasRotatedRevoked: () => false, hasTurnedForRemoval: () => true })).toEqual({ revoked: ['handed-off'], retired: [] });
    expect(keyRotationDue(later, handoffs, { hasRotatedRevoked: () => true, hasTurnedForRemoval: () => true })).toEqual({ revoked: [], retired: [] });
    // Round 9: a removal at another time (listed again since) is due again, revoked or not, whatever earlier ones turned.
    const again = [{ id: 'left', at: 20, revoked: false }, { id: 'done', at: 21, revoked: true }];
    expect(keyRotationDue(again, undefined, { hasRotatedRevoked: () => true, hasTurnedForRemoval: turned(['left@12', 'done@13']) })).toEqual({ revoked: ['done'], retired: ['left'] });
  });

  test('round 9 (M1): a device removed, listed again on its key and given the key, then removed again, turns the key again, once, through a restart and for a host that missed the steps in between', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    for (const revoked of [true, false]) {
      const v1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
      const store = new MemoryVfsStore();
      const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true, store });
      const step2 = async (engine: VfsRoomEngine, r: SignedRoster) => {
        const due = keyRotationDue(r.body.removed, undefined, engine.keyring);
        if (due.revoked.length || due.retired.length) await engine.rotateEpoch(r, due.retired.length ? { retiredIds: due.retired } : undefined);
        return due;
      };
      await host.bootstrapEpoch1(v1);
      // Round 10: removals as a host names them now, marked `cut` (each turn signs that removal's cutoff).
      const v2 = await buildRoster({ version: 2, prev: v1, host: hostPeer, peers: [hostPeer], removed: [{ id: guestPeer.id, at: 1_750_000_050_000, revoked, cut: true }] });
      await step2(host, v2);
      expect(host.keyring.activeEpoch).toBe(2);
      const cutoffAfterFirst = host.keyring.getRevocationCutoff(guestPeer.id);
      // Listed again on that exact key: no turn, and it is given the current key.
      const v3 = await buildRoster({ version: 3, prev: v2, host: hostPeer, peers: [hostPeer, guestPeer] });
      expect(await step2(host, v3)).toEqual({ revoked: [], retired: [] });
      host.keyring.markDeviceGranted(guestPeer.id, 2, 1);
      // Removed again: the key turns again, once, and signs a second cutoff for the second removal.
      const v4 = await buildRoster({ version: 4, prev: v3, host: hostPeer, peers: [hostPeer], removed: [{ id: guestPeer.id, at: 1_750_000_090_000, revoked, cut: true }] });
      expect(await step2(host, v4)).toEqual(revoked ? { revoked: [guestPeer.id], retired: [] } : { revoked: [], retired: [guestPeer.id] });
      expect(host.keyring.activeEpoch).toBe(3);
      // Round 10: the first cutoff still judges what was signed before the first removal; the second, what came between.
      expect(host.keyring.revocationCutoffsOf(guestPeer.id).map(c => c.epoch)).toEqual([2, 3]);
      expect(host.keyring.revocationCutoffsOf(guestPeer.id)[0]).toEqual(cutoffAfterFirst!);
      expect(await step2(host, v4)).toEqual({ revoked: [], retired: [] });
      await host.close();
      // After a restart the kept roster is adopted again: nothing more.
      const { engine: reloaded } = await openEngineForPeer({ peer: hostPeer, isHost: true, store });
      expect(await step2(reloaded, v4)).toEqual({ revoked: [], retired: [] });
      expect(reloaded.keyring.activeEpoch).toBe(3);
      await reloaded.close();
      // A host that saw v2 and then only v4 (never the relisting) turns once for v4 as well.
      const missedStore = new MemoryVfsStore();
      const { engine: missed } = await openEngineForPeer({ peer: hostPeer, isHost: true, store: missedStore });
      await missed.bootstrapEpoch1(v1);
      await step2(missed, v2);
      await step2(missed, v4);
      expect(missed.keyring.activeEpoch).toBe(3);
      expect(await step2(missed, v4)).toEqual({ revoked: [], retired: [] });
      await missed.close();
    }
  });

  test('round 9 (M1): left by itself, listed again, then removed by the host: the second removal signs the cutoff and turns the key; a holder that saw only the end does the same; old id-only marks leave the removal due', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const step2 = async (engine: VfsRoomEngine, r: SignedRoster) => {
      const due = keyRotationDue(r.body.removed, undefined, engine.keyring);
      if (due.revoked.length || due.retired.length) await engine.rotateEpoch(r, due.retired.length ? { retiredIds: due.retired } : undefined);
      return due;
    };
    const v1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const v2 = await buildRoster({ version: 2, prev: v1, host: hostPeer, peers: [hostPeer], removed: [{ id: guestPeer.id, at: 1_750_000_050_000, revoked: false }] });
    const v3 = await buildRoster({ version: 3, prev: v2, host: hostPeer, peers: [hostPeer, guestPeer] });
    const v4 = await buildRoster({ version: 4, prev: v3, host: hostPeer, peers: [hostPeer], removed: [{ id: guestPeer.id, at: 1_750_000_090_000, revoked: true }] });
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true, store: new MemoryVfsStore() });
    await host.bootstrapEpoch1(v1);
    expect(await step2(host, v2)).toEqual({ revoked: [], retired: [guestPeer.id] });
    expect(host.keyring.getRevocationCutoff(guestPeer.id)).toBeUndefined();
    await step2(host, v3);
    host.keyring.markDeviceGranted(guestPeer.id, 2, 1);
    expect(await step2(host, v4)).toEqual({ revoked: [guestPeer.id], retired: [] });
    expect(host.keyring.activeEpoch).toBe(3);
    expect(host.keyring.getRevocationCutoff(guestPeer.id)?.epoch).toBe(3);
    expect(await step2(host, v4)).toEqual({ revoked: [], retired: [] });
    await host.close();
    // A holder offline across all three steps: from v1 straight to v4, one turn, with the cutoff.
    const { engine: offline } = await openEngineForPeer({ peer: hostPeer, isHost: true, store: new MemoryVfsStore() });
    await offline.bootstrapEpoch1(v1);
    expect(await step2(offline, v4)).toEqual({ revoked: [guestPeer.id], retired: [] });
    expect(offline.keyring.activeEpoch).toBe(2);
    expect(offline.keyring.getRevocationCutoff(guestPeer.id)?.epoch).toBe(2);
    expect(await step2(offline, v4)).toEqual({ revoked: [], retired: [] });
    await offline.close();
    // Marks kept from before removal times were recorded (the id only) do not say which removal they were for (round 10):
    // the removal is due, whether or not the device holds the current key, and one turn records it.
    const { engine: upgraded } = await openEngineForPeer({ peer: hostPeer, isHost: true, store: new MemoryVfsStore() });
    await upgraded.bootstrapEpoch1(await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] }));
    upgraded.keyring.importSyncState({ rotatedRevokedIds: [], rotatedRetiredIds: [guestPeer.id], grantedDevices: {} });
    const retiredV4 = v4.body.removed.map(r => ({ ...r, revoked: false }));
    expect(keyRotationDue(retiredV4, undefined, upgraded.keyring)).toEqual({ revoked: [], retired: [guestPeer.id] });
    upgraded.keyring.markRemovalsTurned(retiredV4);
    expect(keyRotationDue(retiredV4, undefined, upgraded.keyring)).toEqual({ revoked: [], retired: [] });
    await upgraded.close();
  });

  test('round 8 (R8-4): a removal signed without revoked (the service word) still turns the key, once, also after a reload', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const store = new MemoryVfsStore();
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true, store });
    await host.bootstrapEpoch1(rosterV1);
    const rosterV2 = await buildRoster({
      version: 2, prev: rosterV1, host: hostPeer, peers: [hostPeer],
      removed: [{ id: guestPeer.id, at: 1_750_000_050_000, revoked: false }],
    });
    const due = keyRotationDue(rosterV2.body.removed, undefined, host.keyring);
    expect(due).toEqual({ revoked: [], retired: [guestPeer.id] });
    expect((await host.rotateEpoch(rosterV2, { retiredIds: due.retired })).epoch).toBe(2);
    await host.close();
    const { engine: reloaded } = await openEngineForPeer({ peer: hostPeer, isHost: true, store });
    expect(reloaded.keyring.activeEpoch).toBe(2);
    expect(keyRotationDue(rosterV2.body.removed, undefined, reloaded.keyring)).toEqual({ revoked: [], retired: [] });
    await reloaded.close();
  });

  test('a device retired by a handoff and revoked later gets a second rotation with a signed cutoff, also after a reload', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const store = new MemoryVfsStore();
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true, store });
    await host.bootstrapEpoch1(rosterV1);
    const handoffs = [{ id: 'h', at: 1, memberId: AGENT_MEMBER, by: HOST_MEMBER, from: [agentPeer.id], to: 'new' }];
    const rosterV2 = await buildRoster({
      version: 2, prev: rosterV1, host: hostPeer, peers: [hostPeer, guestPeer],
      removed: [{ id: agentPeer.id, at: 1_750_000_050_000, revoked: false }],
    });
    const retired = keyRotationDue(rosterV2.body.removed, handoffs, host.keyring);
    expect(retired).toEqual({ revoked: [], retired: [agentPeer.id] });
    expect((await host.rotateEpoch(rosterV2, { retiredIds: retired.retired })).epoch).toBe(2);
    await host.close();

    // Reloaded: the retirement's rotation is remembered, and nothing more is due for it.
    const { engine: reloaded } = await openEngineForPeer({ peer: hostPeer, isHost: true, store });
    expect(reloaded.keyring.activeEpoch).toBe(2);
    expect(reloaded.keyring.hasRotatedRetired(agentPeer.id)).toBe(true);
    expect(keyRotationDue(rosterV2.body.removed, handoffs, reloaded.keyring)).toEqual({ revoked: [], retired: [] });

    // Revoked afterwards: a second rotation, with the revocation cutoff a revocation signs.
    const rosterV3 = await buildRoster({
      version: 3, prev: rosterV2, host: hostPeer, peers: [hostPeer, guestPeer],
      removed: [{ id: agentPeer.id, at: 1_750_000_060_000, revoked: true }],
    });
    expect(keyRotationDue(rosterV3.body.removed, handoffs, reloaded.keyring)).toEqual({ revoked: [agentPeer.id], retired: [] });
    const rot = await reloaded.rotateEpoch(rosterV3);
    expect(rot.epoch).toBe(3);
    expect(rot.record.header.body.revocationCutoffs?.[agentPeer.id]).toBeDefined();
    expect(reloaded.keyring.getRevocationCutoff(agentPeer.id)).toBeDefined();
    expect(reloaded.keyring.hasRotatedRevoked(agentPeer.id)).toBe(true);
    expect(keyRotationDue(rosterV3.body.removed, handoffs, reloaded.keyring)).toEqual({ revoked: [], retired: [] });
    await reloaded.close();
  });

  test('requestId idempotency replays existing receipt without duplicate ops, and emits passive change feed', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const observed: VfsChangeEvent[] = [];
    const unsubscribe = host.onChange(ev => observed.push(ev));

    await host.bootstrapEpoch1(roster);
    const first = await host.createDoc({
      path: 'todo.md',
      content: 'Line 1\n',
      requestId: uuid(60),
      message: 'Create todo',
    });
    expect(first.replayed).toBe(false);
    expect(first.outbound.length).toBe(3);
    const frontierAfterFirst = await host.getFrontierHash();

    // Replay exact same requestId -> identical metadata, zero new ops, unchanged frontierHash!
    const second = await host.createDoc({
      path: 'todo.md',
      content: 'Line 1\n',
      requestId: uuid(60),
      message: 'Create todo',
    });
    expect(second.replayed).toBe(true);
    expect(second.outbound).toEqual([]);
    expect(second.nodeId).toBe(first.nodeId);
    expect(second.commitId).toBe(first.commitId);
    expect(second.rev).toBe(first.rev);
    expect(await host.getFrontierHash()).toBe(frontierAfterFirst);

    // Passive recentChanges(afterCursor) tracks cursor cleanly.
    expect(observed.map(e => e.kind)).toEqual(['epoch-updated', 'doc-created']);
    const feed1 = host.recentChanges(0);
    expect(feed1.events.length).toBe(2);
    const feed2 = host.recentChanges(feed1.cursor);
    expect(feed2.events.length).toBe(0);

    unsubscribe();
    await host.close();
  });

  test('Persistence & crash recovery across close + reopen on IndexedDbVfsStore AND BunFileVfsStore', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });

    const runPersistenceRoundTrip = async (label: string, createStore: () => VfsStore) => {
      let savedNodeId = '';
      let savedBaseRev = '';
      let savedRev = '';
      let savedFrontierHash = '';
      let savedCommit1 = '';
      let savedCommit2 = '';
      let savedHeads: Record<string, number> = {};

      // Session 1: bootstrap, create, patch, checkpoint, close.
      const store1 = createStore();
      try {
        const { engine: e1 } = await openEngineForPeer({ peer: hostPeer, store: store1, isHost: true });
        await e1.bootstrapEpoch1(roster);
        const c1 = await e1.createDoc({
          path: 'journal.md',
          content: `Journal (${label})\nEntry 1\n`,
          requestId: uuid(70),
          message: 'Initial journal',
        });
        const c2 = await e1.patchDoc({
          nodeIdOrPath: 'journal.md',
          baseRev: c1.rev,
          hunks: [{ op: 'append', text: 'Entry 2\n' }],
          requestId: uuid(71),
          message: 'Add Entry 2',
        });

        savedNodeId = c1.nodeId;
        savedBaseRev = c1.rev;
        savedRev = c2.rev;
        savedCommit1 = c1.commitId;
        savedCommit2 = c2.commitId;
        savedFrontierHash = await e1.getFrontierHash();
        savedHeads = (await e1.buildHave()).heads;

        await e1.checkpoint();
        await e1.close();
      } finally {
        await store1.close();
      }

      // Session 2: reopen fresh VfsRoomEngine on the SAME store!
      const store2 = createStore();
      try {
        const { engine: e2 } = await openEngineForPeer({ peer: hostPeer, store: store2, isHost: true });
        expect(e2.keyring.activeEpoch).toBe(1);
        expect(e2.keyring.hostPin).toBe(hostPeer.id);
        expect(await e2.getFrontierHash()).toBe(savedFrontierHash);
        expect((await e2.buildHave()).heads).toEqual(savedHeads);

        const doc = e2.readDoc('journal.md');
        expect(doc.nodeId).toBe(savedNodeId);
        expect(doc.rev).toBe(savedRev);
        expect(doc.text).toBe(`Journal (${label})\nEntry 1\nEntry 2\n`);

        const hist = e2.history('journal.md');
        expect(hist.length).toBe(2);
        expect(hist.map(h => h.commitId)).toContain(savedCommit1);
        expect(hist.map(h => h.commitId)).toContain(savedCommit2);

        // Historical diff & requestId idempotency survive reopen!
        const d = e2.diff('journal.md', savedCommit1, savedCommit2);
        expect(d.addedLines).toBe(1);
        expect(d.unified).toContain('+Entry 2');

        const replayed = await e2.patchDoc({
          nodeIdOrPath: 'journal.md',
          baseRev: savedBaseRev,
          hunks: [{ op: 'append', text: 'Entry 2\n' }],
          requestId: uuid(71),
        });
        expect(replayed.replayed).toBe(true);
        expect(replayed.commitId).toBe(savedCommit2);

        // F2: Reusing the same requestId with a different target/baseRev/hunks rejects 409 VFS_REQUEST_ID_CONFLICT!
        await expectErrorCode(
          e2.patchDoc({
            nodeIdOrPath: 'journal.md',
            baseRev: savedRev,
            hunks: [{ op: 'append', text: 'Different entry\n' }],
            requestId: uuid(71),
          }),
          'VFS_REQUEST_ID_CONFLICT',
        );

        // Post-reopen write advances seq monotonically without colliding with pre-reopen seqs.
        const c3 = await e2.patchDoc({
          nodeIdOrPath: 'journal.md',
          baseRev: savedRev,
          hunks: [{ op: 'append', text: 'Entry 3\n' }],
          requestId: uuid(72),
        });
        expect(c3.replayed).toBe(false);
        expect(e2.readDoc('journal.md').text).toBe(`Journal (${label})\nEntry 1\nEntry 2\nEntry 3\n`);
        expect((await e2.buildHave()).heads[hostPeer.id]!).toBeGreaterThan(savedHeads[hostPeer.id]!);

        await e2.close();
      } finally {
        await store2.close();
      }
    };

    // 1. IndexedDbVfsStore round-trip
    const idb = createMiniIdbFactory();
    const keyRange = {
      bound: (lower: unknown, upper: unknown, lowerOpen?: boolean, upperOpen?: boolean) =>
        ({ lower, upper, lowerOpen, upperOpen }) as unknown as IDBKeyRange,
      lowerBound: (lower: unknown, open?: boolean) =>
        ({ lower, lowerOpen: open }) as unknown as IDBKeyRange,
    };
    await runPersistenceRoundTrip(
      'indexeddb',
      () => new IndexedDbVfsStore({ idb, keyRange, dbName: 'vfs-engine-reopen-test' }),
    );

    // 2. BunFileVfsStore round-trip (real disk WAL + checkpoint snapshot)
    const dir = testDirectory('vfs-engine-bunfile');
    tempDirs.push(dir);
    await runPersistenceRoundTrip('bun-file', () => new BunFileVfsStore({ baseDir: dir.path }));
  });

  test('rejects forged key-wrap chunks and chunks >14 KB anti-entropy responses cleanly across multiple pages', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    const wrapPkt = boot.packets.find((p): p is VfsKeyWrapPacket => p.kind === 'vfs-key-wrap')!;

    // Tamper signature on VfsKeyWrapPacket -> rejected immediately with VFS_INVALID_SIGNATURE.
    const forgedSig = (wrapPkt.chunk.signature[0] === 'A' ? 'B' : 'A') + wrapPkt.chunk.signature.slice(1);
    const forgedWrap: VfsKeyWrapPacket = {
      ...wrapPkt,
      chunk: { ...wrapPkt.chunk, signature: forgedSig },
    };
    await expectErrorCode(guest.acceptKeyWrap(forgedWrap, { roster }), 'VFS_INVALID_SIGNATURE');

    // Deliver authentic epoch packets to guest.
    await deliverKeyPackets(guest, boot.packets, roster);

    // Host creates 10 docs with ~2 KB each -> total exceeds 14 KB -> handleHave lazily streams 1 bounded page per call (B1)!
    for (let i = 0; i < 10; i++) {
      await host.createDoc({
        path: `doc-${i}.md`,
        content: `Doc ${i}: ${'x'.repeat(1800)}\n`,
        requestId: uuid(200 + i),
      });
    }

    let pagesSeen = 0;
    let cursor: string | undefined;
    while (true) {
      const have = await guest.buildHave(cursor !== undefined ? { cursor } : undefined);
      const resp = await host.handleHave(have);
      expect(resp.opsPages.length).toBe(1);
      const page = resp.opsPages[0]!;
      pagesSeen++;
      expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThanOrEqual(VFS_OPS_MAX_BYTES);
      expect(page.records.length).toBeLessThanOrEqual(64);
      const res = await guest.acceptOps(page, lookup);
      expect(res.rejected).toEqual([]);
      if (!page.more) break;
      expect(page.nextCursor).toBeDefined();
      cursor = page.nextCursor;
    }
    expect(pagesSeen).toBeGreaterThan(1);

    expect(guest.listDocs().length).toBe(10);
    expect(await guest.getFrontierHash()).toBe(await host.getFrontierHash());

    // Subsequent handleHave hits O(1) frontierHash fast-path with zero ops pages.
    const secondResp = await host.handleHave(await guest.buildHave());
    expect(secondResp.opsPages).toEqual([]);

    await host.close();
    await guest.close();
  });

  test('out-of-order remote DocOps drain buffered pendingOps immediately when parent arrives (even after local edits)', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    // Host creates doc (treeOp, op1, commit1), then patches it twice (op2 depends on op1; op3 depends on op2).
    const c1 = await host.createDoc({
      path: 'ooo.md',
      content: 'Line 1\n',
      requestId: uuid(300),
    });
    const c2 = await host.patchDoc({
      nodeIdOrPath: 'ooo.md',
      baseRev: c1.rev,
      hunks: [{ op: 'append', text: 'Line 2\n' }],
      requestId: uuid(301),
    });
    const c3 = await host.patchDoc({
      nodeIdOrPath: 'ooo.md',
      baseRev: c2.rev,
      hunks: [{ op: 'append', text: 'Line 3\n' }],
      requestId: uuid(302),
    });

    const treeOp = c1.outbound.find(r => r.objKind === VfsObjKind.TreeOp)!;
    const op1 = c1.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const op2 = c2.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const op3 = c3.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;

    // Deliver treeOp first, then deliver op3 and op2 BEFORE op1 (out of causal order!).
    await guest.acceptRecord(treeOp, lookup);
    const res3 = await guest.acceptRecord(op3, lookup);
    expect(res3.buffered).toBe(true);
    const res2 = await guest.acceptRecord(op2, lookup);
    expect(res2.buffered).toBe(true);
    expect(guest.readDoc('ooo.md').text).toBe('');

    // Now deliver op1 -> MUST immediately drain BOTH op2 and op3 in memory without reopen!
    const res1 = await guest.acceptRecord(op1, lookup);
    expect(res1.buffered).toBe(false);
    expect(guest.readDoc('ooo.md').text).toBe('Line 1\nLine 2\nLine 3\n');
    expect(guest.readDoc('ooo.md').rev).toBe(host.readDoc('ooo.md').rev);

    // Also verify a local patch while a remote child op is buffered does NOT discard pendingOps!
    const h4 = await host.patchDoc({
      nodeIdOrPath: 'ooo.md',
      baseRev: c3.rev,
      hunks: [{ op: 'append', text: 'Host 4\n' }],
      requestId: uuid(303),
    });
    const h5 = await host.patchDoc({
      nodeIdOrPath: 'ooo.md',
      baseRev: h4.rev,
      hunks: [{ op: 'append', text: 'Host 5\n' }],
      requestId: uuid(304),
    });
    const op4 = h4.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const op5 = h5.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;

    // Buffer op5 on Guest, then have Guest perform a local prepend edit BEFORE op4 arrives.
    expect((await guest.acceptRecord(op5, lookup)).buffered).toBe(true);
    await guest.patchDoc({
      nodeIdOrPath: 'ooo.md',
      baseRev: c3.rev,
      hunks: [{ op: 'prepend', text: 'Guest Header\n' }],
      requestId: uuid(305),
    });
    // Now deliver op4 -> op5 MUST still be in pendingOps and drain immediately!
    await guest.acceptRecord(op4, lookup);
    expect(guest.readDoc('ooo.md').text).toBe('Guest Header\nLine 1\nLine 2\nLine 3\nHost 4\nHost 5\n');

    await host.close();
    await guest.close();
  });

  test('deleteDoc / restoreDoc keep treeOp parents bounded to DAG frontier across >16 cycles (sync + reopen)', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const dir = testDirectory('vfs-engine-tree-frontier');
    tempDirs.push(dir);
    const hostStore1 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host1 } = await openEngineForPeer({ peer: hostPeer, store: hostStore1, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });

    const boot = await host1.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    const created = await host1.createDoc({
      path: 'cycled.md',
      content: 'Survives many delete/restore cycles',
      requestId: uuid(400),
    });

    // Perform 9 delete + restore cycles = 19 total tree ops (> 16 max parents limit!).
    let reqCounter = 401;
    for (let i = 0; i < 9; i++) {
      await host1.deleteDoc({ nodeIdOrPath: created.nodeId, requestId: uuid(reqCounter++), actorRole: 'human' });
      await host1.restoreDoc({ nodeIdOrPath: created.nodeId, requestId: uuid(reqCounter++), actorRole: 'human' });
    }

    // Replicate all 19 tree ops + commits to Guest via syncPair (zero rejections!).
    await syncPair(guest, host1, roster, lookup);
    expect(guest.readDoc('cycled.md').deleted).toBe(false);
    expect(guest.readDoc('cycled.md').text).toBe('Survives many delete/restore cycles');
    expect(await guest.getFrontierHash()).toBe(await host1.getFrontierHash());

    // Close and reopen Host from disk to prove validateTreeOpBodyShape accepts every persisted tree op!
    await host1.close();
    await hostStore1.close();

    const hostStore2 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host2 } = await openEngineForPeer({ peer: hostPeer, store: hostStore2, isHost: true });
    expect(host2.readDoc('cycled.md').deleted).toBe(false);
    expect(host2.readDoc('cycled.md').text).toBe('Survives many delete/restore cycles');
    expect(await host2.getFrontierHash()).toBe(await guest.getFrontierHash());

    await host2.close();
    await hostStore2.close();
    await guest.close();
  });

  test('chunks large (>12 KiB) createDoc/writeDoc ops safely across peers and rejects cross-doc nodeId replay', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    const largeV1 = `${'A'.repeat(12_000)}café🚀${'B'.repeat(12_000)}`;
    const created = await host.createDoc({ path: 'large.md', content: largeV1, requestId: uuid(501) });
    // Multiple chunked DocOps should be emitted so every individual signed op stays under 12 KiB.
    expect(created.outbound.filter(p => p.objKind === VfsObjKind.DocOp).length).toBeGreaterThanOrEqual(3);

    await syncPair(guest, host, roster, lookup);
    expect(guest.readDoc('large.md').text).toBe(largeV1);

    const largeV2 = `${'C'.repeat(15_000)}ção✅${'D'.repeat(10_000)}`;
    const updated = await host.writeDoc({ nodeIdOrPath: created.nodeId, content: largeV2, requestId: uuid(502) });
    expect(updated.outbound.filter(p => p.objKind === VfsObjKind.DocOp).length).toBeGreaterThanOrEqual(4);

    await syncPair(guest, host, roster, lookup);
    expect(guest.readDoc('large.md').text).toBe(largeV2);
    expect(await guest.getFrontierHash()).toBe(await host.getFrontierHash());

    // Tampering outer record.nodeId to target another document must be rejected by openSignedVfsOp!
    const docB = await host.createDoc({ path: 'other.md', content: 'other doc', requestId: uuid(503) });
    const docBOp = docB.outbound.find(p => p.objKind === VfsObjKind.DocOp)!;
    const tampered: VfsRecordPacket = { ...docBOp, nodeId: created.nodeId };
    await expect(guest.acceptRecord(tampered, lookup)).rejects.toMatchObject({ code: 'VFS_INVALID_ENVELOPE' });

    await host.close();
    await guest.close();
  });

  // -------------------------------------------------------------------------
  // Phase B Blocker, High & Medium Regression Tests
  // (N1, N2, N3, N4, N6, N8, B1, B2, B3, F2, H1, H3, H4, H5, M2, M3, M5/M6)
  // -------------------------------------------------------------------------

  test('N1 + M5/M6: createDoc and idle-doc edits succeed after room lamport > 10,000 and seq > 50,000, and catch-up accepts out-of-order lamports', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    // Create an early doc before room clocks advance.
    const idleDoc = await host.createDoc({ path: 'idle.md', content: 'Early content\n', requestId: uuid(601) });
    await deliverRecords([guest], idleDoc.outbound, lookup);

    // Advance both Host and Guest room-level clocks past 10,000 lamport and 50,000 seq (simulating
    // prior room activity on OTHER docs, while `idle.md`'s doc-local baseline remains at 3!).
    const hostInternal = host as unknown as { lamport: number; deviceSeq: number };
    hostInternal.lamport = 25_000;
    hostInternal.deviceSeq = 60_000;
    const guestInternal = guest as unknown as { lamport: number; maxSeqByDevice: Map<string, number> };
    guestInternal.lamport = 20_000;
    guestInternal.maxSeqByDevice.set(hostPeer.id, 55_000);

    // Creating a brand-new doc AND patching the idle doc MUST both succeed without lamport/seq-jump-exceeded!
    const lateDoc = await host.createDoc({
      path: 'post-10k.md',
      content: 'Created after 10k lamport & 50k seq\n',
      requestId: uuid(602),
    });
    expect(host.readDoc('post-10k.md').text).toBe('Created after 10k lamport & 50k seq\n');

    const idleEdit = await host.patchDoc({
      nodeIdOrPath: idleDoc.nodeId,
      baseRev: idleDoc.rev,
      hunks: [{ op: 'append', text: 'Updated after 10k room ops\n' }],
      requestId: uuid(603),
    });
    expect(host.readDoc('idle.md').text).toBe('Early content\nUpdated after 10k room ops\n');

    // Peer catches up via acceptOps (catchUpMode: true) across doc-local idle gap within bounded room jump!
    await syncPair(guest, host, roster, lookup);
    expect(guest.readDoc('post-10k.md').text).toBe('Created after 10k lamport & 50k seq\n');
    expect(guest.readDoc('idle.md').text).toBe('Early content\nUpdated after 10k room ops\n');
    expect(await guest.getFrontierHash()).toBe(await host.getFrontierHash());
    expect(lateDoc.outbound.length).toBe(3);
    expect(idleEdit.outbound.length).toBe(2);

    await host.close();
    await guest.close();
  });

  test('N2: expired pending causal ops are purged from recordsByCid/frontierHash/store so re-fetch applies and converges', async () => {
    let clock = 1_750_000_000_000;
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true, now: () => clock });
    const { engine: guest, roomStore: guestStore } = await openEngineForPeer({
      peer: guestPeer,
      pinnedHost: hostPeer.id,
      now: () => clock,
    });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    const c1 = await host.createDoc({ path: 'expire.md', content: 'Base\n', requestId: uuid(610) });
    const c2 = await host.patchDoc({
      nodeIdOrPath: 'expire.md',
      baseRev: c1.rev,
      hunks: [{ op: 'append', text: 'Child\n' }],
      requestId: uuid(611),
    });

    const treeOp = c1.outbound.find(r => r.objKind === VfsObjKind.TreeOp)!;
    const op1 = c1.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const op2 = c2.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;

    // Deliver treeOp and out-of-order op2 (missing parent op1) -> op2 buffers and enters store.
    await guest.acceptRecord(treeOp, lookup);
    const frontierBeforeOp2 = await guest.getFrontierHash();
    const res2 = await guest.acceptRecord(op2, lookup);
    expect(res2.buffered).toBe(true);
    expect(await guestStore.kvGet(vfsObjKey(ROOM_ID, op2.cid))).toBeDefined();
    expect(await guest.getFrontierHash()).not.toBe(frontierBeforeOp2);

    // Advance clock past VFS_PENDING_OP_TTL_MS (5 min): read-only getFrontierHash() MUST NOT prune
    // outside serialized operations (R2-M2), while serialized pruneExpiredPending() purges op2 cleanly!
    clock += VFS_PENDING_OP_TTL_MS + 1_000;
    expect(await guestStore.kvGet(vfsObjKey(ROOM_ID, op2.cid))).toBeDefined();
    await guest.pruneExpiredPending();
    const haveAfterExpiry = await guest.buildHave();
    expect(haveAfterExpiry.frontierHash).toBe(frontierBeforeOp2);
    expect(await guestStore.kvGet(vfsObjKey(ROOM_ID, op2.cid))).toBeUndefined();

    // Now sync with Host -> op1 AND resent op2 BOTH apply cleanly (not falsely treated as duplicate!), converging!
    await syncPair(guest, host, roster, lookup);
    expect(guest.readDoc('expire.md').text).toBe('Base\nChild\n');
    expect(await guest.getFrontierHash()).toBe(await host.getFrontierHash());
    expect(op1.cid).not.toBe(op2.cid);

    await host.close();
    await guest.close();
  });

  test('N3 + R2-B2: hard compaction compacts in-memory log, seals compact snapshot, retains op:* records for late joiners & reopens cleanly', async () => {
    expect(VFS_OP_COMPACTION_CEILING).toBe(20_000);
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });

    const dir = testDirectory('vfs-engine-n3-compact');
    tempDirs.push(dir);

    const store1 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host1, roomStore: roomStore1 } = await openEngineForPeer({
      peer: hostPeer,
      store: store1,
      isHost: true,
      maxAppliedOpsPerDoc: 10,
    });
    await host1.bootstrapEpoch1(roster);

    const created = await host1.createDoc({ path: 'compact.md', content: 'L0\n', requestId: uuid(620) });
    let rev = created.rev;
    for (let i = 1; i <= 18; i++) {
      const p = await host1.patchDoc({
        nodeIdOrPath: created.nodeId,
        baseRev: rev,
        hunks: [{ op: 'append', text: `L${i}\n` }],
        requestId: uuid(620 + i),
      });
      rev = p.rev;
    }

    const expectedLines = Array.from({ length: 19 }, (_, i) => `L${i}`).join('\n') + '\n';
    expect(host1.readDoc('compact.md').text).toBe(expectedLines);
    // Compact snapshot must have been written and older snapshots pruned to <= 2.
    const snaps = await roomStore1.kvScanPrefix(vfsSnapPrefix(ROOM_ID, created.nodeId));
    expect(snaps.length).toBeGreaterThanOrEqual(1);
    expect(snaps.length).toBeLessThanOrEqual(2);
    // R2-B2: Compaction drops ONLY in-memory op log; signed `op:*` records STAY persisted for late-joiner wire sync!
    const remainingOps = await roomStore1.kvScanPrefix(`vfs:v1:${ROOM_ID}:op:${created.nodeId}:`);
    expect(remainingOps.length).toBe(39);

    const revBeforeReopen = host1.readDoc('compact.md').rev;
    await host1.checkpoint();
    await host1.close();
    await store1.close();

    // Reopen from disk -> compacted doc restores exact text/rev and remains writable!
    const store2 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host2 } = await openEngineForPeer({
      peer: hostPeer,
      store: store2,
      isHost: true,
      maxAppliedOpsPerDoc: 10,
    });
    expect(host2.readDoc('compact.md').text).toBe(expectedLines);
    expect(host2.readDoc('compact.md').rev).toBe(revBeforeReopen);

    const afterReopen = await host2.patchDoc({
      nodeIdOrPath: 'compact.md',
      baseRev: revBeforeReopen,
      hunks: [{ op: 'append', text: 'Post-reopen\n' }],
      requestId: uuid(699),
    });
    expect(afterReopen.replayed).toBe(false);
    expect(host2.readDoc('compact.md').text).toBe(`${expectedLines}Post-reopen\n`);

    await host2.close();
    await store2.close();
  });

  test('N4: acceptRecord validates inbound DocOps in-place with ZERO FugueMaxDoc.clone() calls', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    const created = await host.createDoc({ path: 'noclone.md', content: 'Hello\n', requestId: uuid(640) });
    const patched = await host.patchDoc({
      nodeIdOrPath: 'noclone.md',
      baseRev: created.rev,
      hunks: [{ op: 'append', text: 'World\n' }],
      requestId: uuid(641),
    });

    const origClone = FugueMaxDoc.prototype.clone;
    let cloneCalls = 0;
    FugueMaxDoc.prototype.clone = function (...args) {
      cloneCalls++;
      return origClone.apply(this, args);
    };
    try {
      await deliverRecords([guest], [...created.outbound, ...patched.outbound], lookup);
      expect(cloneCalls).toBe(0);
      expect(guest.readDoc('noclone.md').text).toBe('Hello\nWorld\n');
    } finally {
      FugueMaxDoc.prototype.clone = origClone;
    }

    await host.close();
    await guest.close();
  });

  test('N6 + H3: pending-cap overflow rejects BEFORE persisting, pre-create ops buffer with zero orphan KV, and per-member Hot KV cap isolates members', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    // 1. Unknown/pre-create nodeId DocOp & Commit buffer cleanly in memory (R2-B4) with ZERO persisted orphan KV entries!
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest, roomStore: guestStore } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    const created = await host.createDoc({ path: 'never-sent-create.md', content: 'Secret\n', requestId: uuid(650) });
    const docOpOnly = created.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const commitOnly = created.outbound.find(r => r.objKind === VfsObjKind.Commit)!;

    const defDoc = await guest.acceptRecord(docOpOnly, lookup);
    const defCommit = await guest.acceptRecord(commitOnly, lookup);
    expect(defDoc).toMatchObject({ accepted: false, buffered: true, deferred: true });
    expect(defCommit).toMatchObject({ accepted: false, buffered: true, deferred: true });
    expect(guest.listDocs({ includeDeleted: true })).toEqual([]);
    expect(await guestStore.kvGet(vfsObjKey(ROOM_ID, docOpOnly.cid))).toBeUndefined();
    expect(await guestStore.kvGet(vfsObjKey(ROOM_ID, commitOnly.cid))).toBeUndefined();

    // Deliver the missing `create` TreeOp -> drains & applies both deferred records!
    const createTree = created.outbound.find(r => r.objKind === VfsObjKind.TreeOp)!;
    const createRes = await guest.acceptRecord(createTree, lookup);
    expect(createRes.accepted).toBe(true);
    expect(createRes.drainedOrphans).toBe(2);
    expect(guest.readDoc('never-sent-create.md').text).toBe('Secret\n');

    // 2. N6: Pending-cap overflow (65th buffered op for member) rejects BEFORE writeBeforePublish (0 KV writes!).
    const baseDoc = await host.createDoc({ path: 'pending-cap.md', content: 'Root\n', requestId: uuid(651) });
    const baseTree = baseDoc.outbound.find(r => r.objKind === VfsObjKind.TreeOp)!;
    await guest.acceptRecord(baseTree, lookup);

    // Generate 65 chained patches on Host (all depending on baseDoc's DocOp which Guest never receives).
    const chainedDocOps: VfsRecordPacket[] = [];
    let curRev = baseDoc.rev;
    for (let i = 0; i < 65; i++) {
      const p = await host.patchDoc({
        nodeIdOrPath: baseDoc.nodeId,
        baseRev: curRev,
        hunks: [{ op: 'append', text: `p${i}\n` }],
        requestId: uuid(700 + i),
      });
      curRev = p.rev;
      chainedDocOps.push(p.outbound.find(r => r.objKind === VfsObjKind.DocOp)!);
    }

    // First 64 buffer cleanly; 65th MUST fail BEFORE writing to store!
    for (let i = 0; i < 64; i++) {
      const r = await guest.acceptRecord(chainedDocOps[i]!, lookup);
      expect(r.buffered).toBe(true);
    }
    const op65 = chainedDocOps[64]!;
    const statsBefore65 = await guestStore.stats();
    await expect(guest.acceptRecord(op65, lookup)).rejects.toThrow(/pending|limit/i);
    const statsAfter65 = await guestStore.stats();
    expect(statsAfter65.hotKvBytes).toBe(statsBefore65.hotKvBytes);
    expect(await guestStore.kvGet(vfsObjKey(ROOM_ID, op65.cid))).toBeUndefined();

    await host.close();
    await guest.close();

    // 3. H3: Per-member Hot KV fairness cap stops one member from filling room Hot KV for others!
    const memStore = new MemoryVfsStore();
    const tightRoom = await memStore.openRoom(ROOM_ID, { hotKvMaxBytes: 18 * 1024 }); // 40% per-member fair share (~7.2 KiB)
    const { engine: quotaHost } = await openEngineForPeer({
      peer: hostPeer,
      store: memStore,
      roomStore: tightRoom,
      isHost: true,
    });
    const { engine: quotaGuest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot2 = await quotaHost.bootstrapEpoch1(roster);
    await deliverKeyPackets(quotaGuest, boot2.packets, roster);

    // Host fills up to its 50% share (~7 KiB) and then hits VFS_STORAGE_QUOTA!
    let hitQuota = false;
    for (let i = 0; i < 12; i++) {
      try {
        await quotaHost.createDoc({
          path: `h-${i}.md`,
          content: 'H'.repeat(900),
          requestId: uuid(800 + i),
        });
      } catch (err) {
        expect(err).toBeInstanceOf(VfsError);
        expect((err as VfsError).code).toBe('VFS_STORAGE_QUOTA');
        hitQuota = true;
        break;
      }
    }
    expect(hitQuota).toBe(true);

    // Guest's share is completely untouched — Guest can still write and replicate into quotaHost!
    const guestDoc = await quotaGuest.createDoc({
      path: 'guest-fair.md',
      content: 'Guest still fits in its 50% share!',
      requestId: uuid(850),
    });
    await deliverRecords([quotaHost], guestDoc.outbound, lookup);
    expect(quotaHost.readDoc('guest-fair.md').text).toBe('Guest still fits in its 50% share!');

    await quotaHost.close();
    await quotaGuest.close();
  });

  test('N8 + H5: split-brain equivocation across two peers converges bit-for-bit via handleHave conflict resolution', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const evilPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const peerBIdentity = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, evilPeer, peerBIdentity] });
    const lookup = makeSignerLookup(roster);

    const { engine: peerA } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: peerB } = await openEngineForPeer({ peer: peerBIdentity, pinnedHost: hostPeer.id });
    // Two independent clones of `evilPeer` to mint two conflicting DocOps at the exact same `(deviceId, seq, counterStart)`.
    const { engine: evil1 } = await openEngineForPeer({ peer: evilPeer, pinnedHost: hostPeer.id });
    const { engine: evil2 } = await openEngineForPeer({ peer: evilPeer, pinnedHost: hostPeer.id });

    const boot = await peerA.bootstrapEpoch1(roster);
    for (const target of [peerB, evil1, evil2]) {
      await deliverKeyPackets(target, boot.packets, roster);
    }

    const base = await peerA.createDoc({ path: 'eq.md', content: 'Start\n', requestId: uuid(660) });
    await deliverRecords([peerB, evil1, evil2], base.outbound, lookup);

    const eqA = await evil1.patchDoc({
      nodeIdOrPath: base.nodeId,
      baseRev: base.rev,
      hunks: [{ op: 'append', text: 'Branch-ALPHA\n' }],
      requestId: uuid(661),
    });
    const eqB = await evil2.patchDoc({
      nodeIdOrPath: base.nodeId,
      baseRev: base.rev,
      hunks: [{ op: 'append', text: 'Branch-BETA\n' }],
      requestId: uuid(662),
    });
    const opA = eqA.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const opB = eqB.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    expect(opA.seq).toBe(opB.seq);
    expect(opA.cid).not.toBe(opB.cid);

    // Split-brain delivery: Peer A ONLY gets opA, Peer B ONLY gets opB!
    await peerA.acceptRecord(opA, lookup);
    await peerB.acceptRecord(opB, lookup);
    expect(peerA.readDoc('eq.md').text).toBe('Start\nBranch-ALPHA\n');
    expect(peerB.readDoc('eq.md').text).toBe('Start\nBranch-BETA\n');
    expect(await peerA.getFrontierHash()).not.toBe(await peerB.getFrontierHash());

    // Neither peer has advertised conflictIds yet, yet both have identical `heads[evilPeer.id]` -> syncPair MUST converge!
    await syncPair(peerA, peerB, roster, lookup);

    expect(await peerA.getFrontierHash()).toBe(await peerB.getFrontierHash());
    expect(peerA.readDoc('eq.md').text).toBe(peerB.readDoc('eq.md').text);
    expect(peerA.readDoc('eq.md').rev).toBe(peerB.readDoc('eq.md').rev);
    expect(peerA.readDoc('eq.md').updatedAt).toBe(peerB.readDoc('eq.md').updatedAt);
    expect(peerA.readDoc('eq.md').updatedBy).toBe(peerB.readDoc('eq.md').updatedBy);
    expect((await peerA.buildHave()).conflictIds?.length).toBe(2);
    expect((await peerB.buildHave()).conflictIds?.length).toBe(2);

    await peerA.close();
    await peerB.close();
    await evil1.close();
    await evil2.close();
  });

  test('B1 + B2: handleHave reads ONLY O(page) entries from store.kvGet and skips oversized stored records without breaking sync', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const memStore = new MemoryVfsStore();
    const rawHostRoom = await memStore.openRoom(ROOM_ID);
    let objKvGetCount = 0;
    const spiedHostRoom: VfsRoomStore = {
      ...rawHostRoom,
      get roomId() { return rawHostRoom.roomId; },
      get kind() { return rawHostRoom.kind; },
      get quotas() { return rawHostRoom.quotas; },
      get isFenced() { return rawHostRoom.isFenced; },
      kvGet: async (key: string) => {
        if (key.includes(':obj:')) objKvGetCount++;
        return rawHostRoom.kvGet(key);
      },
      kvPut: (k, v) => rawHostRoom.kvPut(k, v),
      kvPutIfAbsent: (k, v) => rawHostRoom.kvPutIfAbsent(k, v),
      kvDelete: k => rawHostRoom.kvDelete(k),
      kvScanPrefix: (p, o) => rawHostRoom.kvScanPrefix(p, o),
      putBlock: (c, b, o) => rawHostRoom.putBlock(c, b, o),
      getBlock: c => rawHostRoom.getBlock(c),
      hasBlock: c => rawHostRoom.hasBlock(c),
      deleteBlock: c => rawHostRoom.deleteBlock(c),
      checkpoint: () => rawHostRoom.checkpoint(),
      stats: () => rawHostRoom.stats(),
      close: () => rawHostRoom.close(),
    };

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, store: memStore, roomStore: spiedHostRoom, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    // Create 20 docs = 60 records (> 45 KB total).
    const createdDocs = [];
    for (let i = 0; i < 20; i++) {
      createdDocs.push(
        await host.createDoc({
          path: `page-${i.toString().padStart(2, '0')}.md`,
          content: `Payload ${i}: ${'Z'.repeat(1400)}`,
          requestId: uuid(900 + i),
        }),
      );
    }

    // B1: First handleHave MUST read ONLY page 1 + 1 peek record from `store.kvGet`, NOT all 60 records!
    objKvGetCount = 0;
    const resp1 = await host.handleHave(await guest.buildHave());
    expect(resp1.opsPages.length).toBe(1);
    const page1 = resp1.opsPages[0]!;
    expect(page1.more).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    expect(objKvGetCount).toBeLessThanOrEqual(page1.records.length + 1);
    expect(objKvGetCount).toBeLessThan(25);

    // B2: Corrupt one stored record to 15 KiB (> 14,000 B page ceiling) -> handleHave skips & logs without throwing!
    const victimDocOp = createdDocs[0]!.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    await rawHostRoom.kvPut(vfsObjKey(ROOM_ID, victimDocOp.cid), new Uint8Array(15_000));
    const skipped: Array<{ cid: string; reason: VfsOpsSkipReason }> = [];
    let cursor: string | undefined;
    let totalAccepted = 0;
    for (let round = 0; round < 32; round++) {
      const resp = await host.handleHave(await guest.buildHave(cursor ? { cursor } : undefined), {
        onSkip: (rec, _bytes, reason) => skipped.push({ cid: rec.cid, reason }),
      });
      if (resp.opsPages.length === 0) break;
      const page = resp.opsPages[0]!;
      const res = await guest.acceptOps(page, lookup);
      expect(res.rejected).toEqual([]);
      totalAccepted += res.applied;
      if (!page.more) break;
      cursor = page.nextCursor;
    }
    expect(skipped.some(s => s.cid === victimDocOp.cid && s.reason === 'oversize')).toBe(true);
    expect(totalAccepted).toBeGreaterThanOrEqual(55); // All healthy sibling records synced cleanly!

    await host.close();
    await guest.close();
  });

  test('B3: adversarial agent cannot hijack human nodeId with lamport-1 create (even racing to third peer) or soft-delete it', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, agentPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: observer } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(observer, boot.packets, roster);
    await deliverKeyPackets(agent, boot.packets, roster);

    const humanDoc = await host.createDoc({
      path: 'important.md',
      content: 'Protected human document',
      requestId: uuid(950),
    });

    // Verify legitimate create binds nodeId to creator + opId.
    const humanCreateRec = humanDoc.outbound.find(r => r.objKind === VfsObjKind.TreeOp)!;
    expect(humanDoc.nodeId).toBe(await deriveCreatorBoundNodeId(ROOM_ID, HOST_MEMBER, humanCreateRec.opId));

    // Malicious agent crafts a lamport-1 `create` TreeOp targeting the human's `nodeId`!
    const roomKey = agent.keyring.getKey(1)!;
    const spoofedCreateBody: VfsTreeOpBody = {
      v: 1,
      kind: 'vfs-tree-op',
      roomId: ROOM_ID,
      nodeId: humanDoc.nodeId,
      opId: crypto.randomUUID().toLowerCase(),
      deviceId: agentPeer.id,
      memberId: AGENT_MEMBER,
      epoch: 1,
      seq: 1,
      lamport: 1,
      at: Date.now(),
      visibility: 'room',
      parents: [],
      action: { t: 'create', nodeKind: 'doc', parentId: VFS_ROOT_DIR_ID, path: 'hijacked.md', mime: 'text/plain' },
    };
    const sealedSpoof = await sealSignedVfsOp({
      body: spoofedCreateBody,
      objKind: VfsObjKind.TreeOp,
      roomKey,
      sign: agentPeer.sign,
    });
    const spoofPacket: VfsRecordPacket = {
      kind: 'vfs-record',
      v: 1,
      roomId: ROOM_ID,
      epoch: 1,
      objKind: VfsObjKind.TreeOp,
      nodeId: humanDoc.nodeId,
      deviceId: agentPeer.id,
      seq: 1,
      opId: spoofedCreateBody.opId,
      cid: sealedSpoof.cid,
      env: Buffer.from(sealedSpoof.envelope.bytes).toString('base64'),
    };

    // 1. Host (which already holds the doc) rejects the duplicate create!
    await expectErrorCode(host.acceptRecord(spoofPacket, lookup), 'VFS_UNAUTHORIZED');
    // 2. Observer (which has NOT even received humanDoc yet!) ALSO rejects because nodeId is not bound to AGENT_MEMBER!
    await expectErrorCode(observer.acceptRecord(spoofPacket, lookup), 'VFS_UNAUTHORIZED');

    // Now deliver humanDoc to observer & agent -> human remains creator and agent delete is rejected.
    await deliverRecords([observer, agent], humanDoc.outbound, lookup);
    expect(observer.readDoc('important.md').createdBy).toBe(HOST_MEMBER);
    await expectErrorCode(
      agent.deleteDoc({ nodeIdOrPath: humanDoc.nodeId, requestId: uuid(951), actorRole: 'agent' }),
      'VFS_UNAUTHORIZED',
    );

    await host.close();
    await observer.close();
    await agent.close();
  });

  test('F2: requestId reuse with different operation, target, or content throws 409 VFS_REQUEST_ID_CONFLICT across all mutations', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    await host.bootstrapEpoch1(roster);

    const reqCreate = uuid(960);
    const created = await host.createDoc({ path: 'a.md', content: 'One\n', requestId: reqCreate });
    // Exact replay -> idempotent ok
    const replayedCreate = await host.createDoc({ path: 'a.md', content: 'One\n', requestId: reqCreate });
    expect(replayedCreate.replayed).toBe(true);
    // Same requestId, different path -> 409 VFS_REQUEST_ID_CONFLICT
    await expectErrorCode(
      host.createDoc({ path: 'b.md', content: 'One\n', requestId: reqCreate }),
      'VFS_REQUEST_ID_CONFLICT',
    );
    // Same requestId, different operation (writeDoc) -> 409 VFS_REQUEST_ID_CONFLICT
    await expectErrorCode(
      host.writeDoc({ nodeIdOrPath: 'a.md', content: 'Two\n', requestId: reqCreate }),
      'VFS_REQUEST_ID_CONFLICT',
    );
    // Same requestId, deleteDoc -> 409 VFS_REQUEST_ID_CONFLICT
    await expectErrorCode(
      host.deleteDoc({ nodeIdOrPath: 'a.md', requestId: reqCreate }),
      'VFS_REQUEST_ID_CONFLICT',
    );

    // Distinct requestId works normally
    const written = await host.writeDoc({
      nodeIdOrPath: 'a.md',
      baseRev: created.rev,
      content: 'Two\n',
      requestId: uuid(961),
    });
    expect(written.replayed).toBe(false);
    // Reusing write requestId with different content -> 409 VFS_REQUEST_ID_CONFLICT
    await expectErrorCode(
      host.writeDoc({
        nodeIdOrPath: 'a.md',
        baseRev: created.rev,
        content: 'Three\n',
        requestId: uuid(961),
      }),
      'VFS_REQUEST_ID_CONFLICT',
    );

    await host.close();
  });

  test('H1: host-signed revocationCutoffs allow newcomers to accept pre-revocation ops and reject post-revocation ops', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const revokedPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const newcomerPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });

    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, revokedPeer] });
    const lookupV1 = makeSignerLookup(rosterV1);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: revoked } = await openEngineForPeer({ peer: revokedPeer, pinnedHost: hostPeer.id });
    const { engine: newcomer } = await openEngineForPeer({ peer: newcomerPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(rosterV1);
    await deliverKeyPackets(revoked, boot.packets, rosterV1);

    // Before revocation, revokedPeer writes `legit-pre.md` and syncs to Host.
    const preDoc = await revoked.createDoc({
      path: 'legit-pre.md',
      content: 'Written before revocation',
      requestId: uuid(970),
    });
    await deliverRecords([host], preDoc.outbound, lookupV1);
    expect(host.readDoc('legit-pre.md').text).toBe('Written before revocation');

    // Host revokes revokedPeer, admits newcomerPeer, and rotates to Epoch 2 (auto-signing revocationCutoffs!).
    const rosterV2 = await buildRoster({
      version: 2,
      prev: rosterV1,
      host: hostPeer,
      peers: [hostPeer, newcomerPeer],
      removed: [{ id: revokedPeer.id, at: 1_750_000_060_000, revoked: true }],
    });
    const rot = await host.rotateEpoch(rosterV2);
    expect(rot.record.header.body.revocationCutoffs?.[revokedPeer.id]?.seq).toBe(3);

    // After revocation, rogue revokedPeer (still holding Epoch 1) writes `rogue-post.md` (seq 4..6)!
    const postDoc = await revoked.createDoc({
      path: 'rogue-post.md',
      content: 'Written AFTER revocation',
      requestId: uuid(971),
    });

    // Newcomer receives Epochs 1 & 2 via createKeyGrantPackets and syncs with Host using rosterV2 lookup!
    const newcomerEntry = rosterV2.body.devices.find(d => d.id === newcomerPeer.id)!;
    const grants = await host.createKeyGrantPackets(newcomerEntry, rosterV2);
    for (const pkt of grants) {
      await newcomer.acceptKeyGrant(pkt, { roster: rosterV2 });
    }
    const knownPeers = new Map([
      [hostPeer.id, hostPeer],
      [revokedPeer.id, revokedPeer],
      [newcomerPeer.id, newcomerPeer],
    ]);
    const lookupV2 = makeSignerLookup(rosterV2, knownPeers);

    // Newcomer syncs pre-revocation history from Host -> ACCEPTS `legit-pre.md` and converges identically!
    await syncPair(newcomer, host, rosterV2, lookupV2);
    expect(newcomer.readDoc('legit-pre.md').text).toBe('Written before revocation');
    expect(await newcomer.getFrontierHash()).toBe(await host.getFrontierHash());

    // Both Host and Newcomer REJECT rogue post-revocation records!
    await expectErrorCode(host.acceptRecord(postDoc.outbound[0]!, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');
    await expectErrorCode(newcomer.acceptRecord(postDoc.outbound[0]!, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');
    expect(newcomer.listDocs().map(d => d.path)).toEqual(['legit-pre.md']);

    await host.close();
    await revoked.close();
    await newcomer.close();
  });

  test('H4: rotatedRevokedIds & grantedDevices persist across reopen and 25-epoch createKeyGrantPackets splits <= 18 KB', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const revokedPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const newcomerPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });

    const dir = testDirectory('vfs-engine-h4-persist');
    tempDirs.push(dir);
    const store1 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host1 } = await openEngineForPeer({ peer: hostPeer, store: store1, isHost: true });

    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, revokedPeer] });
    await host1.bootstrapEpoch1(rosterV1);
    const docEp1 = await host1.createDoc({ path: 'ep1.md', content: 'Epoch 1 secret', requestId: uuid(980) });

    // Rotate 34 times (reaching Epoch 35!) with revokedPeer in removed starting at v2.
    // Because R2-B5 only signs each revoked device once (on Epoch 2), epoch headers stay lean,
    // so 35 epochs exceed the 18 KB single-grant ceiling and split across >= 2 packets!
    let prevRoster = rosterV1;
    let activeRoster = await buildRoster({
      version: 2,
      prev: prevRoster,
      host: hostPeer,
      peers: [hostPeer, newcomerPeer],
      removed: [{ id: revokedPeer.id, at: 1_750_000_070_000, revoked: true }],
    });
    await host1.rotateEpoch(activeRoster);
    for (let ep = 3; ep <= 35; ep++) {
      prevRoster = activeRoster;
      activeRoster = await buildRoster({
        version: ep,
        prev: prevRoster,
        host: hostPeer,
        peers: [hostPeer, newcomerPeer],
        removed: [{ id: revokedPeer.id, at: 1_750_000_070_000, revoked: true }],
      });
      await host1.rotateEpoch(activeRoster);
    }
    expect(host1.keyring.activeEpoch).toBe(35);
    const docEp35 = await host1.createDoc({ path: 'ep35.md', content: 'Epoch 35 secret', requestId: uuid(981) });
    await host1.checkpoint();
    await host1.close();
    await store1.close();

    // Reopen Host -> keyring sync state MUST remember revokedPeer was already rotated & newcomer was granted!
    const store2 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host2 } = await openEngineForPeer({ peer: hostPeer, store: store2, isHost: true });
    expect(host2.keyring.activeEpoch).toBe(35);
    expect(host2.keyring.hasRotatedRevoked(revokedPeer.id)).toBe(true);
    expect(host2.keyring.getGrantedDevice(newcomerPeer.id)?.epoch).toBe(35);

    // Multi-packet key grant for 35 epochs splits across >= 2 packets, EACH strictly <= 18,000 B!
    const newcomerEntry = activeRoster.body.devices.find(d => d.id === newcomerPeer.id)!;
    const grantPackets = await host2.createKeyGrantPackets(newcomerEntry, activeRoster);
    expect(grantPackets.length).toBeGreaterThanOrEqual(2);
    for (const pkt of grantPackets) {
      expect(new TextEncoder().encode(JSON.stringify(pkt)).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
    }

    // Newcomer applies grant packets in REVERSE order and decrypts BOTH Epoch 1 and Epoch 35 docs!
    const { engine: newcomer } = await openEngineForPeer({ peer: newcomerPeer, pinnedHost: hostPeer.id });
    for (const pkt of [...grantPackets].reverse()) {
      await newcomer.acceptKeyGrant(pkt, { roster: activeRoster });
    }
    expect(newcomer.keyring.listEpochs()).toHaveLength(35);
    const lookup = makeSignerLookup(activeRoster);
    await deliverRecords([newcomer], [...docEp1.outbound, ...docEp35.outbound], lookup);
    expect(newcomer.readDoc('ep1.md').text).toBe('Epoch 1 secret');
    expect(newcomer.readDoc('ep35.md').text).toBe('Epoch 35 secret');

    await host2.close();
    await store2.close();
    await newcomer.close();
  });

  test('a rotation batch that fills the header budget still fits in a newcomer key grant', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const newcomerPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });
    const cids = (n: number, ch: string) =>
      Array.from({ length: n }, (_, i) => (ch.repeat(60) + i.toString(16).padStart(4, '0')).slice(0, 64)).sort();
    const removedA = '0'.repeat(63) + 'a';
    const removedB = '0'.repeat(63) + 'b';

    // Two removed devices with exact CID lists: the batcher packs both into one epoch header as long
    // as the header estimate stays under its budget. Try every size of the second list, so the
    // largest header the batcher allows is the one that must still fit in a key grant.
    let largestHeaderBytes = 0;
    for (let k = 1; k <= 128; k++) {
      const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
      await host.bootstrapEpoch1(rosterV1);
      const rosterV2 = await buildRoster({
        version: 2,
        prev: rosterV1,
        host: hostPeer,
        peers: [hostPeer, newcomerPeer],
        removed: [
          { id: removedA, at: 1_750_000_090_000, revoked: true },
          { id: removedB, at: 1_750_000_090_001, revoked: true },
        ],
      });
      const rotated = await host.rotateEpoch(rosterV2, {
        revocationCutoffs: {
          [removedA]: { seq: 128, lamport: 9, exactCids: cids(128, 'a') },
          [removedB]: { seq: k, lamport: 9, exactCids: cids(k, 'b') },
        },
      });
      const newcomerEntry = rosterV2.body.devices.find(d => d.id === newcomerPeer.id)!;
      const grants = await host.createKeyGrantPackets(newcomerEntry, rosterV2);
      for (const pkt of [...rotated.packets, ...grants]) {
        expect(utf8Bytes(JSON.stringify(pkt)).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
      }
      if (rotated.epoch === 2) {
        const header = rotated.packets.find(p => p.kind === 'vfs-key-epoch')!;
        largestHeaderBytes = Math.max(largestHeaderBytes, utf8Bytes(JSON.stringify(header)).byteLength);
        const { engine: newcomer } = await openEngineForPeer({ peer: newcomerPeer, pinnedHost: hostPeer.id });
        for (const pkt of grants) await newcomer.acceptKeyGrant(pkt, { roster: rosterV2 });
        expect(newcomer.keyring.listEpochs()).toEqual([1, 2]);
        await newcomer.close();
      }
      await host.close();
      if (rotated.epoch > 2) break; // the batcher has started splitting into a second epoch
    }
    // The loop reached the batcher's real limit (a header within 2 KB of the packet cap).
    expect(largestHeaderBytes).toBeGreaterThan(VFS_KEY_PACKET_MAX_BYTES - 2_048);
  }, 120_000);

  test('M2: buildHave advertises haveSeqs above a seq hole and handleHave skips already-held seqs', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    const doc1 = await host.createDoc({ path: 'd1.md', content: '1', requestId: uuid(990) }); // seqs 1..3
    const doc2 = await host.createDoc({ path: 'd2.md', content: '2', requestId: uuid(991) }); // seqs 4..6 (hole!)
    const doc3 = await host.createDoc({ path: 'd3.md', content: '3', requestId: uuid(992) }); // seqs 7..9

    // Deliver Doc 1 and Doc 3 to Guest, leaving a hole at Doc 2 (seqs 4..6).
    await deliverRecords([guest], [...doc1.outbound, ...doc3.outbound], lookup);
    const have = await guest.buildHave();
    expect(have.heads[hostPeer.id]).toBe(3);
    expect(have.haveSeqs?.[hostPeer.id]).toEqual([7, 8, 9]);
    expect(have.haveSeqRanges?.[hostPeer.id]).toEqual([[7, 9]]);

    // Host answers handleHave -> MUST send ONLY seqs 4, 5, 6 (NOT re-send 7, 8, 9)!
    const resp = await host.handleHave(have);
    expect(resp.opsPages.length).toBe(1);
    const sentSeqs = resp.opsPages[0]!.records.map(r => r.seq).sort((a, b) => a - b);
    expect(sentSeqs).toEqual([4, 5, 6]);
    expect(doc2.outbound.map(r => r.seq).sort((a, b) => a - b)).toEqual([4, 5, 6]);

    await guest.acceptOps(resp.opsPages[0]!, lookup, { catchUpMode: true });
    expect(await guest.getFrontierHash()).toBe(await host.getFrontierHash());

    await host.close();
    await guest.close();
  });

  test('M3: VfsEditCoalescer batches rapid live edits into single writes and flushes on debounce, transport switch, and close', async () => {
    let clock = 50_000;
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });

    const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
    const flushes: Array<{ text: string; reason: string }> = [];
    const coalescedOutbound: Array<{ count: number; reason: string }> = [];

    const { engine: host } = await openEngineForPeer({
      peer: hostPeer,
      isHost: true,
      now: () => clock,
      coalesce: {
        transport: 'webrtc',
        setTimer: (fn, delay) => {
          const entry = { fn, delay, cleared: false };
          timers.push(entry);
          return entry;
        },
        clearTimer: handle => {
          (handle as { cleared: boolean }).cleared = true;
        },
        onLiveFlush: (res, reason) => {
          flushes.push({ text: host.readDoc(res.nodeId).text, reason });
        },
        onCoalescedOutbound: (packets, _res, reason) => {
          coalescedOutbound.push({ count: packets.length, reason });
        },
      },
    });
    await host.bootstrapEpoch1(roster);
    const created = await host.createDoc({ path: 'live.md', content: 'Hi', requestId: uuid(995) });

    // Queue 4 rapid keystroke edits within 100 ms -> coalesced, ZERO commits written yet!
    host.enqueueLiveEdit(created.nodeId, { op: 'insert', index: 2, text: ' ' });
    clock += 40;
    host.enqueueLiveEdit(created.nodeId, { op: 'insert', index: 3, text: 't' });
    clock += 40;
    host.enqueueLiveEdit(created.nodeId, { op: 'insert', index: 4, text: 'h' });
    clock += 40;
    host.enqueueLiveEdit(created.nodeId, { op: 'insert', index: 5, text: 'ere!' });
    expect(host.pendingLiveEditCount(created.nodeId)).toBe(4);
    expect(host.history('live.md')).toHaveLength(1);
    expect(timers.at(-1)!.delay).toBe(300); // WebRTC debounce interval

    // Fire debounce timer -> emits ONE single coalesced write & invokes onCoalescedOutbound!
    clock += 300;
    timers.at(-1)!.fn();
    // The timer only queues the flush on the engine's write queue. flushLiveEdits() queues behind it, so it
    // resolves once that flush has written; with no edits left it writes nothing of its own.
    expect(await host.flushLiveEdits()).toEqual([]);
    expect(host.pendingLiveEditCount(created.nodeId)).toBe(0);
    expect(host.readDoc('live.md').text).toBe('Hi there!');
    expect(host.history('live.md')).toHaveLength(2);
    expect(flushes).toEqual([{ text: 'Hi there!', reason: 'debounce' }]);
    expect(coalescedOutbound).toEqual([{ count: 2, reason: 'debounce' }]);

    // Switch to relay transport -> uses 1,000 ms interval, and close() flushes remaining edits cleanly!
    host.setTransportMode('relay');
    expect(host.getTransportMode()).toBe('relay');
    host.enqueueLiveEdit('live.md', { op: 'insert', index: 9, text: ' (relay)' });
    expect(timers.at(-1)!.delay).toBe(1_000);
    await host.close();
    expect(flushes).toEqual([
      { text: 'Hi there!', reason: 'debounce' },
      { text: 'Hi there! (relay)', reason: 'close' },
    ]);
    expect(coalescedOutbound).toEqual([
      { count: 2, reason: 'debounce' },
      { count: 2, reason: 'close' },
    ]);
  });

  // -------------------------------------------------------------------------
  // Round-2 Blocker, High & Medium Regression Tests
  // (R2-B1..B5, R2-H1, R2-H3, R2-M1..M3, R2-M5..M8, R2-M10)
  // -------------------------------------------------------------------------

  test('R2-B1: lamport=1e9 op in unsolicited AND solicited vfs-ops is rejected, room lamport stays intact across restart', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const evilPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, evilPeer] });
    const lookup = makeSignerLookup(roster);

    const dir = testDirectory('vfs-engine-r2-b1-lamport-bomb');
    tempDirs.push(dir);
    const store1 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host1 } = await openEngineForPeer({ peer: hostPeer, store: store1, isHost: true });
    await host1.bootstrapEpoch1(roster);
    const base = await host1.createDoc({ path: 'safe.md', content: 'Initial\n', requestId: uuid(2001) });
    const lamportBefore = (host1 as unknown as { lamport: number }).lamport;
    expect(lamportBefore).toBeLessThan(20);

    // Malicious member signs a TreeOp AND a DocOp with `lamport = VFS_MAX_LAMPORT` (1e9)!
    const roomKey = host1.keyring.getKey(1)!;
    const evilTreeOpId = crypto.randomUUID().toLowerCase();
    const evilNodeId = await deriveCreatorBoundNodeId(ROOM_ID, GUEST_MEMBER, evilTreeOpId);
    const bombTreeBody: VfsTreeOpBody = {
      v: 1,
      kind: 'vfs-tree-op',
      roomId: ROOM_ID,
      nodeId: evilNodeId,
      opId: evilTreeOpId,
      deviceId: evilPeer.id,
      memberId: GUEST_MEMBER,
      epoch: 1,
      seq: 1,
      lamport: VFS_MAX_LAMPORT,
      at: Date.now(),
      visibility: 'room',
      parents: [],
      action: { t: 'create', nodeKind: 'doc', parentId: VFS_ROOT_DIR_ID, path: 'bomb.md', mime: 'text/plain' },
    };
    const sealedBombTree = await sealSignedVfsOp({
      body: bombTreeBody,
      objKind: VfsObjKind.TreeOp,
      roomKey,
      sign: evilPeer.sign,
    });
    const bombTreePkt: VfsRecordPacket = {
      kind: 'vfs-record',
      v: 1,
      roomId: ROOM_ID,
      epoch: 1,
      objKind: VfsObjKind.TreeOp,
      nodeId: evilNodeId,
      deviceId: evilPeer.id,
      seq: 1,
      opId: evilTreeOpId,
      cid: sealedBombTree.cid,
      env: Buffer.from(sealedBombTree.envelope.bytes).toString('base64'),
    };

    const bombDocBody: VfsDocOpBody = {
      v: 1,
      kind: 'vfs-doc-op',
      roomId: ROOM_ID,
      nodeId: base.nodeId,
      opId: crypto.randomUUID().toLowerCase(),
      deviceId: evilPeer.id,
      memberId: GUEST_MEMBER,
      epoch: 1,
      seq: 2,
      lamport: VFS_MAX_LAMPORT,
      at: Date.now(),
      visibility: 'room',
      parents: [],
      counterStart: 0,
      ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'POISON' }],
    };
    const sealedBombDoc = await sealSignedVfsOp({
      body: bombDocBody,
      objKind: VfsObjKind.DocOp,
      roomKey,
      sign: evilPeer.sign,
    });
    const bombDocPkt: VfsRecordPacket = {
      kind: 'vfs-record',
      v: 1,
      roomId: ROOM_ID,
      epoch: 1,
      objKind: VfsObjKind.DocOp,
      nodeId: base.nodeId,
      deviceId: evilPeer.id,
      seq: 2,
      opId: bombDocBody.opId,
      cid: sealedBombDoc.cid,
      env: Buffer.from(sealedBombDoc.envelope.bytes).toString('base64'),
    };

    const bombPage = {
      kind: 'vfs-ops' as const,
      v: 1 as const,
      roomId: ROOM_ID,
      deviceId: evilPeer.id,
      records: [bombTreePkt, bombDocPkt],
      more: false,
    };

    // 1. Unsolicited `acceptOps` (default `catchUpMode: false`): BOTH rejected, lamport unchanged!
    const resUnsol = await host1.acceptOps(bombPage, lookup);
    expect(resUnsol.applied).toBe(0);
    expect(resUnsol.rejected).toHaveLength(2);
    expect((host1 as unknown as { lamport: number }).lamport).toBe(lamportBefore);

    // 2. Solicited `acceptOps(..., { catchUpMode: true })`: BOTH STILL rejected, lamport unchanged!
    const resSol = await host1.acceptOps(bombPage, lookup, { catchUpMode: true });
    expect(resSol.applied).toBe(0);
    expect(resSol.rejected).toHaveLength(2);
    expect((host1 as unknown as { lamport: number }).lamport).toBe(lamportBefore);

    // 3. Local writes continue cleanly before AND after restart!
    const edit1 = await host1.patchDoc({
      nodeIdOrPath: 'safe.md',
      baseRev: base.rev,
      hunks: [{ op: 'append', text: 'Still writable!\n' }],
      requestId: uuid(2002),
    });
    expect(host1.readDoc('safe.md').text).toBe('Initial\nStill writable!\n');
    await host1.checkpoint();
    await host1.close();
    await store1.close();

    const store2 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host2 } = await openEngineForPeer({ peer: hostPeer, store: store2, isHost: true });
    expect((host2 as unknown as { lamport: number }).lamport).toBeLessThan(100);
    await host2.patchDoc({
      nodeIdOrPath: 'safe.md',
      baseRev: edit1.rev,
      hunks: [{ op: 'append', text: 'Writable after restart!\n' }],
      requestId: uuid(2003),
    });
    expect(host2.readDoc('safe.md').text).toBe('Initial\nStill writable!\nWritable after restart!\n');
    await host2.close();
    await store2.close();
  });

  test('R2-B2: late joiner syncs cleanly after compaction AND two replicas compacting at different times converge without resend loops', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const replicaPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const latePeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, replicaPeer, latePeer] });
    const lookup = makeSignerLookup(roster);

    // Host compacts every 6 ops; Replica compacts every 11 ops!
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true, maxAppliedOpsPerDoc: 6 });
    const { engine: replica } = await openEngineForPeer({
      peer: replicaPeer,
      pinnedHost: hostPeer.id,
      maxAppliedOpsPerDoc: 11,
    });
    const { engine: lateJoiner } = await openEngineForPeer({
      peer: latePeer,
      pinnedHost: hostPeer.id,
      maxAppliedOpsPerDoc: 100,
    });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(replica, boot.packets, roster);
    await deliverKeyPackets(lateJoiner, boot.packets, roster);

    const created = await host.createDoc({ path: 'compacted.md', content: 'L0\n', requestId: uuid(2010) });
    let rev = created.rev;
    for (let i = 1; i <= 15; i++) {
      const p = await host.patchDoc({
        nodeIdOrPath: created.nodeId,
        baseRev: rev,
        hunks: [{ op: 'append', text: `L${i}\n` }],
        requestId: uuid(2010 + i),
      });
      rev = p.rev;
    }

    const expectedBase = Array.from({ length: 16 }, (_, i) => `L${i}`).join('\n') + '\n';
    expect(host.readDoc('compacted.md').text).toBe(expectedBase);

    // (a) Late joiner syncs AFTER host already compacted twice -> materializes exact text + identical frontierHash!
    await syncPair(lateJoiner, host, roster, lookup);
    expect(lateJoiner.readDoc('compacted.md').text).toBe(expectedBase);
    expect(await lateJoiner.getFrontierHash()).toBe(await host.getFrontierHash());

    // (b) Replica syncs (compacting at 11 instead of 6), then both host & replica write concurrent edits -> converge with 0 resend loop!
    await syncPair(replica, host, roster, lookup);
    expect(replica.readDoc('compacted.md').text).toBe(expectedBase);
    expect(await replica.getFrontierHash()).toBe(await host.getFrontierHash());

    const headRev = host.readDoc('compacted.md').rev;
    await host.patchDoc({
      nodeIdOrPath: created.nodeId,
      baseRev: headRev,
      hunks: [{ op: 'prepend', text: 'HOST-HEAD\n' }],
      requestId: uuid(2050),
    });
    await replica.patchDoc({
      nodeIdOrPath: created.nodeId,
      baseRev: headRev,
      hunks: [{ op: 'append', text: 'REPLICA-TAIL\n' }],
      requestId: uuid(2051),
    });
    await syncPair(host, replica, roster, lookup);
    await syncPair(lateJoiner, host, roster, lookup);

    const finalText = host.readDoc('compacted.md').text;
    expect(finalText).toContain('HOST-HEAD\n');
    expect(finalText).toContain('REPLICA-TAIL\n');
    expect(replica.readDoc('compacted.md').text).toBe(finalText);
    expect(lateJoiner.readDoc('compacted.md').text).toBe(finalText);
    expect(await replica.getFrontierHash()).toBe(await host.getFrontierHash());
    expect(await lateJoiner.getFrontierHash()).toBe(await host.getFrontierHash());

    // Zero resend loop: handleHave hits O(1) fast-path returning 0 pages and 0 scannedRecords!
    const followUp = await host.handleHave(await replica.buildHave());
    expect(followUp.opsPages).toEqual([]);
    expect(followUp.scannedRecords).toBe(0);

    await host.close();
    await replica.close();
    await lateJoiner.close();
  });

  test('R2-B3: exact CID revocation cutoffs reject post-revocation writes in unused seq holes AND reconcile uncertified extra ops on existing replicas', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const revokedPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const replicaPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const newcomerPeer = await createPeerIdentity({ memberId: 'dddd4444-4444-4444-8444-444444444444', role: 'human' });

    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, revokedPeer, replicaPeer] });
    const lookupV1 = makeSignerLookup(rosterV1);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: revoked } = await openEngineForPeer({ peer: revokedPeer, pinnedHost: hostPeer.id });
    const { engine: replica } = await openEngineForPeer({ peer: replicaPeer, pinnedHost: hostPeer.id });
    const { engine: newcomer } = await openEngineForPeer({ peer: newcomerPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(rosterV1);
    await deliverKeyPackets(revoked, boot.packets, rosterV1);
    await deliverKeyPackets(replica, boot.packets, rosterV1);

    // Revoked device writes Doc1 (seq 1..3), skips seq 4..6 (hole!), and writes Doc2 (seq 7..9), plus Doc3 (seq 10..12).
    const doc1 = await revoked.createDoc({ path: 'r-doc1.md', content: 'Certified 1', requestId: uuid(2101) }); // seq 1..3
    (revoked as unknown as { deviceSeq: number }).deviceSeq = 6; // leave unused hole at seq 4, 5, 6!
    const doc2 = await revoked.createDoc({ path: 'r-doc2.md', content: 'Certified 2', requestId: uuid(2102) }); // seq 7..9
    const doc3 = await revoked.createDoc({ path: 'r-uncert.md', content: 'Uncertified extra', requestId: uuid(2103) }); // seq 10..12

    // Host receives Doc1 and Doc2 ONLY (hole at 4..6, never saw Doc3!).
    await deliverRecords([host], [...doc1.outbound, ...doc2.outbound], lookupV1);
    // Existing Replica received Doc1, Doc2, AND uncertified Doc3 before Host revoked!
    await deliverRecords([replica], [...doc1.outbound, ...doc2.outbound, ...doc3.outbound], lookupV1);
    expect(replica.listDocs().map(d => d.path).sort()).toEqual(['r-doc1.md', 'r-doc2.md', 'r-uncert.md']);

    // Host revokes revokedPeer and rotates to Epoch 2 -> signs exactCids containing ONLY the 6 CIDs of Doc1 + Doc2!
    const rosterV2 = await buildRoster({
      version: 2,
      prev: rosterV1,
      host: hostPeer,
      peers: [hostPeer, replicaPeer, newcomerPeer],
      removed: [{ id: revokedPeer.id, at: 1_750_000_200_000, revoked: true }],
    });
    const rot = await host.rotateEpoch(rosterV2);
    const cutoff = rot.record.header.body.revocationCutoffs?.[revokedPeer.id];
    expect(cutoff?.seq).toBe(3); // contiguous head 1..3
    expect(cutoff?.exactCids).toHaveLength(6);

    // Post-revocation attack: rogue revokedPeer crafts an op inside the unused seq hole (seq = 4, low lamport = 2, old epoch 1)!
    const roomKey1 = revoked.keyring.getKey(1)!;
    const holeOpId = crypto.randomUUID().toLowerCase();
    const holeNodeId = await deriveCreatorBoundNodeId(ROOM_ID, AGENT_MEMBER, holeOpId);
    const holeBody: VfsTreeOpBody = {
      v: 1,
      kind: 'vfs-tree-op',
      roomId: ROOM_ID,
      nodeId: holeNodeId,
      opId: holeOpId,
      deviceId: revokedPeer.id,
      memberId: AGENT_MEMBER,
      epoch: 1,
      seq: 4,
      lamport: 2,
      at: Date.now(),
      visibility: 'room',
      parents: [],
      action: { t: 'create', nodeKind: 'doc', parentId: VFS_ROOT_DIR_ID, path: 'hole-sneak.md', mime: 'text/plain' },
    };
    const sealedHole = await sealSignedVfsOp({
      body: holeBody,
      objKind: VfsObjKind.TreeOp,
      roomKey: roomKey1,
      sign: revokedPeer.sign,
    });
    const holePacket: VfsRecordPacket = {
      kind: 'vfs-record',
      v: 1,
      roomId: ROOM_ID,
      epoch: 1,
      objKind: VfsObjKind.TreeOp,
      nodeId: holeNodeId,
      deviceId: revokedPeer.id,
      seq: 4,
      opId: holeOpId,
      cid: sealedHole.cid,
      env: Buffer.from(sealedHole.envelope.bytes).toString('base64'),
    };

    const known = new Map([
      [hostPeer.id, hostPeer],
      [revokedPeer.id, revokedPeer],
      [replicaPeer.id, replicaPeer],
      [newcomerPeer.id, newcomerPeer],
    ]);
    const lookupV2 = makeSignerLookup(rosterV2, known);

    // Newcomer receives grants for Epochs 1 & 2, syncs from Host -> accepts Doc1 & Doc2, REJECTS holePacket!
    const newcomerEntry = rosterV2.body.devices.find(d => d.id === newcomerPeer.id)!;
    const grants = await host.createKeyGrantPackets(newcomerEntry, rosterV2);
    for (const pkt of grants) await newcomer.acceptKeyGrant(pkt, { roster: rosterV2 });
    await syncPair(newcomer, host, rosterV2, lookupV2);
    expect(newcomer.listDocs().map(d => d.path).sort()).toEqual(['r-doc1.md', 'r-doc2.md']);
    await expectErrorCode(host.acceptRecord(holePacket, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');
    await expectErrorCode(newcomer.acceptRecord(holePacket, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');

    // Replica installs Epoch 2 broadcast -> AUTOMATICALLY reconciles & purges uncertified `r-uncert.md`!
    await deliverKeyPackets(replica, rot.packets, rosterV2);
    expect(replica.listDocs().map(d => d.path).sort()).toEqual(['r-doc1.md', 'r-doc2.md']);
    expect(await replica.getFrontierHash()).toBe(await host.getFrontierHash());
    expect(await replica.getFrontierHash()).toBe(await newcomer.getFrontierHash());
    await expectErrorCode(replica.acceptRecord(holePacket, lookupV2), 'VFS_EPOCH_UNAUTHORIZED');

    await host.close();
    await revoked.close();
    await replica.close();
    await newcomer.close();
  });

  test('R2-B4: out-of-order delete TreeOp (seq 5) arriving before create TreeOp (seq 9000) buffers with zero orphan KV, drains on create, and converges', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const deleterPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const observerPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, deleterPeer, observerPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: deleter } = await openEngineForPeer({ peer: deleterPeer, pinnedHost: hostPeer.id });
    const { engine: observer, roomStore: observerStore } = await openEngineForPeer({
      peer: observerPeer,
      pinnedHost: hostPeer.id,
    });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(deleter, boot.packets, roster);
    await deliverKeyPackets(observer, boot.packets, roster);

    // Host creates doc at high seq (9000), Deleter soft-deletes it at low seq (5)!
    (host as unknown as { deviceSeq: number }).deviceSeq = 8999;
    const created = await host.createDoc({ path: 'target.md', content: 'Will be deleted', requestId: uuid(2201) });
    expect(created.outbound[0]!.seq).toBe(9000);
    await deliverRecords([deleter], created.outbound, lookup);

    (deleter as unknown as { deviceSeq: number }).deviceSeq = 4;
    const deleted = await deleter.deleteDoc({ nodeIdOrPath: created.nodeId, requestId: uuid(2202), actorRole: 'human' });
    expect(deleted.outbound[0]!.seq).toBe(5);

    // Also deliver delete to Host so Host & Deleter agree on deleted state.
    await deliverRecords([host], deleted.outbound, lookup);
    expect(host.readDoc(created.nodeId).deleted).toBe(true);

    // Deliver ONLY `delete` (seq 5) to Observer BEFORE `create` (seq 9000)!
    const deletePage = {
      kind: 'vfs-ops' as const,
      v: 1 as const,
      roomId: ROOM_ID,
      deviceId: deleterPeer.id,
      records: deleted.outbound,
      more: false,
    };
    const resDel = await observer.acceptOps(deletePage, lookup, { catchUpMode: true });
    expect(resDel.rejected).toEqual([]);
    expect(resDel.deferred).toBe(deleted.outbound.length);
    // ZERO orphan KV persisted while awaiting `create`!
    expect(observer.listDocs({ includeDeleted: true })).toEqual([]);
    for (const pkt of deleted.outbound) {
      expect(await observerStore.kvGet(vfsObjKey(ROOM_ID, pkt.cid))).toBeUndefined();
    }

    // Now deliver `create` (seq 9000) -> buffered `delete` drains and applies immediately!
    const createPage = {
      kind: 'vfs-ops' as const,
      v: 1 as const,
      roomId: ROOM_ID,
      deviceId: hostPeer.id,
      records: created.outbound,
      more: false,
    };
    const resCreate = await observer.acceptOps(createPage, lookup, { catchUpMode: true });
    expect(resCreate.rejected).toEqual([]);
    expect(resCreate.deferred).toBe(0);
    expect(observer.listDocs()).toEqual([]); // soft-deleted!
    expect(observer.readDoc(created.nodeId).deleted).toBe(true);
    expect(observer.readDoc(created.nodeId).text).toBe('Will be deleted');
    expect(await observer.getFrontierHash()).toBe(await host.getFrontierHash());

    await host.close();
    await deleter.close();
    await observer.close();
  });

  test('R2-B5: epoch rotation succeeds cleanly past 128 cumulative revoked devices AND batches >64 newly revoked devices across sequential epochs', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const lateRevokedPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });

    const rosterV1 = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer, lateRevokedPeer] });
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, pinnedHost: hostPeer.id });
    const { engine: lateRevoked } = await openEngineForPeer({ peer: lateRevokedPeer, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(rosterV1);
    await deliverKeyPackets(guest, boot.packets, rosterV1);
    await deliverKeyPackets(lateRevoked, boot.packets, rosterV1);

    // 1. First revoke 65 synthetic device IDs across 2 rotations, then revoke 70 MORE in a single rotation (135 total > 128!),
    //    PLUS revoke `lateRevokedPeer` as device #136!
    const makeFakeHexId = (n: number) => n.toString(16).padStart(64, '0');
    const removed: Array<{ id: string; at: number; revoked: boolean }> = [];
    for (let i = 1; i <= 65; i++) {
      removed.push({ id: makeFakeHexId(i), at: 1_750_000_010_000 + i, revoked: true });
    }
    const rosterV2 = await buildRoster({
      version: 2,
      prev: rosterV1,
      host: hostPeer,
      peers: [hostPeer, guestPeer, lateRevokedPeer],
      removed: [...removed],
    });
    const rot2 = await host.rotateEpoch(rosterV2);
    // 65 newly revoked devices > 64 batch max -> auto-batched across 2 sequential epochs (Epoch 2 + Epoch 3)!
    expect(rot2.epoch).toBe(3);
    for (const pkt of rot2.packets) {
      expect(utf8Bytes(JSON.stringify(pkt)).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
    }
    await deliverKeyPackets(guest, rot2.packets, rosterV2);
    expect(guest.keyring.activeEpoch).toBe(3);

    // Add 70 more newly revoked devices + lateRevokedPeer (total 136 revoked > 128)!
    for (let i = 66; i <= 135; i++) {
      removed.push({ id: makeFakeHexId(i), at: 1_750_000_020_000 + i, revoked: true });
    }
    removed.push({ id: lateRevokedPeer.id, at: 1_750_000_030_000, revoked: true });
    const rosterV3 = await buildRoster({
      version: 3,
      prev: rosterV2,
      host: hostPeer,
      peers: [hostPeer, guestPeer],
      removed: [...removed],
    });
    const rot3 = await host.rotateEpoch(rosterV3);
    expect(rot3.epoch).toBe(5); // 71 newly revoked devices -> batched across Epoch 4 (64) + Epoch 5 (7)!
    for (const pkt of rot3.packets) {
      expect(utf8Bytes(JSON.stringify(pkt)).byteLength).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
    }
    await deliverKeyPackets(guest, rot3.packets, rosterV3);
    expect(guest.keyring.activeEpoch).toBe(5);

    // Device #136 (`lateRevokedPeer`) is locked out from Epoch 5 AND its post-revocation Epoch-1 writes are rejected!
    const rogue = await lateRevoked.createDoc({ path: 'rogue136.md', content: 'Blocked', requestId: uuid(2301) });
    const known = new Map([[hostPeer.id, hostPeer], [guestPeer.id, guestPeer], [lateRevokedPeer.id, lateRevokedPeer]]);
    const lookupV3 = makeSignerLookup(rosterV3, known);
    await expectErrorCode(host.acceptRecord(rogue.outbound[0]!, lookupV3), 'VFS_EPOCH_UNAUTHORIZED');
    await expectErrorCode(guest.acceptRecord(rogue.outbound[0]!, lookupV3), 'VFS_EPOCH_UNAUTHORIZED');

    await host.close();
    await guest.close();
    await lateRevoked.close();
  });

  // Allow for durable file writes on the Windows runner across all three restarts.
  test('R2-H1: snapshot after restart preserves hasCheckpointBase across 250+ subsequent ops and second restart', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer] });

    const dir = testDirectory('vfs-engine-r2-h1-snap-restart');
    tempDirs.push(dir);

    // 1. Compact doc on instance 1, close & reopen.
    const store1 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host1 } = await openEngineForPeer({
      peer: hostPeer,
      store: store1,
      isHost: true,
      maxAppliedOpsPerDoc: 10,
    });
    await host1.bootstrapEpoch1(roster);
    const created = await host1.createDoc({ path: 'h1.md', content: '0\n', requestId: uuid(2400) });
    let rev = created.rev;
    for (let i = 1; i <= 12; i++) {
      const p = await host1.patchDoc({
        nodeIdOrPath: created.nodeId,
        baseRev: rev,
        hunks: [{ op: 'append', text: `${i}\n` }],
        requestId: uuid(2400 + i),
      });
      rev = p.rev;
    }
    await host1.checkpoint();
    await host1.close();
    await store1.close();

    // 2. Reopen with high maxAppliedOpsPerDoc (1000) so periodic snap fires at VFS_SNAP_EVERY_OPS (250) without new compaction!
    const store2 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host2 } = await openEngineForPeer({
      peer: hostPeer,
      store: store2,
      isHost: true,
      maxAppliedOpsPerDoc: 1000,
    });
    const internalDoc2 = (host2 as unknown as { docs: Map<string, { doc: FugueMaxDoc }> }).docs.get(created.nodeId)!.doc;
    expect(internalDoc2.hasCheckpointBase()).toBe(true);

    // Apply VFS_SNAP_EVERY_OPS (250) more ops to trigger periodic `maybeWriteDocCheckpoint`!
    for (let i = 13; i < 13 + VFS_SNAP_EVERY_OPS + 2; i++) {
      const p = await host2.patchDoc({
        nodeIdOrPath: created.nodeId,
        baseRev: rev,
        hunks: [{ op: 'append', text: `${i}\n` }],
        requestId: uuid(2400 + i),
      });
      rev = p.rev;
    }
    const expectedText = host2.readDoc('h1.md').text;
    await host2.checkpoint();
    await host2.close();
    await store2.close();

    // 3. Reopen a THIRD time -> `hasCheckpointBase()` MUST STILL be `true` and doc text identical!
    const store3 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host3 } = await openEngineForPeer({
      peer: hostPeer,
      store: store3,
      isHost: true,
      maxAppliedOpsPerDoc: 1000,
    });
    const internalDoc3 = (host3 as unknown as { docs: Map<string, { doc: FugueMaxDoc }> }).docs.get(created.nodeId)!.doc;
    expect(internalDoc3.hasCheckpointBase()).toBe(true);
    expect(host3.readDoc('h1.md').text).toBe(expectedText);

    await host3.close();
    await store3.close();
  }, 120_000);

  test('R2-H3: equivocation with dependent ops across two engines purges dropped dependent ops from store & frontier and converges across restart', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const evilPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const peerBIdentity = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, evilPeer, peerBIdentity] });
    const lookup = makeSignerLookup(roster);

    const dirA = testDirectory('vfs-engine-r2-h3-a');
    const dirB = testDirectory('vfs-engine-r2-h3-b');
    tempDirs.push(dirA, dirB);
    const storeA1 = new BunFileVfsStore({ baseDir: dirA.path });
    const storeB1 = new BunFileVfsStore({ baseDir: dirB.path });

    const { engine: peerA, roomStore: roomA } = await openEngineForPeer({ peer: hostPeer, store: storeA1, isHost: true });
    const { engine: peerB } = await openEngineForPeer({ peer: peerBIdentity, store: storeB1, pinnedHost: hostPeer.id });
    const { engine: evil1 } = await openEngineForPeer({ peer: evilPeer, pinnedHost: hostPeer.id });
    const { engine: evil2 } = await openEngineForPeer({ peer: evilPeer, pinnedHost: hostPeer.id });

    const boot = await peerA.bootstrapEpoch1(roster);
    for (const target of [peerB, evil1, evil2]) {
      await deliverKeyPackets(target, boot.packets, roster);
    }

    const base = await peerA.createDoc({ path: 'dep-eq.md', content: 'Root\n', requestId: uuid(2500) });
    await deliverRecords([peerB, evil1, evil2], base.outbound, lookup);

    // Mint two equivocating ops at the exact same `(evilPeer, counterStart)` and determine which hash loses!
    const eq1 = await evil1.patchDoc({
      nodeIdOrPath: base.nodeId,
      baseRev: base.rev,
      hunks: [{ op: 'append', text: 'VARIANT-ONE\n' }],
      requestId: uuid(2501),
    });
    const eq2 = await evil2.patchDoc({
      nodeIdOrPath: base.nodeId,
      baseRev: base.rev,
      hunks: [{ op: 'append', text: 'VARIANT-TWO\n' }],
      requestId: uuid(2502),
    });
    const op1 = eq1.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const op2 = eq2.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;
    const doc1Hash = computeDocOpHash(
      (evil1 as unknown as { docs: Map<string, { doc: FugueMaxDoc }> }).docs.get(base.nodeId)!.doc.getAppliedOps().at(-1)!.op,
    );
    const doc2Hash = computeDocOpHash(
      (evil2 as unknown as { docs: Map<string, { doc: FugueMaxDoc }> }).docs.get(base.nodeId)!.doc.getAppliedOps().at(-1)!.op,
    );

    const loserEngine = doc1Hash > doc2Hash ? evil1 : evil2;
    const loserOp = doc1Hash > doc2Hash ? op1 : op2;
    const winnerOp = doc1Hash > doc2Hash ? op2 : op1;
    const loserText = doc1Hash > doc2Hash ? 'VARIANT-ONE' : 'VARIANT-TWO';

    // Mint a dependent op on `loserEngine` that edits text inserted ONLY by the losing variant!
    const depPatch = await loserEngine.patchDoc({
      nodeIdOrPath: base.nodeId,
      baseRev: loserEngine.readDoc(base.nodeId).rev,
      hunks: [{ op: 'replace', old: loserText, new: 'DEPENDENT-ON-LOSER' }],
      requestId: uuid(2503),
    });
    const depOp = depPatch.outbound.find(r => r.objKind === VfsObjKind.DocOp)!;

    // Peer A receives `[loserOp, depOp]`; Peer B receives `[winnerOp]`!
    await peerA.acceptRecord(loserOp, lookup);
    await peerA.acceptRecord(depOp, lookup);
    expect(peerA.readDoc('dep-eq.md').text).toBe('Root\nDEPENDENT-ON-LOSER\n');
    expect(await roomA.kvGet(vfsObjKey(ROOM_ID, depOp.cid))).toBeDefined();

    await peerB.acceptRecord(winnerOp, lookup);

    // Now Peer A receives `winnerOp` and Peer B receives `loserOp` -> rebuild drops `depOp` and purges it from KV & frontier!
    await peerA.acceptRecord(winnerOp, lookup);
    await peerB.acceptRecord(loserOp, lookup);

    expect(await roomA.kvGet(vfsObjKey(ROOM_ID, depOp.cid))).toBeUndefined();
    expect(peerA.readDoc('dep-eq.md').text).toBe(peerB.readDoc('dep-eq.md').text);
    expect(await peerA.getFrontierHash()).toBe(await peerB.getFrontierHash());

    // Close and reopen BOTH engines -> text & frontierHash stay identical across restart!
    await peerA.checkpoint();
    await peerB.checkpoint();
    await peerA.close();
    await peerB.close();
    await storeA1.close();
    await storeB1.close();

    const storeA2 = new BunFileVfsStore({ baseDir: dirA.path });
    const storeB2 = new BunFileVfsStore({ baseDir: dirB.path });
    const { engine: peerA2 } = await openEngineForPeer({ peer: hostPeer, store: storeA2, isHost: true });
    const { engine: peerB2 } = await openEngineForPeer({ peer: peerBIdentity, store: storeB2, pinnedHost: hostPeer.id });

    expect(peerA2.readDoc('dep-eq.md').text).toBe(peerB2.readDoc('dep-eq.md').text);
    expect(await peerA2.getFrontierHash()).toBe(await peerB2.getFrontierHash());

    await peerA2.close();
    await peerB2.close();
    await storeA2.close();
    await storeB2.close();
    await evil1.close();
    await evil2.close();
  });

  test('R2-M1: human-created doc wins clean path over agent-created doc even when agent picks lamport=1', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const agentPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, agentPeer] });
    const lookup = makeSignerLookup(roster);

    const { engine: human } = await openEngineForPeer({ peer: hostPeer, isHost: true });
    const { engine: agent } = await openEngineForPeer({ peer: agentPeer, pinnedHost: hostPeer.id });
    const boot = await human.bootstrapEpoch1(roster);
    await deliverKeyPackets(agent, boot.packets, roster);

    // Advance human's lamport to 500 while agent creates `readme.md` at lamport 1!
    (human as unknown as { lamport: number }).lamport = 500;
    const humanDoc = await human.createDoc({ path: 'readme.md', content: 'Human README', requestId: uuid(2601) });
    const agentDoc = await agent.createDoc({ path: 'readme.md', content: 'Agent squat', requestId: uuid(2602) });

    await syncPair(human, agent, roster, lookup);

    const humanList = human.listDocs();
    const agentList = agent.listDocs();
    expect(humanList.map(d => ({ id: d.nodeId, path: d.path }))).toEqual(
      agentList.map(d => ({ id: d.nodeId, path: d.path })),
    );
    const humanEntry = humanList.find(d => d.nodeId === humanDoc.nodeId)!;
    const agentEntry = humanList.find(d => d.nodeId === agentDoc.nodeId)!;
    expect(humanEntry.path).toBe('readme.md');
    expect(humanEntry.hasConflict).toBe(false);
    expect(agentEntry.path).toContain('(conflict-');
    expect(agentEntry.hasConflict).toBe(true);

    await human.close();
    await agent.close();
  });

  test('R2-M2 + R2-M3 + R2-M5 + R2-M6 + R2-M7 + R2-M8 + R2-M10: frontier cache race, haveSeqRanges, tiny meta, deferred grant, multi-CID tuple, 11 KiB patch chunking & legacy hydrate, and 40% fair KV cap', async () => {
    let clock = 1_750_000_000_000;
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);

    const dir = testDirectory('vfs-engine-r2-mediums');
    tempDirs.push(dir);
    const store1 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: host, roomStore: hostRoom } = await openEngineForPeer({
      peer: hostPeer,
      store: store1,
      isHost: true,
      now: () => clock,
    });
    const { engine: guest } = await openEngineForPeer({
      peer: guestPeer,
      pinnedHost: hostPeer.id,
      now: () => clock,
    });

    const boot = await host.bootstrapEpoch1(roster);
    await deliverKeyPackets(guest, boot.packets, roster);

    // R2-M5: `vfsMetaKey` remains tiny even after multiple epochs (epochBundles live in dedicated keyring key!).
    const r2 = await buildRoster({ version: 2, prev: roster, host: hostPeer, peers: [hostPeer, guestPeer] });
    await host.rotateEpoch(r2);
    const metaBytes = await hostRoom.kvGet(vfsMetaKey(ROOM_ID));
    expect(metaBytes).toBeDefined();
    expect(metaBytes!.byteLength).toBeLessThan(512);

    // R2-M6: `deferMarkGranted: true` does NOT mark device granted until `confirmKeyGrantSent(...)`!
    const newcomerPeer = await createPeerIdentity({ memberId: AGENT_MEMBER, role: 'agent', operatorId: HOST_MEMBER });
    const r3 = await buildRoster({ version: 3, prev: r2, host: hostPeer, peers: [hostPeer, guestPeer, newcomerPeer] });
    const newcomerEntry = r3.body.devices.find(d => d.id === newcomerPeer.id)!;
    const deferredPackets = await host.createKeyGrantPackets(newcomerEntry, r3, { deferMarkGranted: true });
    expect(deferredPackets.length).toBeGreaterThanOrEqual(1);
    expect(host.keyring.getGrantedDevice(newcomerPeer.id)).toBeUndefined();
    await host.confirmKeyGrantSent(newcomerPeer.id, newcomerEntry.encVersion, host.keyring.activeEpoch);
    expect(host.keyring.getGrantedDevice(newcomerPeer.id)?.epoch).toBe(host.keyring.activeEpoch);

    // R2-M8 (part 1): 11 KiB patchDoc chunks cleanly under 9,216 B and replicates across peers!
    const doc = await host.createDoc({ path: 'big-patch.md', content: 'Start\n', requestId: uuid(2700) });
    const elevenKb = 'P'.repeat(11_000);
    const bigPatch = await host.patchDoc({
      nodeIdOrPath: doc.nodeId,
      baseRev: doc.rev,
      hunks: [{ op: 'append', text: elevenKb }],
      requestId: uuid(2701),
    });
    const patchDocOps = bigPatch.outbound.filter(p => p.objKind === VfsObjKind.DocOp);
    expect(patchDocOps.length).toBeGreaterThanOrEqual(2);
    for (const pkt of patchDocOps) {
      expect(Buffer.from(pkt.env, 'base64').byteLength).toBeLessThanOrEqual(VFS_OP_MAX_PLAINTEXT_BYTES + 56);
    }
    await deliverKeyPackets(guest, (await host.handleHave(await guest.buildHave())).keyPackets, r2);
    await syncPair(guest, host, r2, lookup);
    expect(guest.readDoc('big-patch.md').text).toBe(`Start\n${elevenKb}`);

    // R2-M2: concurrent mutation during async `getFrontierHash()` never leaves a stale cached hash!
    const hashInFlightPromise = host.getFrontierHash();
    await host.createDoc({ path: 'race-doc.md', content: 'Mutated concurrently', requestId: uuid(2702) });
    await hashInFlightPromise;
    const freshHash = await host.getFrontierHash();
    await syncPair(guest, host, r2, lookup);
    expect(freshHash).toBe(await guest.getFrontierHash());

    // R2-M3 + R2-M10: Large seq hole (> 128 seqs above head) compresses into `haveSeqRanges`,
    // `handleHave` skips held ranges, reports `scannedRecords`, and does NOT trigger H5 fallback when
    // responder has a hole while remote is complete!
    const hostSeqBefore = (host as unknown as { deviceSeq: number }).deviceSeq;
    const holeDoc = await host.createDoc({ path: 'hole-doc.md', content: 'hole\n', requestId: uuid(2703) });
    const afterHoleOutbound: VfsRecordPacket[] = [];
    let pRev = bigPatch.rev;
    for (let i = 0; i < 70; i++) {
      // 70 patches = 140 records (> 128 haveSeqs cap!)
      const p = await host.patchDoc({
        nodeIdOrPath: doc.nodeId,
        baseRev: pRev,
        hunks: [{ op: 'append', text: `${i % 10}` }],
        requestId: uuid(2800 + i),
      });
      pRev = p.rev;
      afterHoleOutbound.push(...p.outbound);
    }
    await deliverRecords([guest], afterHoleOutbound, lookup);
    const guestHave = await guest.buildHave();
    expect(guestHave.heads[hostPeer.id]).toBe(hostSeqBefore);
    // Compressed into 1 compact `[from, to]` interval despite 140 seqs above the hole!
    expect(guestHave.haveSeqRanges?.[hostPeer.id]).toEqual([
      [holeDoc.outbound.at(-1)!.seq + 1, afterHoleOutbound.at(-1)!.seq],
    ]);
    const hostResp = await host.handleHave(guestHave);
    expect(hostResp.scannedRecords).toBeGreaterThan(0);
    expect(hostResp.opsPages).toHaveLength(1);
    const respSeqs = hostResp.opsPages[0]!.records.map(r => r.seq).sort((a, b) => a - b);
    expect(respSeqs).toEqual(holeDoc.outbound.map(r => r.seq).sort((a, b) => a - b));
    // Reverse direction (guest has hole, host is complete): guest MUST NOT trigger H5 fallback!
    const guestRespToCompleteHost = await guest.handleHave(await host.buildHave());
    expect(guestRespToCompleteHost.opsPages).toEqual([]);

    // R2-M8 (part 2): Legacy persisted 10.5 KiB DocOp (between 9 KiB and 12 KiB) hydrates cleanly on reopen,
    // while live/inbound `acceptRecord` strictly rejects > 9 KiB ops!
    const legacyDoc = await host.createDoc({ path: 'legacy-10k.md', content: 'A', requestId: uuid(2950) });
    const legacyParent = (host as unknown as { docs: Map<string, { doc: FugueMaxDoc }> }).docs
      .get(legacyDoc.nodeId)!.doc.frontier();
    const legacySeq = (host as unknown as { deviceSeq: number }).deviceSeq + 1;
    const legacyLamport = (host as unknown as { lamport: number }).lamport + 1;
    const legacyOpId = crypto.randomUUID().toLowerCase();
    const legacyBody: VfsDocOpBody = {
      v: 1,
      kind: 'vfs-doc-op',
      roomId: ROOM_ID,
      nodeId: legacyDoc.nodeId,
      opId: legacyOpId,
      deviceId: hostPeer.id,
      memberId: HOST_MEMBER,
      epoch: host.keyring.activeEpoch,
      seq: legacySeq,
      lamport: legacyLamport,
      at: clock,
      visibility: 'room',
      parents: legacyParent,
      counterStart: 1,
      ops: [{ t: 'ins', parent: [hostPeer.id, 0], side: 'R', rightOrigin: null, text: 'L'.repeat(10_200) }],
    };
    const legacyInnerBytes = utf8Bytes(JSON.stringify({ body: legacyBody, signature: await hostPeer.sign(legacyBody) }));
    expect(legacyInnerBytes.byteLength).toBeGreaterThan(VFS_OP_MAX_PLAINTEXT_BYTES);
    expect(legacyInnerBytes.byteLength).toBeLessThan(VFS_LEGACY_OP_MAX_PLAINTEXT_BYTES);
    const activeKey = host.keyring.getKey(host.keyring.activeEpoch)!;
    // Construct a genuine pre-beta.13 10.5 KiB deterministic VfsEnvelopeV1 bypassing the new 9 KiB seal cap.
    const legacyBindingKey = `${hostPeer.id}:${legacySeq}:${legacyOpId}`;
    const legacyOpHashBytes = await computeOpHash(legacyInnerBytes);
    const legacyOpHash = bytesToHex(legacyOpHashBytes);
    const legacySalt = await deriveDeterministicOpSalt(activeKey, legacyOpHashBytes);
    const legacyHkdf = await crypto.subtle.importKey('raw', activeKey, 'HKDF', false, ['deriveBits']);
    const legacyOkm = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: legacySalt,
          info: utf8Bytes(`${VFS_OP_HKDF_DOMAIN}${ROOM_ID}|${host.keyring.activeEpoch}|${VfsObjKind.DocOp}`),
        },
        legacyHkdf,
        (VFS_KEY_BYTES + VFS_ENVELOPE_IV_BYTES) * 8,
      ),
    );
    const legacyAesKey = await crypto.subtle.importKey(
      'raw',
      legacyOkm.slice(0, VFS_KEY_BYTES),
      { name: 'AES-GCM' },
      false,
      ['encrypt'],
    );
    const legacyIv = legacyOkm.slice(VFS_KEY_BYTES, VFS_KEY_BYTES + VFS_ENVELOPE_IV_BYTES);
    const legacyHeader = new Uint8Array(VFS_ENVELOPE_HEADER_BYTES);
    legacyHeader.set(VFS_ENVELOPE_MAGIC, 0);
    legacyHeader[4] = VFS_ENVELOPE_VERSION;
    legacyHeader[5] = VfsObjKind.DocOp;
    legacyHeader[6] = 0;
    legacyHeader[7] = 0;
    new DataView(legacyHeader.buffer).setUint32(8, host.keyring.activeEpoch, false);
    legacyHeader.set(legacySalt, 12);
    legacyHeader.set(legacyIv, 28);
    const legacyAad = buildVfsEnvelopeAad(legacyHeader, ROOM_ID, legacyBindingKey);
    const legacyCt = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: legacyIv, additionalData: legacyAad }, legacyAesKey, legacyInnerBytes),
    );
    const legacyEnvBytes = concatBytes(legacyHeader, legacyCt);
    const legacyEnv = {
      bytes: legacyEnvBytes,
      cid: await computeCid(legacyEnvBytes),
      opHash: legacyOpHash,
    };
    const legacyOpKey = vfsOpKey(ROOM_ID, legacyDoc.nodeId, hostPeer.id, legacySeq, legacyEnv.opHash!);
    const deviceSealKey = (host as unknown as { deviceSealKey: Uint8Array }).deviceSealKey;
    const legacyIdxEnv = await sealVfsEnvelope({
      roomId: ROOM_ID,
      epoch: 0,
      objKind: VfsObjKind.DeviceLocal,
      key: deviceSealKey,
      plaintext: utf8Bytes(JSON.stringify({
        v: 1,
        epoch: host.keyring.activeEpoch,
        objKind: VfsObjKind.DocOp,
        nodeId: legacyDoc.nodeId,
        deviceId: hostPeer.id,
        seq: legacySeq,
        opId: legacyOpId,
        cid: legacyEnv.cid,
        receivedAt: clock,
        signerRole: 'human',
        signerMemberId: HOST_MEMBER,
        lamport: legacyLamport,
      })),
      bindingKey: legacyOpKey,
    });
    await hostRoom.kvPut(vfsObjKey(ROOM_ID, legacyEnv.cid), legacyEnv.bytes);
    await hostRoom.kvPut(legacyOpKey, legacyIdxEnv.bytes);

    await host.checkpoint();
    await host.close();
    await store1.close();

    // Reopen hydrates the legacy 10.5 KiB op without throwing!
    const store2 = new BunFileVfsStore({ baseDir: dir.path });
    const { engine: hostReopened } = await openEngineForPeer({ peer: hostPeer, store: store2, isHost: true });
    expect(hostReopened.readDoc('legacy-10k.md').text).toBe(`A${'L'.repeat(10_200)}`);
    // Inbound > 9 KiB op is strictly rejected by `acceptRecord`!
    const legacyWirePkt: VfsRecordPacket = {
      kind: 'vfs-record',
      v: 1,
      roomId: ROOM_ID,
      epoch: hostReopened.keyring.activeEpoch,
      objKind: VfsObjKind.DocOp,
      nodeId: legacyDoc.nodeId,
      deviceId: hostPeer.id,
      seq: legacySeq,
      opId: legacyOpId,
      cid: legacyEnv.cid,
      env: Buffer.from(legacyEnv.bytes).toString('base64'),
    };
    await expectErrorCode(guest.acceptRecord(legacyWirePkt, lookup), 'VFS_INVALID_ENVELOPE');

    await hostReopened.close();
    await store2.close();
    await guest.close();

    // R2-M7: Multi-CID tuple key — expiring a pending equivocation variant with the SAME
    // `(nodeId, deviceId, seq, opId)` MUST NOT delete the live applied variant!
    let eqClock = 1_750_000_500_000;
    const { engine: hEq } = await openEngineForPeer({ peer: hostPeer, isHost: true, now: () => eqClock });
    const { engine: gEq, roomStore: gEqStore } = await openEngineForPeer({
      peer: guestPeer,
      pinnedHost: hostPeer.id,
      now: () => eqClock,
    });
    const bootEq = await hEq.bootstrapEpoch1(roster);
    await deliverKeyPackets(gEq, bootEq.packets, roster);
    const eqDoc = await hEq.createDoc({ path: 'm7.md', content: 'A', requestId: uuid(2960) });
    await deliverRecords([gEq], eqDoc.outbound, lookup);

    const sharedOpId = crypto.randomUUID().toLowerCase();
    const sharedSeq = (hEq as unknown as { deviceSeq: number }).deviceSeq + 1;
    const parentFrontier = (hEq as unknown as { docs: Map<string, { doc: FugueMaxDoc }> }).docs.get(eqDoc.nodeId)!.doc.frontier();
    const rk = hEq.keyring.getKey(1)!;
    // Variant 1: valid applied op!
    const liveBody: VfsDocOpBody = {
      v: 1,
      kind: 'vfs-doc-op',
      roomId: ROOM_ID,
      nodeId: eqDoc.nodeId,
      opId: sharedOpId,
      deviceId: hostPeer.id,
      memberId: HOST_MEMBER,
      epoch: 1,
      seq: sharedSeq,
      lamport: 20,
      at: eqClock,
      visibility: 'room',
      parents: parentFrontier,
      counterStart: 1,
      ops: [{ t: 'ins', parent: [hostPeer.id, 0], side: 'R', rightOrigin: null, text: 'LIVE' }],
    };
    // Variant 2: SAME `(nodeId, deviceId, seq, opId)` but missing causal parent -> buffers as pending, then expires!
    const pendingBody: VfsDocOpBody = {
      ...liveBody,
      parents: ['f'.repeat(64)],
      ops: [{ t: 'ins', parent: [hostPeer.id, 0], side: 'R', rightOrigin: null, text: 'STALE-PENDING' }],
    };
    const sealedLive = await sealSignedVfsOp({ body: liveBody, objKind: VfsObjKind.DocOp, roomKey: rk, sign: hostPeer.sign });
    const sealedPend = await sealSignedVfsOp({ body: pendingBody, objKind: VfsObjKind.DocOp, roomKey: rk, sign: hostPeer.sign });
    const livePkt: VfsRecordPacket = {
      kind: 'vfs-record', v: 1, roomId: ROOM_ID, epoch: 1, objKind: VfsObjKind.DocOp,
      nodeId: eqDoc.nodeId, deviceId: hostPeer.id, seq: sharedSeq, opId: sharedOpId,
      cid: sealedLive.cid, env: Buffer.from(sealedLive.envelope.bytes).toString('base64'),
    };
    const pendPkt: VfsRecordPacket = {
      kind: 'vfs-record', v: 1, roomId: ROOM_ID, epoch: 1, objKind: VfsObjKind.DocOp,
      nodeId: eqDoc.nodeId, deviceId: hostPeer.id, seq: sharedSeq, opId: sharedOpId,
      cid: sealedPend.cid, env: Buffer.from(sealedPend.envelope.bytes).toString('base64'),
    };
    await gEq.acceptRecord(livePkt, lookup);
    const pendRes = await gEq.acceptRecord(pendPkt, lookup);
    expect(pendRes.buffered).toBe(true);

    // Expire pending variant -> ONLY `pendPkt.cid` is purged; `livePkt.cid` stays intact in store & recordsByCid!
    eqClock += VFS_PENDING_OP_TTL_MS + 1_000;
    await gEq.pruneExpiredPending();
    expect(await gEqStore.kvGet(vfsObjKey(ROOM_ID, pendPkt.cid))).toBeUndefined();
    expect(await gEqStore.kvGet(vfsObjKey(ROOM_ID, livePkt.cid))).toBeDefined();
    expect(gEq.readDoc('m7.md').text).toBe('ALIVE');

    await hEq.close();
    await gEq.close();

    // R2-M10: Fairer per-member Hot KV cap (<= 40% each so 2 accounts cannot fill 100% of room Hot KV)!
    const fairMem = new MemoryVfsStore();
    const fairRoom = await fairMem.openRoom(ROOM_ID, { hotKvMaxBytes: 10_000 });
    const { engine: fairHost } = await openEngineForPeer({ peer: hostPeer, store: fairMem, roomStore: fairRoom, isHost: true });
    await fairHost.bootstrapEpoch1(roster);
    let fairQuotaHit = false;
    for (let i = 0; i < 10; i++) {
      try {
        await fairHost.createDoc({ path: `f-${i}.md`, content: 'X'.repeat(500), requestId: uuid(2970 + i) });
      } catch (err) {
        if (err instanceof VfsError && err.code === 'VFS_STORAGE_QUOTA') {
          fairQuotaHit = true;
          break;
        }
        throw err;
      }
    }
    expect(fairQuotaHit).toBe(true);
    // Single member MUST be capped strictly <= 40% (4,000 B of 10,000 B)!
    expect(fairHost.hotKvBytesFor(HOST_MEMBER)).toBeLessThanOrEqual(4_000);
    await fairHost.close();
  });

  test('attributeRevision walks signed op DAG (immune to commitless ops and low-Lamport commits)', async () => {
    const hostPeer = await createPeerIdentity({ memberId: HOST_MEMBER, role: 'human' });
    const guestPeer = await createPeerIdentity({ memberId: GUEST_MEMBER, role: 'human' });
    const roster = await buildRoster({ version: 1, host: hostPeer, peers: [hostPeer, guestPeer] });
    const lookup = makeSignerLookup(roster);
    const hostStore = new MemoryVfsStore();
    const guestStore = new MemoryVfsStore();
    const { engine: host } = await openEngineForPeer({ peer: hostPeer, store: hostStore, isHost: true });
    const { engine: guest } = await openEngineForPeer({ peer: guestPeer, store: guestStore, isHost: false, pinnedHost: hostPeer.id });

    const boot = await host.bootstrapEpoch1(roster);
    for (const pkt of boot.packets) {
      if (pkt.kind === 'vfs-key-epoch') await guest.acceptKeyEpoch(pkt, { roster });
      else await guest.acceptKeyWrap(pkt, { roster });
    }

    // 1. Control: Host creates v1, then saves v2 -> delta since v1 attributes strictly [HOST_MEMBER].
    const c1 = await host.createDoc({ path: 'dash/a.html', content: '<p>v1</p>', requestId: uuid(3001) });
    for (const r of c1.outbound) await guest.acceptRecord(r, lookup);
    const v1Rev = host.readDoc('dash/a.html').rev;

    const w2 = await host.writeDoc({ nodeIdOrPath: 'dash/a.html', content: '<p>v2</p>', requestId: uuid(3002) });
    for (const r of w2.outbound) await guest.acceptRecord(r, lookup);
    const ownAttr = host.attributeRevision('dash/a.html', { sinceRev: v1Rev });
    expect(ownAttr.complete).toBe(true);
    expect(ownAttr.hasCommitForRev).toBe(true);
    expect(ownAttr.authorMemberIds).toEqual([HOST_MEMBER]);

    // 2. R3-COMMITLESS: Guest sends DocOp records with NO Commit, then Host saves on top.
    const c2 = await host.createDoc({ path: 'dash/commitless.html', content: '<p>Alice v1</p>', requestId: uuid(3003) });
    for (const r of c2.outbound) await guest.acceptRecord(r, lookup);
    const clBaseRev = host.readDoc('dash/commitless.html').rev;

    const gEdit = await guest.writeDoc({
      nodeIdOrPath: 'dash/commitless.html',
      content: '<p>Alice v1</p><script>MALLORY</script>',
      requestId: uuid(3004),
    });
    for (const r of gEdit.outbound) {
      if (r.objKind !== VfsObjKind.Commit) {
        await host.acceptRecord(r, lookup);
      }
    }
    const beforeHostSave = host.attributeRevision('dash/commitless.html');
    expect(beforeHostSave.complete).toBe(true);
    expect(beforeHostSave.hasCommitForRev).toBe(false);
    expect(beforeHostSave.authorMemberIds).toContain(GUEST_MEMBER);

    const hSaveAfter = await host.writeDoc({
      nodeIdOrPath: 'dash/commitless.html',
      content: '<p>Alice v2</p><script>MALLORY</script>',
      requestId: uuid(3005),
    });
    expect(hSaveAfter.rev).not.toBe(clBaseRev);
    const clDelta = host.attributeRevision('dash/commitless.html', { sinceRev: clBaseRev });
    expect(clDelta.complete).toBe(true);
    expect(clDelta.authorMemberIds).toContain(GUEST_MEMBER);
    expect(clDelta.authorMemberIds).toContain(HOST_MEMBER);

    // 3. R3-LAMPORT1: Guest resets local Lamport clock to 0 so commit sorts below Host's approved commit,
    //    then Host saves on top -> op-DAG delta STILL catches GUEST_MEMBER!
    const c3 = await host.createDoc({ path: 'dash/lamport1.html', content: '<p>Alice v1</p>', requestId: uuid(3006) });
    for (const r of c3.outbound) await guest.acceptRecord(r, lookup);
    // Advance host Lamport so approved rev has high Lamport.
    for (let i = 0; i < 6; i++) {
      const bump = await host.writeDoc({
        nodeIdOrPath: 'dash/lamport1.html',
        content: `<p>Alice v${i + 2}</p>`,
        requestId: uuid(3010 + i),
      });
      for (const r of bump.outbound) await guest.acceptRecord(r, lookup);
    }
    const l1BaseRev = host.readDoc('dash/lamport1.html').rev;
    (guest as unknown as { lamport: number }).lamport = 0;
    const gLow = await guest.writeDoc({
      nodeIdOrPath: 'dash/lamport1.html',
      content: '<p>Alice v7</p><script>MALLORY</script>',
      requestId: uuid(3020),
    });
    for (const r of gLow.outbound) await host.acceptRecord(r, lookup);

    await host.writeDoc({
      nodeIdOrPath: 'dash/lamport1.html',
      content: '<p>Alice v8</p><script>MALLORY</script>',
      requestId: uuid(3021),
    });
    const l1Delta = host.attributeRevision('dash/lamport1.html', { sinceRev: l1BaseRev });
    expect(l1Delta.complete).toBe(true);
    expect(l1Delta.authorMemberIds).toContain(GUEST_MEMBER);
    expect(l1Delta.authorMemberIds).toContain(HOST_MEMBER);

    // 4. Unknown sinceRev fails closed with complete: false.
    const unknownDelta = host.attributeRevision('dash/lamport1.html', { sinceRev: 'f:0000000000000000' });
    expect(unknownDelta.complete).toBe(false);

    // 5. R4-S1: Forged commit claiming docRev = evicted approved rev with docFrontier = currentFrontier
    //    MUST NOT fool attributeRevision (fails cryptographic frontier preimage check -> complete: false).
    const c4 = await host.createDoc({ path: 'dash/forged-since.html', content: '<p>v0</p>', requestId: uuid(3030) });
    for (const r of c4.outbound) await guest.acceptRecord(r, lookup);
    const gInit = await guest.writeDoc({
      nodeIdOrPath: 'dash/forged-since.html',
      content: '<p>v0-approved</p>',
      requestId: uuid(3031),
    });
    for (const r of gInit.outbound) {
      if (r.objKind !== VfsObjKind.Commit) await host.acceptRecord(r, lookup);
    }
    const approvedDoc = host.readDoc('dash/forged-since.html');
    const approvedRevA = approvedDoc.rev;
    // Push >256 op-only edits so approvedRevA leaves host's 256-entry frontierMap.
    for (let i = 0; i < 270; i++) {
      const w = await guest.writeDoc({
        nodeIdOrPath: 'dash/forged-since.html',
        content: `<p>m-${i}</p>${i === 269 ? '<script>MALLORY</script>' : ''}`,
        requestId: uuid(3100 + i),
      });
      for (const r of w.outbound) {
        if (r.objKind !== VfsObjKind.Commit) await host.acceptRecord(r, lookup);
      }
    }
    // Guest sends forged commit with docRev = approvedRevA and docFrontier = current frontier.
    const guestPriv = guest as unknown as {
      keyring: { requireActiveEpoch: () => { epoch: number; key: Uint8Array } };
      docs: Map<string, { doc: { frontier: () => string[] } }>;
      nextSeq: () => number;
      nextLamport: () => number;
      sealRecord: (body: unknown, kind: number, key: Uint8Array, role: 'human') => Promise<{ packet: VfsRecordPacket }>;
    };
    const ep = guestPriv.keyring.requireActiveEpoch();
    const forgedCommit = {
      v: 1,
      kind: 'vfs-commit',
      roomId: ROOM_ID,
      nodeId: approvedDoc.nodeId,
      opId: uuid(3500),
      deviceId: guestPeer.id,
      memberId: GUEST_MEMBER,
      epoch: ep.epoch,
      seq: guestPriv.nextSeq(),
      lamport: guestPriv.nextLamport(),
      at: 9_999_999_999_999,
      visibility: 'room',
      commitId: uuid(3501),
      scope: 'doc',
      parentCommits: [],
      docFrontier: guestPriv.docs.get(approvedDoc.nodeId)!.doc.frontier(),
      docRev: approvedRevA,
    };
    const sealedForged = await guestPriv.sealRecord(forgedCommit, VfsObjKind.Commit, ep.key, 'human');
    await host.acceptRecord(sealedForged.packet, lookup);
    await host.writeDoc({
      nodeIdOrPath: 'dash/forged-since.html',
      content: '<p>host-on-top</p><script>MALLORY</script>',
      requestId: uuid(3502),
    });
    const forgedDelta = host.attributeRevision('dash/forged-since.html', { sinceRev: approvedRevA });
    expect(forgedDelta.complete).toBe(false);
    expect(forgedDelta.authorMemberIds).toContain(GUEST_MEMBER);
    // R4-N1: latestAt uses local receivedAt (never writer-chosen future `at = 9_999_999_999_999`).
    expect(forgedDelta.latestAt).toBeDefined();
    expect(forgedDelta.latestAt!).toBeLessThan(9_000_000_000_000);

    await host.close();
    await guest.close();
  });
});
