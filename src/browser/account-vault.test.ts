import { describe, expect, test } from 'bun:test';
import {
  VAULT_MIN_PBKDF2_ITERATIONS,
  VAULT_PBKDF2_ITERATIONS,
  VaultError,
  generateAccountDelegationKey,
  generatePrfSalt,
  generateVaultMasterKey,
  isValidVaultSlot,
  sealVault,
  unsealVault,
  unwrapVmkWithPassphrase,
  unwrapVmkWithPrf,
  withAdkSigner,
  wrapVmkWithPassphrase,
  wrapVmkWithPrf,
  zeroizeAdkPrivateJwk,
  zeroizeBytes,
  type VaultPayload,
} from './account-vault';
import { verify } from './protocol';

const FAST_ITERS = VAULT_MIN_PBKDF2_ITERATIONS;

describe('account-vault', () => {
  test('round-trips vault seal/unseal with both passphrase and Passkey PRF slots', async () => {
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    expect(adkPublicKey.length).toBe(88);

    const vmk = generateVaultMasterKey();
    const passSlot = await wrapVmkWithPassphrase(vmk, 'correct horse battery staple', { iterations: FAST_ITERS });
    const prfOutput = crypto.getRandomValues(new Uint8Array(32));
    const prfSlot = await wrapVmkWithPrf(vmk, prfOutput, {
      credentialId: 'cred-id-123',
      prfSalt: generatePrfSalt(),
      label: 'MacBook TouchID',
    });

    expect(isValidVaultSlot(passSlot)).toBe(true);
    expect(isValidVaultSlot(prfSlot)).toBe(true);

    const payload: VaultPayload = {
      v: 1,
      adkPublicKey,
      adkPrivateJwk,
      rooms: [
        { id: '11111111-1111-4111-8111-111111111111', title: 'Design', hostPin: 'abcdef0123456789' },
        { id: '22222222-2222-4222-8222-222222222222', title: 'Ops' },
      ],
    };

    const blob = await sealVault(payload, vmk, [prfSlot, passSlot], 1);
    expect(blob.version).toBe(1);
    expect(blob.adkPublicKey).toBe(adkPublicKey);
    expect(blob.slots.length).toBe(2);

    // Unlock via passphrase slot
    const vmkFromPass = await unwrapVmkWithPassphrase(passSlot, 'correct horse battery staple');
    const openedPass = await unsealVault(blob, vmkFromPass);
    expect(openedPass.adkPublicKey).toBe(adkPublicKey);
    expect(openedPass.adkPrivateJwk.d).toBe(adkPrivateJwk.d);
    expect(openedPass.rooms).toEqual(payload.rooms);

    // Unlock via Passkey PRF slot
    const vmkFromPrf = await unwrapVmkWithPrf(prfSlot, prfOutput);
    const openedPrf = await unsealVault(blob, vmkFromPrf);
    expect(openedPrf.adkPublicKey).toBe(adkPublicKey);
    expect(openedPrf.rooms).toEqual(payload.rooms);

    zeroizeBytes(vmk);
    zeroizeBytes(vmkFromPass);
    zeroizeBytes(vmkFromPrf);
    expect(vmk.every(b => b === 0)).toBe(true);
  });

  test('refuses wrong passphrase and wrong PRF output', async () => {
    const vmk = generateVaultMasterKey();
    const passSlot = await wrapVmkWithPassphrase(vmk, 'my-secret-passphrase', { iterations: FAST_ITERS });
    const prfOutput = crypto.getRandomValues(new Uint8Array(32));
    const wrongPrf = crypto.getRandomValues(new Uint8Array(32));
    const prfSlot = await wrapVmkWithPrf(vmk, prfOutput, { credentialId: 'c1', prfSalt: generatePrfSalt() });

    await expect(unwrapVmkWithPassphrase(passSlot, 'wrong-passphrase')).rejects.toMatchObject({
      name: 'VaultError',
      code: 'wrong-passphrase',
    });
    await expect(unwrapVmkWithPrf(prfSlot, wrongPrf)).rejects.toMatchObject({
      name: 'VaultError',
      code: 'prf-failed',
    });
  });

  test('rejects short passphrase and tampered metadata or ciphertext', async () => {
    const vmk = generateVaultMasterKey();
    await expect(wrapVmkWithPassphrase(vmk, 'short')).rejects.toMatchObject({
      code: 'invalid-passphrase',
    });

    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const otherKey = await generateAccountDelegationKey();
    const slot = await wrapVmkWithPassphrase(vmk, 'long-enough-passphrase', { iterations: FAST_ITERS });
    const blob = await sealVault({ v: 1, adkPublicKey, adkPrivateJwk, rooms: [] }, vmk, [slot], 1);

    // Tampering with adkPublicKey breaks AAD
    await expect(unsealVault({ ...blob, adkPublicKey: otherKey.adkPublicKey }, vmk)).rejects.toMatchObject({
      code: 'corrupt-vault',
    });

    // Tampering with ciphertext breaks GCM tag
    const flipped = blob.ciphertext.slice(0, -4) + (blob.ciphertext.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(unsealVault({ ...blob, ciphertext: flipped }, vmk)).rejects.toMatchObject({
      code: 'corrupt-vault',
    });
  });

  test('enforces 64 KB vault size limit', async () => {
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const vmk = generateVaultMasterKey();
    const slot = await wrapVmkWithPassphrase(vmk, 'valid-passphrase-123', { iterations: FAST_ITERS });
    // Create 256 rooms with max-length titles + ids + memberIds to exceed 64 KB
    const hugeRooms = Array.from({ length: 256 }, (_, i) => ({
      id: `room-${String(i).padStart(4, '0')}-${'x'.repeat(160)}`,
      title: 'T'.repeat(120),
      hostPin: 'a'.repeat(64),
      memberId: 'm'.repeat(128),
    }));

    let caught: unknown;
    try {
      await sealVault({ v: 1, adkPublicKey, adkPrivateJwk, rooms: hugeRooms }, vmk, [slot], 1);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VaultError);
    expect((caught as VaultError).code).toBe('vault-too-large');
  });

  test('withAdkSigner signs payloads verifiable by protocol.verify and zeroizeAdkPrivateJwk clears private key', async () => {
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const message = { kind: 'roster-cert', room: 'r1', test: 42 };
    const sig = await withAdkSigner(adkPrivateJwk, sign => sign(message));
    expect(sig.length).toBe(88);
    expect(await verify(adkPublicKey, message, sig)).toBe(true);
    expect(await verify(adkPublicKey, { ...message, test: 43 }, sig)).toBe(false);

    zeroizeAdkPrivateJwk(adkPrivateJwk);
    expect(adkPrivateJwk.d).toBeUndefined();
    expect(VAULT_PBKDF2_ITERATIONS).toBe(600_000);
  });
});
