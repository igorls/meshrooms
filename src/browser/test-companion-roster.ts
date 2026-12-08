import { exportRawPublicKey, generateEncKeyPair, signEncBinding, signRoster, type SignFn } from './relay-crypto';
import { signDeviceCapability } from './roster-crypto';
import { TrustedDevices } from './roster-trust';

/** A signed roster for companion pairing tests, including the listed device's own capability and key binding. */
export async function companionRoster(room: string, memberId: string, device: { id: string; publicKey: string }, sign: SignFn, removed: string[] = []) {
  const at = Date.now();
  const enc = await exportRawPublicKey((await generateEncKeyPair()).publicKey);
  const binding = { room, deviceId: device.id, enc, encVersion: 1 };
  const entry = { id: device.id, sign: device.publicKey, enc, encVersion: 1, encSig: await signEncBinding(sign, binding),
    memberId, role: 'human' as const, cap: await signDeviceCapability(sign, { ...binding, at }) };
  return new TrustedDevices(await signRoster({ v: 1, room, version: 1, prev: '', at, host: device.id, devices: [entry],
    removed: removed.map(id => ({ id, at, revoked: true })) }, sign));
}
