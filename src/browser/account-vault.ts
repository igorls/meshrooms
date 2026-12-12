import { base64, encode, unbase64 } from './protocol';
import type { SignFn } from './relay-crypto';
import { sanitizeRoomOrder, type RoomOrderPrefs } from './room-order';

/**
 * Client-side zero-trust encrypted identity vault for BentoKit Account sync.
 *
 * The coordinator stores only opaque ciphertext, slot metadata, and the public
 * Account Delegation Key (ADK). Passphrases, WebAuthn PRF outputs, the Vault
 * Master Key (VMK), and `adkPrivateJwk` never leave the browser.
 */

/** Maximum serialized size of `ciphertext` + `slots` stored by the server (64 KB). */
export const VAULT_MAX_BYTES = 65_536;
/** PBKDF2-SHA256 iterations for recovery passphrase key wrapping (OWASP recommendation, matching device-code.ts). */
export const VAULT_PBKDF2_ITERATIONS = 600_000;
/** Minimum allowed PBKDF2 iterations when unwrapping a passphrase slot. */
export const VAULT_MIN_PBKDF2_ITERATIONS = 100_000;
/** Maximum unlock slots stored on a single vault. */
export const VAULT_MAX_SLOTS = 8;
/** Minimum character length for a recovery passphrase. */
export const VAULT_MIN_PASSPHRASE_LENGTH = 8;
/** Maximum rooms stored inside a single vault payload. */
export const VAULT_MAX_ROOMS = 256;

const VAULT_AAD_PREFIX = 'meshrooms-account-vault-v1:';
const SLOT_AAD_PREFIX = 'meshrooms-account-vault-slot-v1:';
const PRF_HKDF_INFO = 'meshrooms-account-vault-prf-v1';

export type VaultErrorCode =
  | 'wrong-passphrase'
  | 'prf-failed'
  | 'corrupt-vault'
  | 'vault-too-large'
  | 'invalid-passphrase'
  | 'prf-unsupported';

export class VaultError extends Error {
  constructor(public readonly code: VaultErrorCode, message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

export type VaultRoomEntry = {
  id: string;
  title?: string;
  hostPin?: string;
  memberId?: string;
};

export type VaultPayload = {
  v: 1;
  adkPublicKey: string;
  adkPrivateJwk: JsonWebKey;
  rooms: VaultRoomEntry[];
  roomOrder?: RoomOrderPrefs;
};

export type PassphraseVaultSlot = {
  kind: 'passphrase';
  id: string;
  salt: string;
  iterations: number;
  iv: string;
  wrappedKey: string;
};

export type PasskeyPrfVaultSlot = {
  kind: 'passkey-prf';
  id: string;
  credentialId: string;
  prfSalt: string;
  hkdfSalt: string;
  iv: string;
  wrappedKey: string;
  label?: string;
};

export type VaultSlot = PassphraseVaultSlot | PasskeyPrfVaultSlot;

export type EncryptedVaultBlob = {
  version: number;
  ciphertext: string;
  iv: string;
  slots: VaultSlot[];
  adkPublicKey: string;
  updatedAt?: number;
};

const utf8 = (text: string) => new TextEncoder().encode(text);
const fromUtf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Overwrites a byte buffer with zeros. */
export function zeroizeBytes(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  bytes.fill(0);
}

/** Clears private key fields from an in-memory JWK object as best JS allows. */
export function zeroizeAdkPrivateJwk(jwk: JsonWebKey | undefined): void {
  if (!jwk || typeof jwk !== 'object') return;
  jwk.d = '';
  delete jwk.d;
  delete jwk.x;
  delete jwk.y;
}

/** Generates a random 256-bit Vault Master Key (VMK). */
export function generateVaultMasterKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
}

/**
 * Generates an ECDSA P-256 Account Delegation Key (ADK).
 * `adkPublicKey` is the 88-char standard base64 uncompressed raw P-256 public key
 * matching `BrowserDevice.publicKey` and `RosterEntry.sign`.
 */
export async function generateAccountDelegationKey(): Promise<{ adkPublicKey: string; adkPrivateJwk: JsonWebKey }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const rawPub = await crypto.subtle.exportKey('raw', pair.publicKey);
  const adkPrivateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { adkPublicKey: base64(rawPub), adkPrivateJwk };
}

/**
 * Imports `adkPrivateJwk` temporarily to run `fn` with a `SignFn` compatible with
 * `src/browser/protocol.ts` `verify()`, then discards the key reference.
 */
export async function withAdkSigner<T>(adkPrivateJwk: JsonWebKey, fn: (signFn: SignFn) => Promise<T>): Promise<T> {
  const key = await crypto.subtle.importKey(
    'jwk',
    adkPrivateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const signFn: SignFn = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encode(value)));
  return await fn(signFn);
}

async function derivePassphraseKek(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number, usages: KeyUsage[]): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', utf8(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

async function derivePrfKek(prfOutput: Uint8Array, hkdfSalt: Uint8Array<ArrayBuffer>, usages: KeyUsage[]): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', toArrayBuffer(prfOutput), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: utf8(PRF_HKDF_INFO) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

/** Wraps a 32-byte VMK using a recovery passphrase (PBKDF2-SHA256 + AES-256-GCM). */
export async function wrapVmkWithPassphrase(
  vmk: Uint8Array,
  passphrase: string,
  options: { iterations?: number; id?: string } = {},
): Promise<PassphraseVaultSlot> {
  if (typeof passphrase !== 'string' || passphrase.length < VAULT_MIN_PASSPHRASE_LENGTH) {
    throw new VaultError('invalid-passphrase', `Passphrase must be at least ${VAULT_MIN_PASSPHRASE_LENGTH} characters.`);
  }
  if (vmk.byteLength !== 32) {
    throw new VaultError('corrupt-vault', 'Vault master key must be 32 bytes.');
  }
  const iterations = options.iterations ?? VAULT_PBKDF2_ITERATIONS;
  if (!Number.isSafeInteger(iterations) || iterations < VAULT_MIN_PBKDF2_ITERATIONS) {
    throw new VaultError('corrupt-vault', 'Invalid PBKDF2 iteration count.');
  }
  const id = options.id ?? crypto.randomUUID();
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const kek = await derivePassphraseKek(passphrase, salt, iterations, ['encrypt']);
  const wrapped = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(`${SLOT_AAD_PREFIX}passphrase:${id}`) },
    kek,
    toArrayBuffer(vmk),
  );
  return {
    kind: 'passphrase',
    id,
    salt: b64url(salt),
    iterations,
    iv: b64url(iv),
    wrappedKey: b64url(new Uint8Array(wrapped)),
  };
}

/** Unwraps a 32-byte VMK from a passphrase slot. Throws `VaultError('wrong-passphrase')` on mismatch. */
export async function unwrapVmkWithPassphrase(slot: PassphraseVaultSlot, passphrase: string): Promise<Uint8Array<ArrayBuffer>> {
  if (!slot || slot.kind !== 'passphrase' || !Number.isSafeInteger(slot.iterations) || slot.iterations < VAULT_MIN_PBKDF2_ITERATIONS) {
    throw new VaultError('corrupt-vault', 'Invalid passphrase slot.');
  }
  try {
    const salt = unb64url(slot.salt);
    const iv = unb64url(slot.iv);
    const wrapped = unb64url(slot.wrappedKey);
    const kek = await derivePassphraseKek(passphrase, salt, slot.iterations, ['decrypt']);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(`${SLOT_AAD_PREFIX}passphrase:${slot.id}`) },
      kek,
      wrapped,
    );
    if (raw.byteLength !== 32) throw new VaultError('corrupt-vault', 'Unwrapped key has invalid length.');
    return new Uint8Array(raw);
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError('wrong-passphrase', 'Incorrect recovery passphrase.');
  }
}

/** Wraps a 32-byte VMK using WebAuthn PRF output (HKDF-SHA256 + AES-256-GCM). */
export async function wrapVmkWithPrf(
  vmk: Uint8Array,
  prfOutput: Uint8Array,
  meta: { credentialId: string; prfSalt: string; id?: string; label?: string },
): Promise<PasskeyPrfVaultSlot> {
  if (vmk.byteLength !== 32) {
    throw new VaultError('corrupt-vault', 'Vault master key must be 32 bytes.');
  }
  if (prfOutput.byteLength < 16) {
    throw new VaultError('prf-failed', 'Passkey PRF output is too short.');
  }
  const id = meta.id ?? crypto.randomUUID();
  const hkdfSalt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const kek = await derivePrfKek(prfOutput, hkdfSalt, ['encrypt']);
  const wrapped = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(`${SLOT_AAD_PREFIX}passkey-prf:${id}`) },
    kek,
    toArrayBuffer(vmk),
  );
  return {
    kind: 'passkey-prf',
    id,
    credentialId: meta.credentialId,
    prfSalt: meta.prfSalt,
    hkdfSalt: b64url(hkdfSalt),
    iv: b64url(iv),
    wrappedKey: b64url(new Uint8Array(wrapped)),
    ...(meta.label ? { label: meta.label.slice(0, 64) } : {}),
  };
}

/** Unwraps a 32-byte VMK from a Passkey PRF slot. */
export async function unwrapVmkWithPrf(slot: PasskeyPrfVaultSlot, prfOutput: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (!slot || slot.kind !== 'passkey-prf') {
    throw new VaultError('corrupt-vault', 'Invalid passkey slot.');
  }
  try {
    const hkdfSalt = unb64url(slot.hkdfSalt);
    const iv = unb64url(slot.iv);
    const wrapped = unb64url(slot.wrappedKey);
    const kek = await derivePrfKek(prfOutput, hkdfSalt, ['decrypt']);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(`${SLOT_AAD_PREFIX}passkey-prf:${slot.id}`) },
      kek,
      wrapped,
    );
    if (raw.byteLength !== 32) throw new VaultError('corrupt-vault', 'Unwrapped key has invalid length.');
    return new Uint8Array(raw);
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError('prf-failed', 'Passkey could not unlock this vault.');
  }
}

/** Validates the wire shape of a `VaultSlot`. */
export function isValidVaultSlot(value: unknown): value is VaultSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (typeof s.id !== 'string' || !s.id || s.id.length > 64) return false;
  if (typeof s.iv !== 'string' || s.iv.length < 12 || s.iv.length > 32) return false;
  if (typeof s.wrappedKey !== 'string' || s.wrappedKey.length < 40 || s.wrappedKey.length > 256) return false;
  if (s.kind === 'passphrase') {
    return typeof s.salt === 'string' && s.salt.length >= 16 && s.salt.length <= 64
      && typeof s.iterations === 'number' && Number.isSafeInteger(s.iterations)
      && s.iterations >= VAULT_MIN_PBKDF2_ITERATIONS && s.iterations <= 5_000_000;
  }
  if (s.kind === 'passkey-prf') {
    return typeof s.credentialId === 'string' && s.credentialId.length > 0 && s.credentialId.length <= 512
      && typeof s.prfSalt === 'string' && s.prfSalt.length >= 16 && s.prfSalt.length <= 128
      && typeof s.hkdfSalt === 'string' && s.hkdfSalt.length >= 16 && s.hkdfSalt.length <= 128
      && (s.label === undefined || (typeof s.label === 'string' && s.label.length <= 64));
  }
  return false;
}

/** Encrypts `payload` with `vmk` (AES-256-GCM, AAD bound to `adkPublicKey`) and returns a ready-to-store blob. */
export async function sealVault(
  payload: VaultPayload,
  vmk: Uint8Array,
  slots: VaultSlot[],
  version: number,
): Promise<EncryptedVaultBlob> {
  if (vmk.byteLength !== 32) throw new VaultError('corrupt-vault', 'Vault master key must be 32 bytes.');
  if (typeof payload.adkPublicKey !== 'string' || payload.adkPublicKey.length !== 88) {
    throw new VaultError('corrupt-vault', 'Invalid ADK public key.');
  }
  if (!Array.isArray(slots) || slots.length === 0 || slots.length > VAULT_MAX_SLOTS) {
    throw new VaultError('corrupt-vault', 'Vault must have between 1 and 8 unlock slots.');
  }
  const normalized: VaultPayload = {
    v: 1,
    adkPublicKey: payload.adkPublicKey,
    adkPrivateJwk: payload.adkPrivateJwk,
    rooms: payload.rooms.slice(0, VAULT_MAX_ROOMS).map(r => ({
      id: r.id,
      ...(r.title ? { title: r.title.slice(0, 120) } : {}),
      ...(r.hostPin ? { hostPin: r.hostPin.slice(0, 64) } : {}),
      ...(r.memberId ? { memberId: r.memberId.slice(0, 128) } : {}),
    })),
  };
  const key = await crypto.subtle.importKey('raw', toArrayBuffer(vmk), { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(`${VAULT_AAD_PREFIX}${normalized.adkPublicKey}`) },
    key,
    utf8(JSON.stringify(normalized)),
  );
  const ciphertext = base64(ct);
  const slotsBytes = utf8(JSON.stringify(slots)).byteLength;
  if (ciphertext.length + slotsBytes > VAULT_MAX_BYTES) {
    throw new VaultError('vault-too-large', 'Encrypted vault exceeds the 64 KB size limit.');
  }
  return {
    version,
    ciphertext,
    iv: b64url(iv),
    slots,
    adkPublicKey: normalized.adkPublicKey,
  };
}

/** Decrypts an `EncryptedVaultBlob` using `vmk` and validates its payload integrity. */
export async function unsealVault(blob: EncryptedVaultBlob, vmk: Uint8Array): Promise<VaultPayload> {
  if (vmk.byteLength !== 32) throw new VaultError('corrupt-vault', 'Vault master key must be 32 bytes.');
  try {
    const key = await crypto.subtle.importKey('raw', toArrayBuffer(vmk), { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const iv = unb64url(blob.iv);
    const ct = unbase64(blob.ciphertext);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(`${VAULT_AAD_PREFIX}${blob.adkPublicKey}`) },
      key,
      ct,
    );
    const parsed = JSON.parse(fromUtf8(new Uint8Array(plain))) as Partial<VaultPayload>;
    if (
      parsed.v !== 1
      || typeof parsed.adkPublicKey !== 'string'
      || parsed.adkPublicKey !== blob.adkPublicKey
      || !parsed.adkPrivateJwk
      || typeof parsed.adkPrivateJwk !== 'object'
      || !Array.isArray(parsed.rooms)
    ) {
      throw new VaultError('corrupt-vault', 'Decrypted vault payload is malformed.');
    }
    return {
      v: 1,
      adkPublicKey: parsed.adkPublicKey,
      adkPrivateJwk: parsed.adkPrivateJwk,
      rooms: parsed.rooms.filter(
        (r): r is VaultRoomEntry => !!r && typeof r === 'object' && typeof r.id === 'string' && r.id.length > 0,
      ),
      ...(parsed.roomOrder !== undefined ? { roomOrder: sanitizeRoomOrder(parsed.roomOrder) } : {}),
    };
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError('corrupt-vault', 'Vault could not be decrypted.');
  }
}

/** Generates a random 32-byte base64url PRF salt for a new Passkey slot. */
export function generatePrfSalt(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32))));
}

/** Returns true when the current browser environment exposes WebAuthn credentials API. */
export function isPasskeySupported(): boolean {
  return typeof window !== 'undefined'
    && typeof navigator !== 'undefined'
    && !!navigator.credentials
    && typeof PublicKeyCredential !== 'undefined';
}

type PrfExtensionResult = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

/**
 * Registers a discoverable Passkey with the WebAuthn PRF extension and returns the
 * credential id + first PRF output if the authenticator supports PRF.
 * Returns `{ supported: false }` if the authenticator does not support PRF.
 */
export async function createPasskeyForVault(
  userLabel: string,
  prfSalt: string,
): Promise<{ supported: true; credentialId: string; prfOutput: Uint8Array } | { supported: false }> {
  if (!isPasskeySupported()) return { supported: false };
  const challenge = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
  const userId = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const prfInput = unb64url(prfSalt);
  const credential = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Meshrooms', id: window.location.hostname },
      user: {
        id: userId,
        name: userLabel || 'Meshrooms Account',
        displayName: userLabel || 'Meshrooms Account',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
      timeout: 60_000,
      extensions: {
        prf: { eval: { first: prfInput } },
      } as AuthenticationExtensionsClientInputs,
    },
  }) as PublicKeyCredential | null;
  if (!credential) throw new VaultError('prf-failed', 'Passkey creation was cancelled.');
  const ext = credential.getClientExtensionResults() as PrfExtensionResult;
  const first = ext?.prf?.results?.first;
  if (first && first.byteLength >= 16) {
    return {
      supported: true,
      credentialId: b64url(new Uint8Array(credential.rawId)),
      prfOutput: new Uint8Array(first),
    };
  }
  if (!ext?.prf?.enabled) return { supported: false };
  // Some authenticators report prf.enabled=true on create() but only return results on get().
  const credentialId = b64url(new Uint8Array(credential.rawId));
  const asserted = await assertPasskeyPrf([{ credentialId, prfSalt }]);
  return { supported: true, credentialId: asserted.credentialId, prfOutput: asserted.prfOutput };
}

/**
 * Prompts the user to authenticate with a Passkey matching one of `candidates` and
 * returns the matching credentialId + PRF output.
 */
export async function assertPasskeyPrf(
  candidates: readonly { credentialId: string; prfSalt: string }[],
): Promise<{ credentialId: string; prfOutput: Uint8Array }> {
  if (!isPasskeySupported() || candidates.length === 0) {
    throw new VaultError('prf-unsupported', 'Passkey unlock is not supported in this browser.');
  }
  const challenge = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
  const evalByCredential: Record<string, { first: Uint8Array<ArrayBuffer> }> = {};
  for (const c of candidates) {
    evalByCredential[c.credentialId] = { first: unb64url(c.prfSalt) };
  }
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId: window.location.hostname,
      allowCredentials: candidates.map(c => ({
        type: 'public-key',
        id: unb64url(c.credentialId),
      })),
      userVerification: 'required',
      timeout: 60_000,
      extensions: {
        prf: {
          eval: { first: unb64url(candidates[0]!.prfSalt) },
          evalByCredential,
        },
      } as AuthenticationExtensionsClientInputs,
    },
  }) as PublicKeyCredential | null;
  if (!assertion) throw new VaultError('prf-failed', 'Passkey unlock was cancelled.');
  const ext = assertion.getClientExtensionResults() as PrfExtensionResult;
  const first = ext?.prf?.results?.first;
  if (!first || first.byteLength < 16) {
    throw new VaultError('prf-failed', 'Passkey did not return PRF output.');
  }
  return {
    credentialId: b64url(new Uint8Array(assertion.rawId)),
    prfOutput: new Uint8Array(first),
  };
}
