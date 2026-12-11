import { describe, expect, test } from 'bun:test';
import { generateAccountDelegationKey, withAdkSigner } from './account-vault';
import { base64, deviceId, encode } from './protocol';
import {
  DEVICE_CAPABILITY_LEVEL,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignFn,
} from './relay-crypto';
import { acceptDelegations } from './roster-check';
import {
  signAdkDelegatedEntry,
  signDeviceCapability,
  signMemberAdk,
  verifyDelegatedRosterEntry,
  verifyRoster,
} from './roster-crypto';
import { nextHostRoster } from './roster-publish';
import { TrustedDevices } from './roster-trust';

async function makeDevice(room: string, memberId: string, role: 'human' | 'agent' = 'human', operatorId?: string) {
  const signPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const encPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signPub = base64(await crypto.subtle.exportKey('raw', signPair.publicKey));
  const encPub = base64(await crypto.subtle.exportKey('raw', encPair.publicKey));
  const id = await deviceId(signPub);
  const signFn: SignFn = async value =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signPair.privateKey, encode(value)));
  const encSig = await signEncBinding(signFn, { room, deviceId: id, enc: encPub, encVersion: 1 });
  const cap = await signDeviceCapability(signFn, {
    room,
    deviceId: id,
    enc: encPub,
    encVersion: 1,
    level: DEVICE_CAPABILITY_LEVEL,
    at: Date.now(),
  });
  const entry: RosterEntry = {
    id,
    sign: signPub,
    enc: encPub,
    encVersion: 1,
    encSig,
    memberId,
    role,
    ...(operatorId ? { operatorId } : {}),
    cap,
  };
  return { id, signPub, encPub, encSig, cap, signFn, entry };
}

describe('roster ADK trust & self-certification', () => {
  const roomId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  test('accepts ADK self-certification for a new device of a member with registered ADK', async () => {
    const host = await makeDevice(roomId, 'm-host');
    const aliceLaptop = await makeDevice(roomId, 'm-alice');
    const alicePhone = await makeDevice(roomId, 'm-alice');
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();

    const aliceAdk = await signMemberAdk(aliceLaptop.signFn, roomId, 'm-alice', adkPublicKey, aliceLaptop.id);
    const body: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: host.id,
      devices: [host.entry, aliceLaptop.entry],
      removed: [],
      memberAdks: [aliceAdk],
    };
    const roster = await signRoster(body, host.signFn);
    expect(await verifyRoster(roster, { roomId })).toMatchObject({ ok: true });

    const rosterHash = await hashRosterBody(roster.body);
    const { cap: _cap, ...phoneWithoutCap } = alicePhone.entry;
    const cert = await withAdkSigner(adkPrivateJwk, adkSign =>
      signAdkDelegatedEntry(adkSign, roomId, phoneWithoutCap, adkPublicKey, { version: 1, hash: rosterHash }),
    );
    const delegatedEntry: RosterEntry = { ...phoneWithoutCap, cert };

    const direct = await verifyDelegatedRosterEntry(delegatedEntry, roster, roomId, { requireBase: true });
    expect(direct).toEqual({ ok: true });

    const accepted = await acceptDelegations({
      roomId,
      roster,
      candidates: [delegatedEntry],
      devices: [
        { id: host.id, publicKey: host.signPub, memberId: 'm-host', cap: host.cap },
        { id: aliceLaptop.id, publicKey: aliceLaptop.signPub, memberId: 'm-alice', cap: aliceLaptop.cap },
        { id: alicePhone.id, publicKey: alicePhone.signPub, memberId: 'm-alice', cap: alicePhone.cap },
      ],
      members: [
        { id: 'm-host', role: 'human' },
        { id: 'm-alice', role: 'human' },
      ],
    });
    expect(accepted.rejected).toEqual([]);
    expect(accepted.entries.map(e => e.id)).toEqual([alicePhone.id]);
    const trust = new TrustedDevices(roster, accepted.entries);
    expect(trust.has(alicePhone.id)).toBe(true);
    expect(trust.isDelegated(alicePhone.id)).toBe(true);
  });

  test('rejects revoked device even with a valid ADK signature', async () => {
    const host = await makeDevice(roomId, 'm-host');
    const aliceLaptop = await makeDevice(roomId, 'm-alice');
    const revokedPhone = await makeDevice(roomId, 'm-alice');
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();

    const aliceAdk = await signMemberAdk(aliceLaptop.signFn, roomId, 'm-alice', adkPublicKey, aliceLaptop.id);
    const body: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: host.id,
      devices: [host.entry, aliceLaptop.entry],
      removed: [{ id: revokedPhone.id, at: Date.now() - 1000, revoked: true, memberId: 'm-alice', person: true }],
      memberAdks: [aliceAdk],
    };
    const roster = await signRoster(body, host.signFn);
    const rosterHash = await hashRosterBody(roster.body);
    const cert = await withAdkSigner(adkPrivateJwk, adkSign =>
      signAdkDelegatedEntry(adkSign, roomId, revokedPhone.entry, adkPublicKey, { version: 1, hash: rosterHash }),
    );
    const res = await verifyDelegatedRosterEntry({ ...revokedPhone.entry, cert }, roster, roomId, { requireBase: true });
    expect(res).toEqual({ ok: false, reason: 'Delegated device is removed' });
  });

  test('rejects cross-member spoofing and agent certification via ADK', async () => {
    const host = await makeDevice(roomId, 'm-host');
    const alice = await makeDevice(roomId, 'm-alice');
    const bob = await makeDevice(roomId, 'm-bob');
    const spoofBob = await makeDevice(roomId, 'm-bob');
    const fakeAgent = await makeDevice(roomId, 'm-agent', 'agent', 'm-alice');
    const { adkPublicKey: aliceAdkPub, adkPrivateJwk: aliceAdkPriv } = await generateAccountDelegationKey();
    const { adkPublicKey: bobAdkPub } = await generateAccountDelegationKey();

    const aliceAdk = await signMemberAdk(alice.signFn, roomId, 'm-alice', aliceAdkPub, alice.id);
    const bobAdk = await signMemberAdk(bob.signFn, roomId, 'm-bob', bobAdkPub, bob.id);
    const body: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: host.id,
      devices: [host.entry, alice.entry, bob.entry],
      removed: [],
      memberAdks: [aliceAdk, bobAdk],
    };
    const roster = await signRoster(body, host.signFn);
    const rosterHash = await hashRosterBody(roster.body);

    // Alice tries to use her ADK to certify a device claiming memberId = 'm-bob'
    const spoofCert = await withAdkSigner(aliceAdkPriv, adkSign =>
      signAdkDelegatedEntry(adkSign, roomId, spoofBob.entry, aliceAdkPub, { version: 1, hash: rosterHash }),
    );
    const spoofRes = await verifyDelegatedRosterEntry({ ...spoofBob.entry, cert: spoofCert }, roster, roomId, { requireBase: true });
    expect(spoofRes.ok).toBe(false);

    // Even if Alice sets cert.by = deviceId(bobAdkPub), signature fails against bobAdkPub
    const forgedBy = await deviceId(bobAdkPub);
    const forgedRes = await verifyDelegatedRosterEntry(
      { ...spoofBob.entry, cert: { ...spoofCert, by: forgedBy } },
      roster,
      roomId,
      { requireBase: true },
    );
    expect(forgedRes).toEqual({ ok: false, reason: 'Invalid ADK delegation signature' });

    // Agent role with cert.adk = true is rejected
    const agentRes = await verifyDelegatedRosterEntry(
      { ...fakeAgent.entry, cert: { by: await deviceId(aliceAdkPub), sig: spoofCert.sig, adk: true, base: { version: 1, hash: rosterHash } } },
      roster,
      roomId,
      { requireBase: true },
    );
    expect(agentRes).toEqual({ ok: false, reason: 'ADK delegation may only certify a human device' });
  });

  test('verifyRoster rejects forged memberAdk signed by another member', async () => {
    const host = await makeDevice(roomId, 'm-host');
    const alice = await makeDevice(roomId, 'm-alice');
    const { adkPublicKey } = await generateAccountDelegationKey();

    // Host signs a MemberAdk claiming memberId = 'm-alice' with host's own device id
    const forgedAdk = await signMemberAdk(host.signFn, roomId, 'm-alice', adkPublicKey, host.id);
    const body: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      at: Date.now(),
      host: host.id,
      devices: [host.entry, alice.entry],
      removed: [],
      memberAdks: [forgedAdk],
    };
    const roster = await signRoster(body, host.signFn);
    const verdict = await verifyRoster(roster, { roomId });
    expect(verdict.ok).toBe(false);
  });

  test('nextHostRoster folds verified status.memberAdks and ignores forged ones', async () => {
    const host = await makeDevice(roomId, 'm-host');
    const alice = await makeDevice(roomId, 'm-alice');
    const { adkPublicKey: aliceAdkPub } = await generateAccountDelegationKey();
    const { adkPublicKey: forgedAdkPub } = await generateAccountDelegationKey();

    const validAdk = await signMemberAdk(alice.signFn, roomId, 'm-alice', aliceAdkPub, alice.id);
    const forgedAdk = await signMemberAdk(host.signFn, roomId, 'm-alice', forgedAdkPub, host.id);

    const now = Date.now();
    const res = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now,
      status: {
        roomId,
        title: 'Test',
        epoch: 'e1',
        hostOnline: true,
        deviceId: host.id,
        memberId: 'm-host',
        ownerId: 'm-host',
        members: [
          { id: 'm-host', name: 'Host', role: 'human' },
          { id: 'm-alice', name: 'Alice', role: 'human' },
        ],
        devices: [
          { id: host.id, publicKey: host.signPub, label: 'Host', memberId: 'm-host', admittedAt: now - 2000, enc: host.encPub, encVersion: 1, encSig: host.encSig, cap: host.cap },
          { id: alice.id, publicKey: alice.signPub, label: 'Alice', memberId: 'm-alice', admittedAt: now - 1000, enc: alice.encPub, encVersion: 1, encSig: alice.encSig, cap: alice.cap },
        ],
        memberAdks: [forgedAdk, validAdk],
      },
      current: undefined,
      refreshMs: 60_000,
      lastCheck: undefined,
      trust: () => new TrustedDevices(undefined),
      vouches: () => [{ at: now - 1000, device: { id: alice.id, publicKey: alice.signPub }, member: { memberId: 'm-alice', role: 'human' }, decided: true }],
      vouchHolds: () => true,
      savePinnedVouches: async () => {},
      encBindingCache: new Map(),
      stats: { encVerify: 0, canonicalCompare: 0 },
      ownCapability: async () => host.cap,
      signFn: host.signFn,
    });

    expect(res.roster).toBeDefined();
    expect(res.roster!.body.memberAdks).toEqual([validAdk]);
    expect(await verifyRoster(res.roster!, { roomId })).toMatchObject({ ok: true });
  });

  test('nextHostRoster drops memberAdk when its signing device is retired so newcomers can still verifyRoster', async () => {
    const host = await makeDevice(roomId, 'm-host');
    const alice1 = await makeDevice(roomId, 'm-alice');
    const alice2 = await makeDevice(roomId, 'm-alice');
    const { adkPublicKey: aliceAdkPub } = await generateAccountDelegationKey();
    const adkByAlice1 = await signMemberAdk(alice1.signFn, roomId, 'm-alice', aliceAdkPub, alice1.id);
    const adkByAlice2 = await signMemberAdk(alice2.signFn, roomId, 'm-alice', aliceAdkPub, alice2.id);

    const now = Date.now();
    // Roster v1 includes host, alice1, alice2, and Alice's ADK signed by alice1.
    const r1 = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now,
      status: {
        roomId,
        title: 'Test',
        epoch: 'e1',
        hostOnline: true,
        deviceId: host.id,
        memberId: 'm-host',
        ownerId: 'm-host',
        members: [
          { id: 'm-host', name: 'Host', role: 'human' },
          { id: 'm-alice', name: 'Alice', role: 'human' },
        ],
        devices: [
          { id: host.id, publicKey: host.signPub, label: 'Host', memberId: 'm-host', admittedAt: now - 3000, enc: host.encPub, encVersion: 1, encSig: host.encSig, cap: host.cap },
          { id: alice1.id, publicKey: alice1.signPub, label: 'Alice Laptop', memberId: 'm-alice', admittedAt: now - 2000, enc: alice1.encPub, encVersion: 1, encSig: alice1.encSig, cap: alice1.cap },
          { id: alice2.id, publicKey: alice2.signPub, label: 'Alice Phone', memberId: 'm-alice', admittedAt: now - 1000, enc: alice2.encPub, encVersion: 1, encSig: alice2.encSig, cap: alice2.cap },
        ],
        memberAdks: [adkByAlice1],
      },
      current: undefined,
      refreshMs: 60_000,
      lastCheck: undefined,
      trust: () => new TrustedDevices(undefined),
      vouches: () => [
        { at: now - 2000, device: { id: alice1.id, publicKey: alice1.signPub }, member: { memberId: 'm-alice', role: 'human' }, decided: true },
        { at: now - 1000, device: { id: alice2.id, publicKey: alice2.signPub }, member: { memberId: 'm-alice', role: 'human' }, decided: true },
      ],
      vouchHolds: () => true,
      savePinnedVouches: async () => {},
      encBindingCache: new Map(),
      stats: { encVerify: 0, canonicalCompare: 0 },
      ownCapability: async () => host.cap,
      signFn: host.signFn,
    });
    expect(r1.roster?.body.memberAdks).toEqual([adkByAlice1]);

    // Roster v2 retires alice1 while alice2 remains active; alice1's ADK must be dropped so newcomers
    // verifying v2 from scratch (`previous: undefined`) do not fail on unknown `by: alice1.id`.
    const r2 = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now: now + 1000,
      status: {
        roomId,
        title: 'Test',
        epoch: 'e1',
        hostOnline: true,
        deviceId: host.id,
        memberId: 'm-host',
        ownerId: 'm-host',
        members: [
          { id: 'm-host', name: 'Host', role: 'human' },
          { id: 'm-alice', name: 'Alice', role: 'human' },
        ],
        devices: [
          { id: host.id, publicKey: host.signPub, label: 'Host', memberId: 'm-host', admittedAt: now - 3000, enc: host.encPub, encVersion: 1, encSig: host.encSig, cap: host.cap },
          { id: alice2.id, publicKey: alice2.signPub, label: 'Alice Phone', memberId: 'm-alice', admittedAt: now - 1000, enc: alice2.encPub, encVersion: 1, encSig: alice2.encSig, cap: alice2.cap },
        ],
        formerDevices: [{ id: alice1.id, publicKey: alice1.signPub, memberId: 'm-alice', retiredAt: now + 500, revoked: true }],
        memberAdks: [adkByAlice1],
      },
      current: r1.roster,
      refreshMs: 60_000,
      lastCheck: undefined,
      trust: () => new TrustedDevices(r1.roster),
      vouches: () => [],
      vouchHolds: () => true,
      savePinnedVouches: async () => {},
      encBindingCache: new Map(),
      stats: { encVerify: 0, canonicalCompare: 0 },
      ownCapability: async () => host.cap,
      signFn: host.signFn,
    });
    expect(r2.roster?.body.memberAdks).toBeUndefined();
    expect(await verifyRoster(r2.roster!, { roomId })).toMatchObject({ ok: true });
    expect(await verifyRoster(r2.roster!, { roomId, previous: r1.roster })).toMatchObject({ ok: true });

    // Once alice2 re-registers the ADK, Roster v3 includes adkByAlice2 and verifies cleanly for newcomers.
    const r3 = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now: now + 2000,
      status: {
        roomId,
        title: 'Test',
        epoch: 'e1',
        hostOnline: true,
        deviceId: host.id,
        memberId: 'm-host',
        ownerId: 'm-host',
        members: [
          { id: 'm-host', name: 'Host', role: 'human' },
          { id: 'm-alice', name: 'Alice', role: 'human' },
        ],
        devices: [
          { id: host.id, publicKey: host.signPub, label: 'Host', memberId: 'm-host', admittedAt: now - 3000, enc: host.encPub, encVersion: 1, encSig: host.encSig, cap: host.cap },
          { id: alice2.id, publicKey: alice2.signPub, label: 'Alice Phone', memberId: 'm-alice', admittedAt: now - 1000, enc: alice2.encPub, encVersion: 1, encSig: alice2.encSig, cap: alice2.cap },
        ],
        formerDevices: [{ id: alice1.id, publicKey: alice1.signPub, memberId: 'm-alice', retiredAt: now + 500, revoked: true }],
        memberAdks: [adkByAlice2],
      },
      current: r2.roster,
      refreshMs: 60_000,
      lastCheck: undefined,
      trust: () => new TrustedDevices(r2.roster),
      vouches: () => [],
      vouchHolds: () => true,
      savePinnedVouches: async () => {},
      encBindingCache: new Map(),
      stats: { encVerify: 0, canonicalCompare: 0 },
      ownCapability: async () => host.cap,
      signFn: host.signFn,
    });
    expect(r3.roster?.body.memberAdks).toEqual([adkByAlice2]);
    expect(await verifyRoster(r3.roster!, { roomId })).toMatchObject({ ok: true });
  });
});
