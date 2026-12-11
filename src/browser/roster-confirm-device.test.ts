import { describe, expect, test } from 'bun:test';
import { nextHostRoster } from './roster-publish';
import { canonicalJson, signEncBinding, signRoster, type SignedRoster } from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';
import { TrustedDevices } from './roster-trust';
import { deviceId, type RoomStatus } from './protocol';
import type { Vouch } from './peers';

const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');

async function makeDevice() {
  const signPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const encPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicKey = b64(await crypto.subtle.exportKey('raw', signPair.publicKey));
  const enc = b64(await crypto.subtle.exportKey('raw', encPair.publicKey));
  const id = await deviceId(publicKey);
  const signFn = async (value: unknown) => {
    const data = new TextEncoder().encode(canonicalJson(value));
    return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signPair.privateKey, data));
  };
  return { id, publicKey, enc, signFn };
}

describe('nextHostRoster cache invalidation on confirmDevices vouch', () => {
  test('publishes a new roster when a vouch is added for an already-listed unconfirmed device', async () => {
    const roomId = '11111111-1111-4111-8111-111111111111';
    const host = await makeDevice();
    const phone = await makeDevice();
    const now = 1_700_000_000_000;

    const hostEncSig = await signEncBinding(host.signFn, { room: roomId, deviceId: host.id, enc: host.enc, encVersion: 1 });
    const hostCap = await signDeviceCapability(host.signFn, { room: roomId, deviceId: host.id, enc: host.enc, encVersion: 1, at: now });
    const phoneEncSig = await signEncBinding(phone.signFn, { room: roomId, deviceId: phone.id, enc: phone.enc, encVersion: 1 });
    const phoneCap = await signDeviceCapability(phone.signFn, { room: roomId, deviceId: phone.id, enc: phone.enc, encVersion: 1, at: now });

    const current: SignedRoster = await signRoster({
      v: 1,
      room: roomId,
      version: 1,
      prev: '',
      host: host.id,
      at: now,
      devices: [
        { id: host.id, sign: host.publicKey, enc: host.enc, encVersion: 1, encSig: hostEncSig, memberId: 'm-host', role: 'human', cap: hostCap },
      ],
      removed: [],
    }, host.signFn);

    const status: RoomStatus = {
      roomId,
      title: 'Antelope Rust',
      epoch: 'e1',
      hostOnline: true,
      memberId: 'm-host',
      ownerId: 'm-host',
      deviceId: host.id,
      members: [
        { id: 'm-host', name: 'Igor', role: 'human' },
        { id: 'm-eosusa', name: 'EOSUSA', role: 'human' },
      ],
      devices: [
        { id: host.id, publicKey: host.publicKey, label: 'Desktop', memberId: 'm-host', admittedAt: now - 1000, enc: host.enc, encVersion: 1, encSig: hostEncSig, cap: hostCap },
        { id: phone.id, publicKey: phone.publicKey, label: 'iPhone', memberId: 'm-eosusa', admittedAt: now, enc: phone.enc, encVersion: 1, encSig: phoneEncSig, cap: phoneCap },
      ],
    };

    const trust = new TrustedDevices(current, []);
    const encBindingCache = new Map<string, boolean>();
    const stats = { encVerify: 0, canonicalCompare: 0 };
    let vouches: Vouch[] = [];

    // First pass upgrades current to include admission times / memberJoins (v2), still without the unconfirmed phone.
    const upgraded = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now: now + 500,
      status,
      current,
      refreshMs: 60 * 60_000,
      lastCheck: undefined,
      trust: () => trust,
      vouches: () => vouches,
      vouchHolds: (v, dev) => v.device?.id === dev.id && v.device.publicKey === dev.publicKey,
      savePinnedVouches: async () => {},
      encBindingCache,
      stats,
      ownCapability: async () => hostCap,
      signFn: host.signFn,
    });
    expect(upgraded.roster).toBeDefined();
    const v2 = upgraded.roster!;
    const trustV2 = new TrustedDevices(v2, []);

    // Second pass with no new vouches caches sameDevices=true in lastCheck.
    const cached = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now: now + 1000,
      status,
      current: v2,
      refreshMs: 60 * 60_000,
      lastCheck: undefined,
      trust: () => trustV2,
      vouches: () => vouches,
      vouchHolds: (v, dev) => v.device?.id === dev.id && v.device.publicKey === dev.publicKey,
      savePinnedVouches: async () => {},
      encBindingCache,
      stats,
      ownCapability: async () => hostCap,
      signFn: host.signFn,
    });
    expect(cached.roster).toBeUndefined();
    expect(cached.check?.sameDevices).toBe(true);

    // Host clicks "Confirm their device" -> adds a vouch without status.devices changing!
    vouches = [{ at: now + 2000, device: { id: phone.id, publicKey: phone.publicKey }, member: { memberId: 'm-eosusa', role: 'human' }, asHost: true }];

    const confirmed = await nextHostRoster({
      roomId,
      deviceId: host.id,
      now: now + 2000,
      status,
      current: v2,
      refreshMs: 60 * 60_000,
      lastCheck: cached.check,
      trust: () => trustV2,
      vouches: () => vouches,
      vouchHolds: (v, dev) => v.device?.id === dev.id && v.device.publicKey === dev.publicKey,
      savePinnedVouches: async () => {},
      encBindingCache,
      stats,
      ownCapability: async () => hostCap,
      signFn: host.signFn,
    });

    expect(confirmed.roster).toBeDefined();
    expect(confirmed.roster!.body.version).toBe(3);
    expect(confirmed.roster!.body.devices.some(d => d.id === phone.id && d.memberId === 'm-eosusa')).toBe(true);
  });
});
