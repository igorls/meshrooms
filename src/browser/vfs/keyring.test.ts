import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode, verify } from '../protocol';
import {
  bytesToBase64,
  canonicalize,
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  importEncPublicKey,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignFn,
  type SignedRoster,
} from '../relay-crypto';
import { signDelegatedEntry, signDeviceCapability } from '../roster-crypto';
import { verifiedPriorHosts } from '../roster-signer';
import {
  VFS_EPOCH_WRAP_DOMAIN,
  VFS_GRANT_WRAP_DOMAIN,
  VFS_KEY_COMMIT_DOMAIN,
  VFS_KEY_GRANT_SIG_DOMAIN,
  VFS_KEY_PACKET_MAX_BYTES,
  VFS_KEY_WRAP_SIG_DOMAIN,
  VfsError,
  VfsObjKind,
  type VfsErrorCode,
} from './constants';
import {
  concatBytes,
  constantTimeEqual,
  deriveVfsDeviceSealKey,
  generateVfsKey,
  opBindingKey,
  openVfsEnvelope,
  sealVfsEnvelope,
  sha256Hex,
  utf8Bytes,
} from './envelope';
import {
  VfsKeyring,
  computeRevocationPrefixCidDigest,
  computeVfsKeyCommit,
  hashEpochHeaderBody,
  isRecordAllowedByRevocationCutoff,
  openEpochRecordFromStorage,
  sealEpochRecordForStorage,
  verifyKeyEpochHeader,
  type VfsKeyWrapChunk,
  type VfsKeyWrapChunkBody,
  type VfsRevocationCutoff,
} from './keyring';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ROOM = '22222222-2222-4222-8222-222222222222';

type TestPeer = {
  id: string;
  memberId: string;
  role: 'human' | 'agent';
  operatorId?: string;
  signPub: string;
  encPub: string;
  encKeys: CryptoKeyPair;
  encVersion: number;
  sign: SignFn;
};

async function makePeer(opts: {
  memberId: string;
  role?: 'human' | 'agent';
  operatorId?: string;
  encVersion?: number;
}): Promise<TestPeer> {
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
    role: opts.role ?? 'human',
    operatorId: opts.operatorId,
    signPub,
    encPub,
    encKeys,
    encVersion: opts.encVersion ?? 1,
    sign,
  };
}

async function toRosterEntry(peer: TestPeer, room = ROOM_ID): Promise<RosterEntry> {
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

async function buildSignedRoster(options: {
  room?: string;
  version: number;
  prev?: SignedRoster;
  host: TestPeer;
  signer?: TestPeer;
  peers: TestPeer[];
  removed?: { id: string; at: number; revoked: boolean }[];
  at?: number;
  /** The member record (roster-workspace.ts): members flagged with the workspace, and whether history is on. */
  memberJoins?: { id: string; at: number; workspace?: true }[];
  historyForNewcomers?: true;
}): Promise<SignedRoster> {
  const room = options.room ?? ROOM_ID;
  const devices = await Promise.all(options.peers.map(p => toRosterEntry(p, room)));
  const body: RosterBody = {
    v: 1,
    room,
    version: options.version,
    prev: options.prev ? await hashRosterBody(options.prev.body) : '',
    at: options.at ?? 1_750_000_000_000 + options.version * 1_000,
    host: options.host.id,
    devices,
    removed: options.removed ?? [],
    ...(options.memberJoins ? { memberJoins: options.memberJoins } : {}),
    ...(options.historyForNewcomers ? { historyForNewcomers: true as const } : {}),
  };
  return signRoster(body, (options.signer ?? options.host).sign);
}

function makeKeyring(peer: TestPeer, pinnedHost?: string, now = () => 1_750_000_010_000): VfsKeyring {
  return new VfsKeyring({
    roomId: ROOM_ID,
    selfDeviceId: peer.id,
    selfEncPrivateKey: peer.encKeys.privateKey,
    selfEncVersion: peer.encVersion,
    sign: peer.sign,
    pinnedHost,
    now,
  });
}

async function expectVfsError(promise: Promise<unknown> | (() => unknown), code: VfsErrorCode) {
  let caught: unknown;
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VfsError);
  expect((caught as VfsError).code).toBe(code);
}

describe('VfsKeyring — host-only Epoch-1 bootstrap & fail-closed behavior', () => {
  test('uninitialized keyring fails closed with VFS_EPOCH_UNINITIALIZED', async () => {
    const guest = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const kr = makeKeyring(guest);
    expect(kr.isInitialized()).toBe(false);
    expect(kr.activeEpoch).toBe(0);
    await expectVfsError(() => kr.requireActiveEpoch(), 'VFS_EPOCH_UNINITIALIZED');
  });

  test('non-host cannot mint Epoch 1 (prevents dual-genesis forks)', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const guest = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const roster = await buildSignedRoster({ version: 1, host, peers: [host, guest] });

    const guestKr = makeKeyring(guest, host.id.slice(0, 32));
    await expectVfsError(guestKr.bootstrapEpoch1(roster), 'VFS_EPOCH_UNAUTHORIZED');
    expect(guestKr.isInitialized()).toBe(false);
  });

  test('host bootstraps Epoch 1 and all active devices unwrap identical RK_1 verified against keyCommit', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const guest = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const agent = await makePeer({
      memberId: 'cccc3333-3333-4333-8333-333333333333',
      role: 'agent',
      operatorId: host.memberId,
    });
    const roster = await buildSignedRoster({ version: 1, host, peers: [host, guest, agent] });

    const hostKr = makeKeyring(host, host.id.slice(0, 32));
    const guestKr = makeKeyring(guest, host.id.slice(0, 32));
    const agentKr = makeKeyring(agent, host.id.slice(0, 32));

    const { header, wrapChunks, record } = await hostKr.bootstrapEpoch1(roster);
    expect(header.body.epoch).toBe(1);
    expect(header.body.prevEpochHash).toBe('');
    expect(wrapChunks.length).toBe(1);
    expect(await computeVfsKeyCommit(ROOM_ID, 1, record.key)).toBe(header.body.keyCommit);

    // Calling bootstrapEpoch1 twice is rejected.
    await expectVfsError(hostKr.bootstrapEpoch1(roster), 'VFS_EPOCH_ROLLBACK');

    const guestRec = await guestKr.acceptEpochBroadcast({ header, wrapChunks, roster });
    const agentRec = await agentKr.acceptEpochBroadcast({ header, wrapChunks, roster });
    expect(constantTimeEqual(guestRec.key, record.key)).toBe(true);
    expect(constantTimeEqual(agentRec.key, record.key)).toBe(true);
    expect(guestKr.activeEpoch).toBe(1);
    expect(agentKr.activeEpoch).toBe(1);
  });

  test('solo host room bootstraps Epoch 1 cleanly with empty wrapChunks', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const roster = await buildSignedRoster({ version: 1, host, peers: [host] });
    const hostKr = makeKeyring(host);
    const { wrapChunks, record } = await hostKr.bootstrapEpoch1(roster);
    expect(wrapChunks).toEqual([]);
    expect(hostKr.activeEpoch).toBe(1);
    expect(record.epoch).toBe(1);
  });

  test('defeats host wrap-equivocation via keyCommit verification', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const guest = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const roster = await buildSignedRoster({ version: 1, host, peers: [host, guest] });

    // Honest header commits to realKey, but malicious host wraps fakeKey to guest under the same epk!
    const realKey = generateVfsKey();
    const fakeKey = generateVfsKey();
    const epkPair = await generateEncKeyPair(false);
    const epk = await exportRawPublicKey(epkPair.publicKey);
    const keyCommit = await computeVfsKeyCommit(ROOM_ID, 1, realKey);

    const headerBody = canonicalize({
      kind: 'vfs-key-epoch' as const,
      v: 1 as const,
      roomId: ROOM_ID,
      epoch: 1,
      prevEpochHash: '',
      rosterVersion: 1,
      hostDeviceId: host.id,
      at: 1_750_000_005_000,
      epk,
      keyCommit,
    });
    const header = {
      body: headerBody,
      signature: await host.sign(canonicalize({ d: 'meshrooms-vfs-epoch-header-v1', body: headerBody })),
    };
    const headerHash = await hashEpochHeaderBody(headerBody);

    // Manually wrap fakeKey for guest with exact protocol HKDF/AES-GCM parameters.
    const guestPub = await importEncPublicKey(guest.encPub);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: guestPub }, epkPair.privateKey, 256);
    const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const salt = utf8Bytes(`${ROOM_ID}|1|${headerHash}`);
    const info = utf8Bytes(`${VFS_EPOCH_WRAP_DOMAIN}${ROOM_ID}|1|${host.id}|${guest.id}|${guest.encVersion}`);
    const wrapKey = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: info }, wrapKey, fakeKey));

    const chunkBody: VfsKeyWrapChunkBody = canonicalize({
      kind: 'vfs-key-wrap',
      v: 1,
      roomId: ROOM_ID,
      epoch: 1,
      headerHash,
      chunkIndex: 0,
      chunkCount: 1,
      senderDeviceId: host.id,
      wraps: { [guest.id]: bytesToBase64(concatBytes(iv, ct)) },
    });
    const fakeChunk: VfsKeyWrapChunk = {
      body: chunkBody,
      signature: await host.sign(canonicalize({ d: VFS_KEY_WRAP_SIG_DOMAIN, body: chunkBody })),
    };

    const guestKr = makeKeyring(guest, host.id.slice(0, 32));
    await expectVfsError(
      guestKr.acceptEpochBroadcast({ header, wrapChunks: [fakeChunk], roster }),
      'VFS_KEY_COMMIT_MISMATCH',
    );
    expect(guestKr.isInitialized()).toBe(false);
  });
});

describe('VfsKeyring — forward-only rotation, revocation & anti-rollback', () => {
  test('host rotates epoch on member revocation; active peer reads old+new, revoked peer locked out', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const eve = await makePeer({ memberId: 'eeee5555-5555-4555-8555-555555555555' });

    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, alice, eve] });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, host.id.slice(0, 32));
    const eveKr = makeKeyring(eve, host.id.slice(0, 32));

    const ep1 = await hostKr.bootstrapEpoch1(rosterV1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });
    await eveKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });

    // Seal an Epoch 1 op.
    const binding1 = opBindingKey(host.id, 1, '77777777-7777-4777-8777-777777777777');
    const op1 = await sealVfsEnvelope({
      roomId: ROOM_ID,
      epoch: 1,
      objKind: VfsObjKind.DocOp,
      key: hostKr.requireActiveEpoch().key,
      plaintext: utf8Bytes('epoch-1-text'),
      bindingKey: binding1,
    });

    // Host revokes Eve -> Roster v2 excludes Eve -> Host rotates to Epoch 2.
    const rosterV2 = await buildSignedRoster({
      version: 2,
      prev: rosterV1,
      host,
      peers: [host, alice],
      removed: [{ id: eve.id, at: 1_750_000_020_000, revoked: true }],
    });

    // Non-host cannot rotate epoch.
    await expectVfsError(aliceKr.rotateEpoch(rosterV2), 'VFS_EPOCH_UNAUTHORIZED');

    const ep2 = await hostKr.rotateEpoch(rosterV2);
    expect(ep2.header.body.epoch).toBe(2);
    expect(ep2.header.body.prevEpochHash).toBe(ep1.record.headerHash);
    expect(constantTimeEqual(ep2.record.key, ep1.record.key)).toBe(false);

    // Alice accepts Epoch 2 and can still read Epoch 1 + decrypt Epoch 2.
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV2 });
    expect(aliceKr.activeEpoch).toBe(2);
    expect(aliceKr.listEpochs()).toEqual([1, 2]);

    const binding2 = opBindingKey(host.id, 2, '88888888-8888-4888-8888-888888888888');
    const op2 = await sealVfsEnvelope({
      roomId: ROOM_ID,
      epoch: 2,
      objKind: VfsObjKind.DocOp,
      key: hostKr.requireActiveEpoch().key,
      plaintext: utf8Bytes('post-revocation-secret'),
      bindingKey: binding2,
    });

    // Alice decrypts both Epoch 1 and Epoch 2.
    const opened1 = await openVfsEnvelope({ bytes: op1.bytes, roomId: ROOM_ID, key: aliceKr.getKey(1)!, bindingKey: binding1 });
    const opened2 = await openVfsEnvelope({ bytes: op2.bytes, roomId: ROOM_ID, key: aliceKr.getKey(2)!, bindingKey: binding2 });
    expect(new TextDecoder().decode(opened1.plaintext)).toBe('epoch-1-text');
    expect(new TextDecoder().decode(opened2.plaintext)).toBe('post-revocation-secret');

    // Eve cannot unwrap Epoch 2 AND cannot decrypt op2 with Epoch 1 key.
    await expectVfsError(
      eveKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV2 }),
      'VFS_DECRYPT_FAILED',
    );
    await expectVfsError(
      openVfsEnvelope({ bytes: op2.bytes, roomId: ROOM_ID, key: eveKr.getKey(1)!, bindingKey: binding2 }),
      'VFS_MALLEABLE_ENVELOPE',
    );

    // Rollback & equivocation defenses on Alice:
    // 1) Replaying a different header for Epoch 2 fails.
    const hostKrFork = makeKeyring(host);
    const fork1 = await hostKrFork.bootstrapEpoch1(rosterV1);
    const fork2 = await hostKrFork.rotateEpoch(rosterV2);
    await expectVfsError(
      aliceKr.acceptEpochBroadcast({ header: fork2.header, wrapChunks: fork2.wrapChunks, roster: rosterV2 }),
      'VFS_EPOCH_ROLLBACK',
    );
    // 2) Replaying a different Epoch 1 fails.
    await expectVfsError(
      aliceKr.acceptEpochBroadcast({ header: fork1.header, wrapChunks: fork1.wrapChunks, roster: rosterV1 }),
      'VFS_EPOCH_ROLLBACK',
    );
    // 3) Broken prevEpochHash on Epoch 3 fails.
    const brokenHeaderBody = canonicalize({ ...ep2.header.body, epoch: 3, prevEpochHash: 'f'.repeat(64) });
    const brokenHeader = {
      body: brokenHeaderBody,
      signature: await host.sign(canonicalize({ d: 'meshrooms-vfs-epoch-header-v1', body: brokenHeaderBody })),
    };
    await expectVfsError(
      aliceKr.acceptEpochBroadcast({ header: brokenHeader, wrapChunks: ep2.wrapChunks, roster: rosterV2 }),
      'VFS_EPOCH_ROLLBACK',
    );
    // 4) Wrong host pin fails.
    const wrongPinKr = makeKeyring(alice, '0000000000000000');
    await expectVfsError(
      wrongPinKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
  });

  test('supports multi-chunk wrap distribution for >64 recipients', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const others: TestPeer[] = [];
    for (let i = 0; i < 68; i++) {
      others.push(await makePeer({ memberId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    }
    const roster = await buildSignedRoster({ version: 1, host, peers: [host, ...others] });
    const hostKr = makeKeyring(host);
    const { header, wrapChunks, record } = await hostKr.bootstrapEpoch1(roster);

    expect(wrapChunks.length).toBe(2);
    expect(Object.keys(wrapChunks[0].body.wraps).length).toBe(64);
    expect(Object.keys(wrapChunks[1].body.wraps).length).toBe(4);

    // Pick a peer guaranteed to land in chunk 1 (highest sorted deviceId).
    const lastPeer = [...others].sort((a, b) => (a.id < b.id ? -1 : 1)).at(-1)!;
    const lastKr = makeKeyring(lastPeer, host.id.slice(0, 32));
    const rec = await lastKr.acceptEpochBroadcast({ header, wrapChunks, roster });
    expect(constantTimeEqual(rec.key, record.key)).toBe(true);
  });
});

describe('VfsKeyring — offline-host delegated grants, host transfer & storage sealing', () => {
  test('admitted human grants RK_1..RK_2 to delegated newcomer while host is offline; newcomer verifies host keyCommit', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const agent = await makePeer({
      memberId: 'cccc3333-3333-4333-8333-333333333333',
      role: 'agent',
      operatorId: alice.memberId,
    });

    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, alice] });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, host.id.slice(0, 32));

    const ep1 = await hostKr.bootstrapEpoch1(rosterV1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });

    const rosterV2 = await buildSignedRoster({ version: 2, prev: rosterV1, host, peers: [host, alice] });
    const ep2 = await hostKr.rotateEpoch(rosterV2);
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV2 });

    // Host is now offline. Alice certifies her new agent with a delegated cert and grants RK_1..RK_2!
    const agentBase = await toRosterEntry(agent);
    const cert = await signDelegatedEntry(alice.sign, ROOM_ID, agentBase, alice.id);
    const delegatedAgentEntry: RosterEntry = { ...agentBase, cert };

    const grant = await aliceKr.createKeyGrant({ recipient: delegatedAgentEntry, roster: rosterV2 });
    expect(grant.body.entries.length).toBe(2);

    const agentKr = makeKeyring(agent, host.id.slice(0, 32));
    const installed = await agentKr.acceptKeyGrant({ grant, roster: rosterV2 });
    expect(installed.length).toBe(2);
    expect(agentKr.activeEpoch).toBe(2);
    expect(constantTimeEqual(agentKr.getKey(1)!, ep1.record.key)).toBe(true);
    expect(constantTimeEqual(agentKr.getKey(2)!, ep2.record.key)).toBe(true);

    // An agent CANNOT issue key grants to others.
    const rosterV3 = await buildSignedRoster({ version: 3, prev: rosterV2, host, peers: [host, alice, agent] });
    const newcomer = await makePeer({ memberId: 'dddd4444-4444-4444-8444-444444444444' });
    const newcomerEntry = await toRosterEntry(newcomer);
    const rosterV4 = await buildSignedRoster({ version: 4, prev: rosterV3, host, peers: [host, alice, agent, newcomer] });
    await expectVfsError(
      agentKr.createKeyGrant({ recipient: newcomerEntry, roster: rosterV4 }),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // Malicious human granter trying to forge a header signed by Alice instead of Host fails closed!
    const forgedHeaderBody = { ...ep1.header.body, hostDeviceId: alice.id };
    const forgedGrant = {
      ...grant,
      body: {
        ...grant.body,
        entries: [{
          ...grant.body.entries[0],
          header: {
            body: forgedHeaderBody,
            signature: await alice.sign(canonicalize({ d: 'meshrooms-vfs-epoch-header-v1', body: forgedHeaderBody })),
          },
        }],
      },
    };
    const forgedGrantSigned = {
      body: forgedGrant.body,
      signature: await alice.sign(canonicalize({ d: 'meshrooms-vfs-key-grant-v1', body: forgedGrant.body })),
    };
    const victimKr = makeKeyring(agent, host.id.slice(0, 32));
    await expectVfsError(
      victimKr.acceptKeyGrant({ grant: forgedGrantSigned, roster: rosterV2 }),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // Malicious granter validly wrapping a DIFFERENT key under the real host-signed Epoch 1 header
    // MUST fail closed specifically with VFS_KEY_COMMIT_MISMATCH!
    const badEpkPair = await generateEncKeyPair(false);
    const badEpk = await exportRawPublicKey(badEpkPair.publicKey);
    const fakeRoomKey = generateVfsKey();
    const ep1HeaderHash = await hashEpochHeaderBody(ep1.header.body);
    const agentPub = await importEncPublicKey(agent.encPub);
    const grantShared = await crypto.subtle.deriveBits({ name: 'ECDH', public: agentPub }, badEpkPair.privateKey, 256);
    const grantHkdf = await crypto.subtle.importKey('raw', grantShared, 'HKDF', false, ['deriveKey']);
    const gSalt = utf8Bytes(`grant|${ROOM_ID}|1|${ep1HeaderHash}`);
    const gInfo = utf8Bytes(`${VFS_GRANT_WRAP_DOMAIN}${ROOM_ID}|1|${alice.id}|${agent.id}|${agent.encVersion}`);
    const gWrapKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: gSalt, info: gInfo },
      grantHkdf,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const gIv = new Uint8Array(12);
    crypto.getRandomValues(gIv);
    const gCt = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: gIv, additionalData: gInfo }, gWrapKey, fakeRoomKey),
    );
    const evilGrantBody = canonicalize({
      kind: 'vfs-key-grant' as const,
      v: 1 as const,
      roomId: ROOM_ID,
      rosterVersion: rosterV2.body.version,
      granterDeviceId: alice.id,
      recipientDeviceId: agent.id,
      recipientEncVersion: agent.encVersion,
      epk: badEpk,
      at: 1_750_000_050_000,
      entries: [{ header: ep1.header, wrappedKey: bytesToBase64(concatBytes(gIv, gCt)) }],
    });
    const evilGrant = {
      body: evilGrantBody,
      signature: await alice.sign(canonicalize({ d: VFS_KEY_GRANT_SIG_DOMAIN, body: evilGrantBody })),
    };
    const victim2 = makeKeyring(agent, host.id.slice(0, 32));
    await expectVfsError(
      victim2.acceptKeyGrant({ grant: evilGrant, roster: rosterV2 }),
      'VFS_KEY_COMMIT_MISMATCH',
    );
    expect(victim2.isInitialized()).toBe(false);
  });

  test('supports historical epoch verification across host transfer via trustedPriorHosts', async () => {
    const hostA = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const hostB = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const newcomer = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });

    const rosterV1 = await buildSignedRoster({ version: 1, host: hostA, peers: [hostA, hostB] });
    const krA = makeKeyring(hostA);
    const krB = makeKeyring(hostB, hostA.id.slice(0, 32));
    const ep1 = await krA.bootstrapEpoch1(rosterV1);
    await krB.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });

    // Transfer host A -> B (v2 signed by A naming B, v3 signed by B).
    const rosterV2 = await buildSignedRoster({ version: 2, prev: rosterV1, host: hostB, signer: hostA, peers: [hostA, hostB] });
    const rosterV3 = await buildSignedRoster({ version: 3, prev: rosterV2, host: hostB, peers: [hostA, hostB, newcomer] });

    // Host B rotates to Epoch 2 after transfer.
    const krBAsNewHost = makeKeyring(hostB, hostB.id.slice(0, 32));
    await krBAsNewHost.hydrate([krB.getRecord(1)!]);
    const ep2 = await krBAsNewHost.rotateEpoch(rosterV3);

    const newcomerEntry = await toRosterEntry(newcomer);
    const grant = await krBAsNewHost.createKeyGrant({ recipient: newcomerEntry, roster: rosterV3 });

    // Without trustedPriorHosts, Epoch 1 (signed by former host A) fails closed.
    const krNew1 = makeKeyring(newcomer, hostB.id.slice(0, 32));
    await expectVfsError(krNew1.acceptKeyGrant({ grant, roster: rosterV3 }), 'VFS_EPOCH_UNAUTHORIZED');

    // With verified prior host key from roster chain, both epochs install and verify cleanly!
    const krNew2 = makeKeyring(newcomer, hostB.id.slice(0, 32));
    await krNew2.acceptKeyGrant({
      grant,
      roster: rosterV3,
      trustedPriorHosts: { [hostA.id]: hostA.signPub },
    });
    expect(krNew2.listEpochs()).toEqual([1, 2]);
    expect(constantTimeEqual(krNew2.getKey(1)!, ep1.record.key)).toBe(true);
    expect(constantTimeEqual(krNew2.getKey(2)!, ep2.record.key)).toBe(true);
  });

  test('existing member pinned to hostA accepts Epoch 2 broadcast from hostB after transfer-host only with trustedPriorHosts', async () => {
    const hostA = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const hostB = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const memberC = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });

    const rosterV1 = await buildSignedRoster({ version: 1, host: hostA, peers: [hostA, hostB, memberC] });
    const krA = makeKeyring(hostA);
    const krB = makeKeyring(hostB, hostA.id.slice(0, 32));
    const krC = makeKeyring(memberC, hostA.id.slice(0, 32));

    const ep1 = await krA.bootstrapEpoch1(rosterV1);
    await krB.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });
    await krC.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });
    expect(krC.hostPin).toBe(hostA.id);

    // Legitimate host transfer A -> B; Host B rotates to Epoch 2.
    const rosterV2 = await buildSignedRoster({ version: 2, prev: rosterV1, host: hostB, signer: hostA, peers: [hostA, hostB, memberC] });
    const rosterV3 = await buildSignedRoster({ version: 3, prev: rosterV2, host: hostB, peers: [hostA, hostB, memberC] });
    const ep2 = await krB.rotateEpoch(rosterV3);

    // Without trustedPriorHosts, existing member C (pinned to hostA) fails closed!
    await expectVfsError(
      krC.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV3 }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    expect(krC.activeEpoch).toBe(1);

    // With verified prior host A in trustedPriorHosts, member C transitions smoothly to Epoch 2 and pins hostB!
    await krC.acceptEpochBroadcast({
      header: ep2.header,
      wrapChunks: ep2.wrapChunks,
      roster: rosterV3,
      trustedPriorHosts: { [hostA.id]: hostA.signPub },
    });
    expect(krC.activeEpoch).toBe(2);
    expect(krC.hostPin).toBe(hostB.id);
    expect(constantTimeEqual(krC.getKey(2)!, ep2.record.key)).toBe(true);
  });

  test('backfilling Epoch 1 when Epoch 2 is already held rejects unchained fork and accepts authentic chain', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const bob = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });

    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, alice, bob] });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, host.id.slice(0, 32));
    const ep1 = await hostKr.bootstrapEpoch1(rosterV1);
    const ep2 = await hostKr.rotateEpoch(rosterV1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV1 });

    // Bob initially joins with ONLY Epoch 2 (e.g., snapshot-only join, then later backfills Epoch 1).
    const bobKr = makeKeyring(bob, host.id.slice(0, 32));
    await bobKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV1 });
    expect(bobKr.listEpochs()).toEqual([2]);

    // A rogue forked Epoch 1 signed by host (different keyCommit / headerHash) MUST NOT backfill!
    const forkHostKr = makeKeyring(host);
    await forkHostKr.bootstrapEpoch1(rosterV1);
    const bobEntry = await toRosterEntry(bob);
    const forkGrant = await forkHostKr.createKeyGrant({ recipient: bobEntry, roster: rosterV1, epochs: [1] });
    await expectVfsError(
      bobKr.acceptKeyGrant({ grant: forkGrant, roster: rosterV1 }),
      'VFS_EPOCH_ROLLBACK',
    );
    expect(bobKr.listEpochs()).toEqual([2]);

    // The authentic Epoch 1 matching ep2.prevEpochHash backfills cleanly!
    const realGrant = await aliceKr.createKeyGrant({ recipient: bobEntry, roster: rosterV1, epochs: [1] });
    await bobKr.acceptKeyGrant({ grant: realGrant, roster: rosterV1 });
    expect(bobKr.listEpochs()).toEqual([1, 2]);
    expect(constantTimeEqual(bobKr.getKey(1)!, ep1.record.key)).toBe(true);
  });

  test('rotateEpoch does not prematurely mark prev.revokedAt if mintEpoch fails', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const guest = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, guest] });
    const hostKr = makeKeyring(host);
    await hostKr.bootstrapEpoch1(rosterV1);
    expect(hostKr.getRecord(1)?.revokedAt).toBeUndefined();

    // Corrupt guest's enc key in a bad roster so wrapRoomKeyForRecipient fails during mintEpoch.
    const badRoster: SignedRoster = {
      ...rosterV1,
      body: {
        ...rosterV1.body,
        version: 2,
        devices: rosterV1.body.devices.map(d => (d.id === guest.id ? { ...d, enc: 'invalid-key' } : d)),
      },
    };
    let threw = false;
    try {
      await hostKr.rotateEpoch(badRoster);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(hostKr.activeEpoch).toBe(1);
    expect(hostKr.getRecord(1)?.revokedAt).toBeUndefined();
  });

  test('seals and restores EpochKeyRecords under K_device_seal and hydrates VfsKeyring', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const roster = await buildSignedRoster({ version: 1, host, peers: [host] });
    const hostKr = makeKeyring(host);
    const ep1 = await hostKr.bootstrapEpoch1(roster);
    const ep2 = await hostKr.rotateEpoch(roster);

    const deviceSealKey = await deriveVfsDeviceSealKey(host.encKeys.privateKey, {
      roomId: ROOM_ID,
      deviceId: host.id,
    });
    const sealed1 = await sealEpochRecordForStorage(ROOM_ID, hostKr.getRecord(1)!, deviceSealKey);
    const sealed2 = await sealEpochRecordForStorage(ROOM_ID, ep2.record, deviceSealKey);

    const restored1 = await openEpochRecordFromStorage(ROOM_ID, 1, sealed1.bytes, deviceSealKey);
    const restored2 = await openEpochRecordFromStorage(ROOM_ID, 2, sealed2.bytes, deviceSealKey);

    // Cross-room & cross-epoch AAD binding rejects swapped storage keys.
    await expectVfsError(
      openEpochRecordFromStorage(OTHER_ROOM, 1, sealed1.bytes, deviceSealKey),
      'VFS_DECRYPT_FAILED',
    );
    await expectVfsError(
      openEpochRecordFromStorage(ROOM_ID, 2, sealed1.bytes, deviceSealKey),
      'VFS_DECRYPT_FAILED',
    );

    const freshKr = makeKeyring(host);
    await freshKr.hydrate([restored2, restored1]); // Out-of-order hydrate still chains cleanly!
    expect(freshKr.activeEpoch).toBe(2);
    expect(constantTimeEqual(freshKr.getKey(1)!, ep1.record.key)).toBe(true);
    expect(constantTimeEqual(freshKr.getKey(2)!, ep2.record.key)).toBe(true);
  });

  test('enforces >= 16 hex char host pin, monotonic rosterVersion in rotateEpoch/createKeyGrant, and spec keyCommit domain', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const eve = await makePeer({ memberId: 'eeee5555-5555-4555-8555-555555555555' });

    // 1. Spec keyCommit domain string matches `docs/flows/room-vfs.md` ("vfs-rk-commit-v1|")
    expect(VFS_KEY_COMMIT_DOMAIN).toBe('vfs-rk-commit-v1|');
    const rk = generateVfsKey();
    const expectedCommit = await sha256Hex(concatBytes(utf8Bytes(`vfs-rk-commit-v1|${ROOM_ID}|1|`), rk));
    expect(await computeVfsKeyCommit(ROOM_ID, 1, rk)).toBe(expectedCommit);

    // 2. Host pin < 16 hex chars (8 or 15 chars) MUST be rejected in VfsKeyring and verifyKeyEpochHeader
    await expectVfsError(() => makeKeyring(alice, host.id.slice(0, 8)), 'VFS_INVALID_ENVELOPE');
    await expectVfsError(() => makeKeyring(alice, host.id.slice(0, 15)), 'VFS_INVALID_ENVELOPE');
    expect(makeKeyring(alice, host.id.slice(0, 32)).hostPin).toBe(host.id.slice(0, 32));

    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, alice, eve] });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, host.id.slice(0, 32));
    const ep1 = await hostKr.bootstrapEpoch1(rosterV1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });

    await expectVfsError(
      verifyKeyEpochHeader(ep1.header, { roomId: ROOM_ID, roster: rosterV1, pinnedHost: host.id.slice(0, 8) }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    await expectVfsError(
      verifyKeyEpochHeader(ep1.header, { roomId: ROOM_ID, roster: rosterV1, pinnedHost: host.id.slice(0, 15) }),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // 3. Monotonic rosterVersion enforced in BOTH rotateEpoch AND createKeyGrant (rejects stale rosterV1 after rosterV2!)
    const rosterV2 = await buildSignedRoster({
      version: 2,
      prev: rosterV1,
      host,
      peers: [host, alice],
      removed: [{ id: eve.id, at: 1_750_000_020_000, revoked: true }],
    });
    const ep2 = await hostKr.rotateEpoch(rosterV2);
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV2 });

    // Rotating again with stale rosterV1 (which still contained removed Eve!) MUST fail!
    await expectVfsError(hostKr.rotateEpoch(rosterV1), 'VFS_EPOCH_ROLLBACK');

    // Issuing a key grant with stale rosterV1 (which still contained removed Eve!) MUST fail!
    const eveEntry = await toRosterEntry(eve);
    await expectVfsError(aliceKr.createKeyGrant({ recipient: eveEntry, roster: rosterV1 }), 'VFS_EPOCH_ROLLBACK');

    // Issuing a key grant to removed Eve even with rosterV2 MUST also fail!
    await expectVfsError(aliceKr.createKeyGrant({ recipient: eveEntry, roster: rosterV2 }), 'VFS_EPOCH_UNAUTHORIZED');
  });

  test('H1: signs, verifies, persists, and queries per-device revocationCutoffs in VfsKeyEpochHeaderBody', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const eve = await makePeer({ memberId: 'eeee5555-5555-4555-8555-555555555555' });
    const bob = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });

    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, alice, eve] });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, host.id.slice(0, 32));
    const ep1 = await hostKr.bootstrapEpoch1(rosterV1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });

    // Non-revocation header omits revocationCutoffs completely
    expect(ep1.header.body.revocationCutoffs).toBeUndefined();
    expect(hostKr.getRevocationCutoff(eve.id)).toBeUndefined();

    // Rotate to epoch 2 revoking Eve with signed revocation cutoff { seq: 12, lamport: 44 }
    const rosterV2 = await buildSignedRoster({
      version: 2,
      prev: rosterV1,
      host,
      peers: [host, alice, bob],
      removed: [{ id: eve.id, at: 1_750_000_020_000, revoked: true }],
    });
    const ep2 = await hostKr.rotateEpoch(rosterV2, {
      revocationCutoffs: {
        [eve.id]: { seq: 12, lamport: 44 },
      },
    });
    expect(ep2.header.body.revocationCutoffs).toEqual({ [eve.id]: { seq: 12, lamport: 44 } });

    // Tampering with revocationCutoffs invalidates the host signature!
    const tamperedHeader = {
      ...ep2.header,
      body: {
        ...ep2.header.body,
        revocationCutoffs: { [eve.id]: { seq: 999, lamport: 44 } },
      },
    };
    await expectVfsError(
      aliceKr.acceptEpochBroadcast({ header: tamperedHeader, wrapChunks: ep2.wrapChunks, roster: rosterV2 }),
      'VFS_INVALID_SIGNATURE',
    );

    // Authentic header installs cleanly and exposes cutoff on host, peer, and delegated grant recipient!
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV2 });
    expect(aliceKr.getRevocationCutoff(eve.id)).toEqual({ epoch: 2, seq: 12, lamport: 44 });
    expect(aliceKr.getAllRevocationCutoffs()).toEqual({ [eve.id]: { epoch: 2, seq: 12, lamport: 44 } });

    const bobKr = makeKeyring(bob, host.id.slice(0, 32));
    const bobEntry = await toRosterEntry(bob);
    const grants = await aliceKr.createKeyGrantPackets({ recipient: bobEntry, roster: rosterV2 });
    for (const g of grants) {
      await bobKr.acceptKeyGrant({ grant: g, roster: rosterV2 });
    }
    expect(bobKr.getRevocationCutoff(eve.id)).toEqual({ epoch: 2, seq: 12, lamport: 44 });

    // Later epoch cannot loosen an earlier revocation cutoff (earliest epoch & min bounds win!)
    const rosterV3 = await buildSignedRoster({
      version: 3,
      prev: rosterV2,
      host,
      peers: [host, alice, bob],
      removed: [{ id: eve.id, at: 1_750_000_020_000, revoked: true }],
    });
    const ep3 = await hostKr.rotateEpoch(rosterV3, {
      revocationCutoffs: { [eve.id]: { seq: 50, lamport: 100 } },
    });
    await aliceKr.acceptEpochBroadcast({ header: ep3.header, wrapChunks: ep3.wrapChunks, roster: rosterV3 });
    expect(aliceKr.getRevocationCutoff(eve.id)).toEqual({ epoch: 2, seq: 12, lamport: 44 });

    // Persists & re-verifies cleanly across K_device_seal storage round-trip
    const sealKey = await deriveVfsDeviceSealKey(alice.encKeys.privateKey, { roomId: ROOM_ID, deviceId: alice.id });
    const sealed2 = await sealEpochRecordForStorage(ROOM_ID, aliceKr.getRecord(2)!, sealKey);
    const opened2 = await openEpochRecordFromStorage(ROOM_ID, 2, sealed2.bytes, sealKey);
    const hydratedKr = makeKeyring(alice, host.id.slice(0, 32));
    await hydratedKr.hydrate([opened2]);
    expect(hydratedKr.getRevocationCutoff(eve.id)).toEqual({ epoch: 2, seq: 12, lamport: 44 });
  });

  test('H4: createKeyGrantPackets splits 35+ epochs into <= 18KB packets accepted in forward & reverse order + sync state persistence', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const newcomerFwd = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });
    const newcomerRev = await makePeer({ memberId: 'dddd4444-4444-4444-8444-444444444444' });

    const rosterV1 = await buildSignedRoster({
      version: 1,
      host,
      peers: [host, alice, newcomerFwd, newcomerRev],
    });
    const hostKr = makeKeyring(host);
    await hostKr.bootstrapEpoch1(rosterV1);

    // Mint 35 total epochs (1..35) so a single VfsKeyGrantPacket would exceed 18,000 bytes!
    for (let ep = 2; ep <= 35; ep++) {
      await hostKr.rotateEpoch(rosterV1);
    }
    expect(hostKr.activeEpoch).toBe(35);

    const fwdEntry = await toRosterEntry(newcomerFwd);
    const revEntry = await toRosterEntry(newcomerRev);

    const fwdPackets = await hostKr.createKeyGrantPackets({ recipient: fwdEntry, roster: rosterV1 });
    expect(fwdPackets.length).toBeGreaterThanOrEqual(2);

    const grantedEpochs: number[] = [];
    for (const pkt of fwdPackets) {
      const wireBytes = utf8Bytes(
        JSON.stringify({ kind: 'vfs-key-grant', v: 1, roomId: ROOM_ID, grant: pkt }),
      ).byteLength;
      expect(wireBytes).toBeLessThanOrEqual(VFS_KEY_PACKET_MAX_BYTES);
      grantedEpochs.push(...pkt.body.entries.map(e => e.header.body.epoch));
    }
    expect(grantedEpochs).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));

    // Forward-order installation recovers all 35 epoch keys cleanly
    const fwdKr = makeKeyring(newcomerFwd, host.id.slice(0, 32));
    for (const pkt of fwdPackets) {
      await fwdKr.acceptKeyGrant({ grant: pkt, roster: rosterV1 });
    }
    expect(fwdKr.listEpochs().length).toBe(35);
    expect(fwdKr.activeEpoch).toBe(35);
    for (let ep = 1; ep <= 35; ep++) {
      expect(constantTimeEqual(fwdKr.getKey(ep)!, hostKr.getKey(ep)!)).toBe(true);
    }

    // Reverse-order installation also chains and recovers all 35 epoch keys cleanly!
    const revPackets = await hostKr.createKeyGrantPackets({ recipient: revEntry, roster: rosterV1 });
    expect(revPackets.length).toBeGreaterThanOrEqual(2);
    const revKr = makeKeyring(newcomerRev, host.id.slice(0, 32));
    for (const pkt of [...revPackets].reverse()) {
      await revKr.acceptKeyGrant({ grant: pkt, roster: rosterV1 });
    }
    expect(revKr.listEpochs().length).toBe(35);
    expect(revKr.activeEpoch).toBe(35);
    for (let ep = 1; ep <= 35; ep++) {
      expect(constantTimeEqual(revKr.getKey(ep)!, hostKr.getKey(ep)!)).toBe(true);
    }

    // Keyring sync-state persistence helpers (rotatedRevokedIds & grantedDevices)
    const revokedDev = 'e'.repeat(64);
    hostKr.markRevokedRotated([revokedDev]);
    expect(hostKr.hasRotatedRevoked(revokedDev)).toBe(true);
    expect(hostKr.needsKeyGrant(fwdEntry.id, 1)).toBe(true);
    hostKr.markDeviceGranted(fwdEntry.id, 35, 1);
    expect(hostKr.needsKeyGrant(fwdEntry.id, 1)).toBe(false);
    expect(hostKr.needsKeyGrant(fwdEntry.id, 2)).toBe(true); // encVersion rotated!
    expect(hostKr.needsKeyGrant(fwdEntry.id, 1, 36)).toBe(true); // newer epoch!

    const exported = hostKr.exportSyncState();
    expect(exported.rotatedRevokedIds).toEqual([revokedDev]);
    expect(exported.grantedDevices[fwdEntry.id]).toEqual({ epoch: 35, encVersion: 1 });

    const reloadedKr = makeKeyring(host);
    reloadedKr.importSyncState(exported);
    expect(reloadedKr.hasRotatedRevoked(revokedDev)).toBe(true);
    expect(reloadedKr.getGrantedDevice(fwdEntry.id)).toEqual({ epoch: 35, encVersion: 1 });
    await expectVfsError(() => reloadedKr.importSyncState({ rotatedRevokedIds: ['not-hex'] }), 'VFS_INVALID_ENVELOPE');
  });

  test('R2-B3 & R2-B5: CID-committed revocation cutoffs block seq-hole/equivocation writes and scale > 128 cumulative revoked devices', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const eve = await makePeer({ memberId: 'eeee5555-5555-4555-8555-555555555555' });
    const frank = await makePeer({ memberId: 'ffff6666-6666-4666-8666-666666666666' });

    const rosterV1 = await buildSignedRoster({ version: 1, host, peers: [host, alice, eve, frank] });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, host.id.slice(0, 32));
    const ep1 = await hostKr.bootstrapEpoch1(rosterV1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: rosterV1 });

    // 1. R2-B3 Exact CID allowlist mode (<= 128 ops): Eve pushed seq 1 and seq 5 (holes at seq 2, 3, 4!)
    const cidSeq1 = '1'.repeat(64);
    const cidSeq5 = '5'.repeat(64);
    const forgedHoleCid = '2'.repeat(64);
    const forgedEquivCid = '9'.repeat(64);

    // Also test digest mode (> 128 ops) for Frank with contiguous prefix 1..150 + extraCids at seq 152
    const frankPrefixCids = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(64, 'a'));
    const frankDigest = await computeRevocationPrefixCidDigest(frankPrefixCids);
    const frankDigestReversed = await computeRevocationPrefixCidDigest([...frankPrefixCids].reverse());
    expect(frankDigest).toBe(frankDigestReversed);
    const frankExtraCid = 'f'.repeat(64);
    const frankForgedExtraCid = 'e'.repeat(64);

    const rosterV2 = await buildSignedRoster({
      version: 2,
      prev: rosterV1,
      host,
      peers: [host, alice],
      removed: [
        { id: eve.id, at: 1_750_000_020_000, revoked: true },
        { id: frank.id, at: 1_750_000_020_000, revoked: true },
      ],
    });
    const ep2 = await hostKr.rotateEpoch(rosterV2, {
      revocationCutoffs: {
        [eve.id]: { seq: 1, lamport: 10, exactCids: [cidSeq5, cidSeq1] }, // unsorted input -> normalized sorted!
        [frank.id]: { seq: 150, lamport: 200, contiguousCidDigest: frankDigest, extraCids: [frankExtraCid] },
      },
    });
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: rosterV2 });

    const eveCutoff = aliceKr.getRevocationCutoff(eve.id)!;
    expect(eveCutoff).toEqual({ epoch: 2, seq: 1, lamport: 10, exactCids: [cidSeq1, cidSeq5] });

    // Exact allowlist allows cidSeq1 & cidSeq5, BLOCKS unused seq hole (seq 2), BLOCKS equivocation at seq 5, BLOCKS epoch >= 2 & lamport > 10!
    expect(isRecordAllowedByRevocationCutoff(eveCutoff, { epoch: 1, seq: 1, lamport: 2, cid: cidSeq1 })).toBe(true);
    expect(isRecordAllowedByRevocationCutoff(eveCutoff, { epoch: 1, seq: 5, lamport: 10, cid: cidSeq5 })).toBe(true);
    expect(isRecordAllowedByRevocationCutoff(eveCutoff, { epoch: 1, seq: 2, lamport: 3, cid: forgedHoleCid })).toBe(false);
    expect(isRecordAllowedByRevocationCutoff(eveCutoff, { epoch: 1, seq: 5, lamport: 10, cid: forgedEquivCid })).toBe(false);
    expect(isRecordAllowedByRevocationCutoff(eveCutoff, { epoch: 2, seq: 1, lamport: 2, cid: cidSeq1 })).toBe(false);
    expect(isRecordAllowedByRevocationCutoff(eveCutoff, { epoch: 1, seq: 1, lamport: 11, cid: cidSeq1 })).toBe(false);

    // Digest mode allows 1..150 provisionally & exact extraCids for seq > 150, blocks unapproved seq > 150
    const frankCutoff = aliceKr.getRevocationCutoff(frank.id)!;
    expect(frankCutoff).toEqual({
      epoch: 2,
      seq: 150,
      lamport: 200,
      contiguousCidDigest: frankDigest,
      extraCids: [frankExtraCid],
    });
    expect(isRecordAllowedByRevocationCutoff(frankCutoff, { epoch: 1, seq: 42, lamport: 100, cid: frankPrefixCids[41]! })).toBe(true);
    expect(isRecordAllowedByRevocationCutoff(frankCutoff, { epoch: 1, seq: 152, lamport: 200, cid: frankExtraCid })).toBe(true);
    expect(isRecordAllowedByRevocationCutoff(frankCutoff, { epoch: 1, seq: 152, lamport: 200, cid: frankForgedExtraCid })).toBe(false);
    expect(isRecordAllowedByRevocationCutoff(frankCutoff, { epoch: 2, seq: 42, lamport: 100, cid: frankPrefixCids[41]! })).toBe(false);

    // Reject mutually exclusive exactCids + contiguousCidDigest and > 128 exactCids
    await expectVfsError(
      hostKr.rotateEpoch(rosterV2, {
        revocationCutoffs: {
          ['d'.repeat(64)]: { seq: 1, lamport: 1, exactCids: [cidSeq1], contiguousCidDigest: frankDigest },
        },
      }),
      'VFS_INVALID_ENVELOPE',
    );
    await expectVfsError(
      hostKr.rotateEpoch(rosterV2, {
        revocationCutoffs: {
          ['d'.repeat(64)]: {
            seq: 129,
            lamport: 129,
            exactCids: Array.from({ length: 129 }, (_, i) => i.toString(16).padStart(64, '0')),
          },
        },
      }),
      'VFS_LIMIT_EXCEEDED',
    );

    // 2. R2-B5: > 128 cumulative revoked devices across epochs (80 in Epoch 3 + 80 in Epoch 4 = 162 total!)
    const batch1: Record<string, VfsRevocationCutoff> = {};
    const batch2: Record<string, VfsRevocationCutoff> = {};
    for (let i = 0; i < 80; i++) {
      batch1[`1${i.toString(16).padStart(63, '0')}`] = { seq: 0, lamport: 0, exactCids: [] };
      batch2[`2${i.toString(16).padStart(63, '0')}`] = { seq: 1, lamport: 5, exactCids: [i.toString(16).padStart(64, 'c')] };
    }
    const ep3 = await hostKr.rotateEpoch(rosterV2, { revocationCutoffs: batch1 });
    await aliceKr.acceptEpochBroadcast({ header: ep3.header, wrapChunks: ep3.wrapChunks, roster: rosterV2 });
    const ep4 = await hostKr.rotateEpoch(rosterV2, { revocationCutoffs: batch2 });
    await aliceKr.acceptEpochBroadcast({ header: ep4.header, wrapChunks: ep4.wrapChunks, roster: rosterV2 });

    const allCutoffs = aliceKr.getAllRevocationCutoffs();
    expect(Object.keys(allCutoffs).length).toBe(162); // eve + frank + 80 + 80!
    expect(aliceKr.getRevocationCutoff(`1${(0).toString(16).padStart(63, '0')}`)).toEqual({
      epoch: 3,
      seq: 0,
      lamport: 0,
      exactCids: [],
    });
    expect(aliceKr.getRevocationCutoff(`2${(79).toString(16).padStart(63, '0')}`)).toEqual({
      epoch: 4,
      seq: 1,
      lamport: 5,
      exactCids: [(79).toString(16).padStart(64, 'c')],
    });
  });
});

describe('VfsKeyring — history for newcomers off: keys only for members with the workspace (roster-workspace.ts)', () => {
  const joinsOf = (flagged: TestPeer[], all: TestPeer[]) =>
    [...new Map(all.map(p => [p.memberId, p])).values()].map((p, i) => ({
      id: p.memberId, at: 100 * (i + 1), ...(flagged.some(f => f.memberId === p.memberId) ? { workspace: true as const } : {}),
    }));

  test('a newcomer without the flag gets no epoch wrap and no key grant, from the host or a member; shared later, every epoch', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const newcomer = await makePeer({ memberId: 'dddd4444-4444-4444-8444-444444444444' });
    const pin = host.id.slice(0, 32);

    // History on: the room's first epoch, for every member.
    const v1 = await buildSignedRoster({ version: 1, host, peers: [host, alice], memberJoins: joinsOf([host, alice], [host, alice]), historyForNewcomers: true });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, pin);
    const ep1 = await hostKr.bootstrapEpoch1(v1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: v1 });

    // History off; the newcomer is admitted without the host's tick.
    const all = [host, alice, newcomer];
    const v2 = await buildSignedRoster({ version: 2, prev: v1, host, peers: all, memberJoins: joinsOf([host, alice], all) });
    const ep2 = await hostKr.rotateEpoch(v2);
    const wrapped = ep2.wrapChunks.flatMap(c => Object.keys(c.body.wraps));
    expect(wrapped).toContain(alice.id);
    expect(wrapped).not.toContain(newcomer.id);
    const newcomerKr = makeKeyring(newcomer, pin);
    await expect(newcomerKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: v2 })).rejects.toThrow();
    expect(newcomerKr.activeEpoch).toBe(0);
    await aliceKr.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: v2 });

    const newcomerEntry = await toRosterEntry(newcomer);
    await expectVfsError(hostKr.createKeyGrant({ recipient: newcomerEntry, roster: v2 }), 'VFS_EPOCH_UNAUTHORIZED');
    await expectVfsError(aliceKr.createKeyGrant({ recipient: newcomerEntry, roster: v2 }), 'VFS_EPOCH_UNAUTHORIZED');

    // A service replaying the roster from before (history on) moves no holder back to it.
    const cert = await signDelegatedEntry(alice.sign, ROOM_ID, newcomerEntry, alice.id);
    await expectVfsError(aliceKr.createKeyGrant({ recipient: { ...newcomerEntry, cert }, roster: v1 }), 'VFS_EPOCH_ROLLBACK');
    // Nor can it set the flag itself: the roster is the host's signed body, and one changed after signing is not the host's.
    const forged = { ...v2, body: { ...v2.body, memberJoins: joinsOf(all, all) } };
    expect(await verify(host.signPub, v2.body, v2.signature)).toBe(true);
    expect(await verify(host.signPub, forged.body, forged.signature)).toBe(false);

    // The host shares it later: the next roster flags the newcomer, and a grant carries every epoch, the first included.
    const v3 = await buildSignedRoster({ version: 3, prev: v2, host, peers: all, memberJoins: joinsOf(all, all) });
    const grant = await aliceKr.createKeyGrant({ recipient: newcomerEntry, roster: v3 });
    const installed = await newcomerKr.acceptKeyGrant({ grant, roster: v3 });
    expect(installed.length).toBe(2);
    expect(constantTimeEqual(newcomerKr.getKey(1)!, ep1.record.key)).toBe(true);
    expect(constantTimeEqual(newcomerKr.getKey(2)!, ep2.record.key)).toBe(true);
  });

  test('companion device: another device of a member with it is granted nothing until the host lists it', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const alice = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const phone = await makePeer({ memberId: alice.memberId });
    const pin = host.id.slice(0, 32);
    const v1 = await buildSignedRoster({ version: 1, host, peers: [host, alice], memberJoins: joinsOf([host, alice], [host, alice]) });
    const hostKr = makeKeyring(host);
    const aliceKr = makeKeyring(alice, pin);
    const ep1 = await hostKr.bootstrapEpoch1(v1);
    await aliceKr.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: v1 });

    // Alice certifies her phone herself; with history off it waits for the host's roster.
    const phoneBase = await toRosterEntry(phone);
    const cert = await signDelegatedEntry(alice.sign, ROOM_ID, phoneBase, alice.id);
    await expectVfsError(aliceKr.createKeyGrant({ recipient: { ...phoneBase, cert }, roster: v1 }), 'VFS_EPOCH_UNAUTHORIZED');

    // Listed by the host under Alice, who has the workspace: it is granted.
    const v2 = await buildSignedRoster({ version: 2, prev: v1, host, peers: [host, alice, phone], memberJoins: joinsOf([host, alice], [host, alice]) });
    const grant = await aliceKr.createKeyGrant({ recipient: phoneBase, roster: v2 });
    const phoneKr = makeKeyring(phone, pin);
    expect((await phoneKr.acceptKeyGrant({ grant, roster: v2 })).length).toBe(1);
  });

  test('history on: a member without the flag is wrapped and granted as before', async () => {
    const host = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const guest = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const v1 = await buildSignedRoster({ version: 1, host, peers: [host, guest], memberJoins: joinsOf([host], [host, guest]), historyForNewcomers: true });
    const ep1 = await makeKeyring(host).bootstrapEpoch1(v1);
    expect(ep1.wrapChunks.flatMap(c => Object.keys(c.body.wraps))).toContain(guest.id);
  });

  test('fills two consecutive missed pre-handoff headers newest first via prevEpochHash and preserves active epoch and host pin', async () => {
    const hostA = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const hostB = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const memberC = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });

    const r1 = await buildSignedRoster({ version: 1, host: hostA, peers: [hostA, hostB, memberC] });
    const r2 = await buildSignedRoster({ version: 2, prev: r1, host: hostA, peers: [hostA, hostB, memberC] });
    const krA = makeKeyring(hostA);
    const krB = makeKeyring(hostB, hostA.id.slice(0, 32));
    const krC = makeKeyring(memberC, hostA.id.slice(0, 32));

    const ep1 = await krA.bootstrapEpoch1(r1);
    const ep2 = await krA.rotateEpoch(r2);
    const ep3 = await krA.rotateEpoch(r2);

    // Host B receives all 3 epochs; Member C only receives Epoch 1 (misses consecutive Epochs 2 and 3).
    for (const ep of [ep1, ep2, ep3]) {
      await krB.acceptEpochBroadcast({ header: ep.header, wrapChunks: ep.wrapChunks, roster: r2 });
    }
    await krC.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: r1 });

    // Host A transfers host to Host B (r3 signed by A naming B; r4 signed by B).
    const r3 = await buildSignedRoster({ version: 3, prev: r2, host: hostB, signer: hostA, peers: [hostA, hostB, memberC] });
    const r4 = await buildSignedRoster({ version: 4, prev: r3, host: hostB, peers: [hostA, hostB, memberC] });
    const ep4 = await krB.rotateEpoch(r4);

    const chain = verifiedPriorHosts({ roster: r4, history: [r1, r2, r3] });
    expect(chain.currentHostFromVersion).toBe(3);
    expect(chain.trustedPriorHosts?.[hostA.id]).toEqual([
      { signPublicKey: hostA.signPub, fromVersion: 1, toVersion: 2 },
    ]);

    // Member C accepts Epoch 4 from new Host B.
    await krC.acceptEpochBroadcast({
      header: ep4.header,
      wrapChunks: ep4.wrapChunks,
      roster: r4,
      ...chain,
    });
    expect(krC.listEpochs()).toEqual([1, 4]);
    expect(krC.activeEpoch).toBe(4);
    expect(krC.hostPin).toBe(hostB.id);

    // Out-of-order Epoch 2 before Epoch 3 has no authenticated successor yet -> rejected!
    await expectVfsError(
      krC.acceptEpochBroadcast({
        header: ep2.header,
        wrapChunks: ep2.wrapChunks,
        roster: r4,
        ...chain,
      }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    expect(krC.listEpochs()).toEqual([1, 4]);

    // Filling newest-first (Epoch 3 anchored to held Epoch 4, then Epoch 2 anchored to Epoch 3) succeeds!
    await krC.acceptEpochBroadcast({
      header: ep3.header,
      wrapChunks: ep3.wrapChunks,
      roster: r4,
      ...chain,
    });
    await krC.acceptEpochBroadcast({
      header: ep2.header,
      wrapChunks: ep2.wrapChunks,
      roster: r4,
      ...chain,
    });

    expect(krC.listEpochs()).toEqual([1, 2, 3, 4]);
    expect(krC.activeEpoch).toBe(4);
    expect(krC.highestSeenRosterVersion).toBe(4);
    expect(krC.hostPin).toBe(hostB.id);
    for (const [e, minted] of [[1, ep1], [2, ep2], [3, ep3], [4, ep4]] as const) {
      expect(constantTimeEqual(krC.getKey(e)!, minted.record.key)).toBe(true);
    }
  });

  test('former host cannot mint post-handoff epochs, equivocate pre-handoff headers, skip grant epochs, or sign outside its tenure', async () => {
    const hostA = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const hostB = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const memberC = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });
    const newcomer = await makePeer({ memberId: 'dddd4444-4444-4444-8444-444444444444' });

    const r1 = await buildSignedRoster({ version: 1, host: hostA, peers: [hostA, hostB, memberC] });
    const krA = makeKeyring(hostA);
    const krB = makeKeyring(hostB, hostA.id.slice(0, 32));
    const krC = makeKeyring(memberC, hostA.id.slice(0, 32));

    const ep1 = await krA.bootstrapEpoch1(r1);
    const ep2 = await krA.rotateEpoch(r1);
    await krB.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: r1 });
    await krB.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: r1 });
    // Member C holds Epoch 1, missed Epoch 2.
    await krC.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: r1 });

    // Host A hands off to Host B (r2 signed by A naming B; r3 signed by B admitting newcomer).
    const r2 = await buildSignedRoster({ version: 2, prev: r1, host: hostB, signer: hostA, peers: [hostA, hostB, memberC] });
    const r3 = await buildSignedRoster({ version: 3, prev: r2, host: hostB, peers: [hostA, hostB, memberC, newcomer] });
    const chain = verifiedPriorHosts({ roster: r3, history: [r1, r2] });

    // 1. Before Host B rotates or commits, former Host A mints a post-handoff Epoch 3 (backdated to r1!)
    //    and tries to deliver it via broadcast OR via a VfsKeyGrantPacket signed by Host A as human granter.
    const postHandoffForgedEp3 = await krA.rotateEpoch(r1);
    await expectVfsError(
      krC.acceptEpochBroadcast({
        header: postHandoffForgedEp3.header,
        wrapChunks: postHandoffForgedEp3.wrapChunks,
        roster: r3,
        ...chain,
      }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    const newcomerEntry = await toRosterEntry(newcomer);
    const cEntry = await toRosterEntry(memberC);
    // Host A signs a grant under r3 (where Host A is still a listed human member!) carrying forged Epoch 3.
    const krAForgingGranter = makeKeyring(hostA);
    await krAForgingGranter.hydrate([ep1.record, ep2.record, postHandoffForgedEp3.record]);
    const forgedGrantToC = await krAForgingGranter.createKeyGrant({ recipient: cEntry, roster: r3, epochs: [2, 3] });
    await expectVfsError(
      krC.acceptKeyGrant({ grant: forgedGrantToC, roster: r3, ...chain }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    const krNew = makeKeyring(newcomer, hostB.id.slice(0, 32));
    const forgedGrantToNew = await krAForgingGranter.createKeyGrant({ recipient: newcomerEntry, roster: r3 });
    await expectVfsError(
      krNew.acceptKeyGrant({ grant: forgedGrantToNew, roster: r3, ...chain }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    // Even real [1, 2] granted by former Host A WITHOUT Host B's commitment yet is refused on newcomer!
    const krARealOnly = makeKeyring(hostA);
    await krARealOnly.hydrate([ep1.record, ep2.record]);
    const unanchoredGrantFromA = await krARealOnly.createKeyGrant({ recipient: newcomerEntry, roster: r3 });
    await expectVfsError(
      krNew.acceptKeyGrant({ grant: unanchoredGrantFromA, roster: r3, ...chain }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    // Whereas when current Host B itself signs the grant committing to [1, 2] as the handoff tip, newcomer accepts!
    const committedGrantFromB = await krB.createKeyGrant({ recipient: newcomerEntry, roster: r3 });
    await krNew.acceptKeyGrant({ grant: committedGrantFromB, roster: r3, ...chain });
    expect(krNew.listEpochs()).toEqual([1, 2]);
    expect(krNew.hostPin).toBe(hostB.id);

    // 2. Host B now rotates to Epoch 3, which Member C accepts.
    const ep3ByB = await krB.rotateEpoch(r3);
    await krC.acceptEpochBroadcast({ header: ep3ByB.header, wrapChunks: ep3ByB.wrapChunks, roster: r3, ...chain });
    expect(krC.listEpochs()).toEqual([1, 3]);

    // Former Host A tries to equivocate/re-sign Epoch 2 with a forged cutoff for memberC/newcomer: rejected by prevEpochHash!
    const krAFork2 = makeKeyring(hostA);
    await krAFork2.hydrate([ep1.record]);
    const forgedEp2 = await krAFork2.rotateEpoch(r1, {
      revocationCutoffs: { [newcomer.id]: { seq: 0, lamport: 0, exactCids: [] } },
    });
    await expectVfsError(
      krC.acceptEpochBroadcast({ header: forgedEp2.header, wrapChunks: forgedEp2.wrapChunks, roster: r3, ...chain }),
      'VFS_EPOCH_ROLLBACK',
    );

    // 3. Gap-skipping grant attack: former Host A crafts [Epoch 1_forged (by A), Epoch 3 (by B)] omitting Epoch 2!
    const krAFork1 = makeKeyring(hostA);
    const forgedEp1 = await krAFork1.bootstrapEpoch1(r1);
    const krAGapGranter = makeKeyring(hostA);
    // Bypass hydrate chain check by granting only [1, 3] where 1 is forgedEp1 and 3 is ep3ByB:
    await krAGapGranter.hydrate([forgedEp1.record, ep3ByB.record]);
    const gapGrant = await krAGapGranter.createKeyGrant({ recipient: newcomerEntry, roster: r3, epochs: [1, 3] });
    const krNewGap = makeKeyring(newcomer, hostB.id.slice(0, 32));
    await expectVfsError(
      krNewGap.acceptKeyGrant({ grant: gapGrant, roster: r3, ...chain }),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // 4. Tenure bound enforcement across round-trip handoff (A: v1..v1 -> B: v2..v3 -> A: v4..v5):
    //    Host A cannot claim authority over rosterVersion 3 (which belonged to Host B!).
    const r4 = await buildSignedRoster({ version: 4, prev: r3, host: hostA, signer: hostB, peers: [hostA, hostB, memberC, newcomer] });
    const r5 = await buildSignedRoster({ version: 5, prev: r4, host: hostA, peers: [hostA, hostB, memberC, newcomer] });
    const roundTripChain = verifiedPriorHosts({ roster: r5, history: [r1, r2, r3, r4] });
    expect(roundTripChain.currentHostFromVersion).toBe(4);
    const bogusBody = { ...ep2.header.body, rosterVersion: 3 };
    const bogusSig = await hostA.sign(canonicalize({ d: 'vfs-key-epoch-v1', body: bogusBody }));
    await expectVfsError(
      verifyKeyEpochHeader(
        { body: bogusBody, signature: bogusSig },
        { roomId: ROOM_ID, roster: r5, allowPriorHost: true, ...roundTripChain },
      ),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // Finally, authentic Epoch 2 from Host A matches Epoch 3's prevEpochHash and heals Member C!
    await krC.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: r3, ...chain });
    expect(krC.listEpochs()).toEqual([1, 2, 3]);
    expect(krC.activeEpoch).toBe(3);
  });

  test('rejects current-host non-contiguous gap grants, cross-gap rosterVersion inversions, round-trip A -> B -> A unanchored backfills, and exposes lower-floor gaps on reverse multi-packet grants', async () => {
    const hostA = await makePeer({ memberId: 'aaaa1111-1111-4111-8111-111111111111' });
    const hostB = await makePeer({ memberId: 'bbbb2222-2222-4222-8222-222222222222' });
    const memberC = await makePeer({ memberId: 'cccc3333-3333-4333-8333-333333333333' });
    const newcomer = await makePeer({ memberId: 'dddd4444-4444-4444-8444-444444444444' });
    const removedDev = await makePeer({ memberId: 'eeee5555-5555-4555-8555-555555555555' });
    const newcomerEntry = await toRosterEntry(newcomer);

    // 1. Round-trip handoff chain: Host A (v1..v2, Ep 1..2) -> Host B (v3..v4, Ep 3) -> Host A (v5..v6, Ep 4).
    const r1 = await buildSignedRoster({ version: 1, host: hostA, peers: [hostA, hostB, memberC, newcomer, removedDev] });
    const r2 = await buildSignedRoster({
      version: 2,
      prev: r1,
      host: hostA,
      peers: [hostA, hostB, memberC, newcomer],
      removed: [{ id: removedDev.id, at: 1_750_000_002_000, revoked: true }],
    });
    const krA = makeKeyring(hostA);
    const krB = makeKeyring(hostB, hostA.id.slice(0, 32));
    const krC = makeKeyring(memberC, hostA.id.slice(0, 32));

    const ep1 = await krA.bootstrapEpoch1(r1);
    const ep2 = await krA.rotateEpoch(r2, {
      revocationCutoffs: { [removedDev.id]: { seq: 1, lamport: 1, exactCids: [] } },
    });
    for (const ep of [ep1, ep2]) {
      await krB.acceptEpochBroadcast({ header: ep.header, wrapChunks: ep.wrapChunks, roster: r2 });
    }
    await krC.acceptEpochBroadcast({ header: ep1.header, wrapChunks: ep1.wrapChunks, roster: r1 });

    // Transfer A -> B (r3 signed by A naming B; r4 signed by B); Host B mints Epoch 3.
    const r3 = await buildSignedRoster({
      version: 3,
      prev: r2,
      host: hostB,
      signer: hostA,
      peers: [hostA, hostB, memberC, newcomer],
      removed: r2.body.removed,
    });
    const r4 = await buildSignedRoster({
      version: 4,
      prev: r3,
      host: hostB,
      peers: [hostA, hostB, memberC, newcomer],
      removed: r2.body.removed,
    });
    const ep3ByB = await krB.rotateEpoch(r4);
    const chainAtB = verifiedPriorHosts({ roster: r4, history: [r1, r2, r3] });
    await krA.acceptEpochBroadcast({ header: ep3ByB.header, wrapChunks: ep3ByB.wrapChunks, roster: r4, ...chainAtB });

    // Current Host B tries to forge Epoch 1' stamped at r4 (>= currentHostFromVersion = 3, so !isPrior)
    // and grant non-contiguous [Epoch 1', Epoch 3] (omitting Epoch 2) to a newcomer: MUST fail!
    const krBForging1 = makeKeyring(hostB);
    const forgedEp1ByB = await krBForging1.bootstrapEpoch1(r4);
    const krBGapGranter = makeKeyring(hostB);
    await krBGapGranter.hydrate([forgedEp1ByB.record, ep3ByB.record]);
    const gapGrantFromB = await krBGapGranter.createKeyGrant({
      recipient: newcomerEntry,
      roster: r4,
      epochs: [1, 3],
    });
    const krNew1 = makeKeyring(newcomer, hostB.id.slice(0, 32));
    await expectVfsError(
      krNew1.acceptKeyGrant({ grant: gapGrantFromB, roster: r4, ...chainAtB }),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // Transfer back B -> A (r5 signed by B naming A; r6 signed by A); returned Host A mints Epoch 4.
    const r5 = await buildSignedRoster({
      version: 5,
      prev: r4,
      host: hostA,
      signer: hostB,
      peers: [hostA, hostB, memberC, newcomer],
      removed: r2.body.removed,
    });
    const r6 = await buildSignedRoster({
      version: 6,
      prev: r5,
      host: hostA,
      peers: [hostA, hostB, memberC, newcomer],
      removed: r2.body.removed,
    });
    const ep4ByA = await krA.rotateEpoch(r6);
    const roundTripChain = verifiedPriorHosts({ roster: r6, history: [r1, r2, r3, r4, r5] });
    expect(roundTripChain.currentHostFromVersion).toBe(5);

    // Member C receives Epoch 4 (now holds {Epoch 1 @ v1, Epoch 4 @ v6}, missing Epochs 2 and 3).
    await krC.acceptEpochBroadcast({ header: ep4ByA.header, wrapChunks: ep4ByA.wrapChunks, roster: r6, ...roundTripChain });
    expect(krC.listEpochs()).toEqual([1, 4]);

    // Returned Host A tries to broadcast a forged Epoch 2' stamped at rosterVersion 5 (>= currentHostFromVersion = 5,
    // so !priorHost) BEFORE Epoch 3 arrives: MUST be rejected because a prior-host tenure lies above Epoch 1's v1!
    const krAForging2 = makeKeyring(hostA);
    await krAForging2.hydrate([ep1.record]);
    const forgedEp2ActiveTenure = await krAForging2.rotateEpoch(r5);
    await expectVfsError(
      krC.acceptEpochBroadcast({
        header: forgedEp2ActiveTenure.header,
        wrapChunks: forgedEp2ActiveTenure.wrapChunks,
        roster: r6,
        ...roundTripChain,
      }),
      'VFS_EPOCH_UNAUTHORIZED',
    );
    // Returned Host A also tries to grant non-contiguous [Epoch 1, forged Epoch 2', Epoch 4] omitting Host B's Epoch 3: rejected!
    const krAGapGranter2 = makeKeyring(hostA);
    await krAGapGranter2.hydrate([ep1.record, forgedEp2ActiveTenure.record, ep4ByA.record]);
    const gapGrantRoundTrip = await krAGapGranter2.createKeyGrant({
      recipient: newcomerEntry,
      roster: r6,
      epochs: [1, 2, 4],
    });
    const krNew2 = makeKeyring(newcomer, hostA.id.slice(0, 32));
    await expectVfsError(
      krNew2.acceptKeyGrant({ grant: gapGrantRoundTrip, roster: r6, ...roundTripChain }),
      'VFS_EPOCH_UNAUTHORIZED',
    );

    // Cross-gap rosterVersion inversion check (single-tenure chain so `!spansPriorHostTenure`):
    // holding {Epoch 3 @ v1, Epoch 4 @ v2}, an Epoch 1' stamped at v2 (> v1) is rejected with VFS_EPOCH_ROLLBACK!
    const krSingleHost = makeKeyring(hostA);
    await krSingleHost.bootstrapEpoch1(r1);
    await krSingleHost.rotateEpoch(r1);
    const singleEp3AtV1 = await krSingleHost.rotateEpoch(r1);
    const singleEp4AtV2 = await krSingleHost.rotateEpoch(r2);
    const krCrossGap = makeKeyring(newcomer, hostA.id.slice(0, 32));
    await krCrossGap.hydrate([singleEp3AtV1.record, singleEp4AtV2.record]);
    const krAForging1 = makeKeyring(hostA);
    const forgedEp1AtV2 = await krAForging1.bootstrapEpoch1(r2);
    await expectVfsError(
      krCrossGap.acceptEpochBroadcast({
        header: forgedEp1AtV2.header,
        wrapChunks: forgedEp1AtV2.wrapChunks,
        roster: r2,
      }),
      'VFS_EPOCH_ROLLBACK',
    );

    // Authentic newest-first fill-in (Epoch 3 by Host B, then Epoch 2 by Host A) succeeds on Member C!
    await krC.acceptEpochBroadcast({ header: ep3ByB.header, wrapChunks: ep3ByB.wrapChunks, roster: r6, ...roundTripChain });
    await krC.acceptEpochBroadcast({ header: ep2.header, wrapChunks: ep2.wrapChunks, roster: r6, ...roundTripChain });
    expect(krC.listEpochs()).toEqual([1, 2, 3, 4]);

    // 2. Reverse multi-packet grant lower-floor check:
    // Mint up to 35 epochs on krA (with a second cutoff for removedDev at Epoch 30), split into bounded grant packets,
    // and install ONLY the upper packet [k..35] (simulating the lower packet [1..k-1] dropping in transit).
    for (let ep = 5; ep <= 35; ep++) {
      await krA.rotateEpoch(
        r6,
        ep === 30
          ? {
              revocationCutoffs: { [removedDev.id]: { seq: 5, lamport: 5, exactCids: [] } },
              canvasRevocationCutoffs: { [removedDev.id]: { seq: 5, lamport: 5, exactCids: [] } },
            }
          : undefined,
      );
    }
    const splitGrants = await krA.createKeyGrantPackets({ recipient: newcomerEntry, roster: r6 });
    expect(splitGrants.length).toBeGreaterThanOrEqual(2);
    const reversed = [...splitGrants].reverse();

    const krPartial = makeKeyring(newcomer, hostA.id.slice(0, 32));
    await krPartial.acceptKeyGrant({ grant: reversed[0]!, roster: r6, ...roundTripChain });
    const firstHeld = krPartial.listEpochs()[0]!;
    expect(firstHeld).toBeGreaterThan(1);
    expect(krPartial.activeEpoch).toBe(35);

    // `missingEpochs` MUST report the missing lower floor [1 .. firstHeld - 1], never `[]`!
    expect(krPartial.missingEpochs(35)).toEqual(Array.from({ length: firstHeld - 1 }, (_, i) => i + 1));

    // `revocationCutoffsOf` and `canvasRevocationCutoffsOf` MUST mark every unheld epoch 2 .. firstHeld - 1 as `unheld: true`
    // so Epoch 30's cutoff cannot prematurely judge records from Epochs 1 .. firstHeld - 1 before the lower packet arrives!
    const vfsCuts = krPartial.revocationCutoffsOf(removedDev.id);
    const cvCuts = krPartial.canvasRevocationCutoffsOf(removedDev.id);
    for (let ep = 2; ep < firstHeld; ep++) {
      expect(vfsCuts.some(c => c.epoch === ep && c.unheld === true)).toBe(true);
      expect(cvCuts.some(c => c.epoch === ep && c.unheld === true)).toBe(true);
    }

    // Installing the remaining lower packet(s) clears all `missingEpochs` and resolves Epoch 2's cutoff!
    for (const pkt of reversed.slice(1)) {
      await krPartial.acceptKeyGrant({ grant: pkt, roster: r6, ...roundTripChain });
    }
    expect(krPartial.missingEpochs(35)).toEqual([]);
    expect(krPartial.revocationCutoffsOf(removedDev.id).some(c => c.unheld)).toBe(false);
    expect(krPartial.revocationCutoffsOf(removedDev.id).map(c => c.epoch)).toEqual([2, 30]);
  });
});
