import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { OrgCertAttestation } from '../../src/browser/protocol';

/**
 * Pure-TypeScript verifier for MeshGuard binary `NodeCertificate` (v1 & v2) and
 * `OrgCertRevoke` wire records, plus signed per-request reverse-proxy and
 * self-hosted admission proofs.
 *
 * Binary layout, domain-separation tags, clock-skew bounds, and 1-hop delegation
 * verification match MeshGuard's authoritative Zig implementation
 * (`src/identity/org.zig`, `src/protocol/messages.zig`, `src/protocol/codec.zig`).
 * Uses Node/Bun built-in `node:crypto` Ed25519 with zero native FFI or external packages.
 */

export const CERT_VERSION_V1 = 1 as const;
export const CERT_VERSION_V2 = 2 as const;
export const CERT_FLAG_DELEGATED = 1 << 0;
/** Default clock-skew tolerance for certificate issued_at / expires_at checks (seconds). */
export const DEFAULT_CERT_SKEW_S = 300;
/** Legacy v1 wire size: 114B signed payload + 64B signature + 8B reserved padding. */
export const V1_CERT_WIRE_SIZE = 186;
/** Full v2 wire size: 186B v1 prefix + 32B wg_pubkey + 32B issuer_pubkey + 64B delegation_signature. */
export const ORG_CERT_WIRE_SIZE = 314;
/** Signed v1 prefix byte length: version(1) + org(32) + node(32) + name(32) + issued(8) + expires(8) + flags(1). */
export const V1_SIGNED_LEN = 114;
/** Signed v2 payload byte length: v1 prefix(114) + wg_pubkey(32) + issuer_pubkey(32). */
export const V2_SIGNED_LEN = 178;
/** Signed 1-hop delegation grant byte length: version(1) + org(32) + issuer(32) + expires(8 LE) + flags(1). */
export const DELEGATION_SIGNED_LEN = 74;

/** Encoded wire size of `OrgCertRevoke` (`0x42` message): 1 + 32 + 32 + 1 + 8 + 64 bytes. */
export const ORG_REVOKE_WIRE_SIZE = 138;
export const ORG_REVOKE_MSG_TYPE = 0x42;
export const ORG_REVOKE_SIGN_DOMAIN = Buffer.from('meshguard-org-revoke-v1\0', 'utf8');

/** HTTP headers for cryptographic MeshGuard reverse-proxy client-IP authentication. */
export const PROXY_CERT_HEADER = 'x-meshguard-node-cert';
export const PROXY_TIMESTAMP_HEADER = 'x-meshguard-proxy-timestamp';
export const PROXY_SIGNATURE_HEADER = 'x-meshguard-proxy-signature';
/** Domain separation tag for reverse-proxy client-IP proof signatures. */
export const PROXY_PROOF_DOMAIN = 'meshrooms-meshguard-proxy-v1\0';
/** Strict replay/skew window for reverse-proxy request proof timestamps (seconds). */
export const PROXY_PROOF_MAX_SKEW_S = 60;

/** Domain separation tag for self-hosted org-cert room creation & join-request attestation proofs. */
export const ADMISSION_PROOF_DOMAIN = 'meshrooms-meshguard-admission-v1\0';
/** Strict replay/skew window for admission proof timestamps (seconds). */
export const ADMISSION_PROOF_MAX_SKEW_S = 60;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PUBLIC_KEY_CACHE_LIMIT = 512;
const publicKeyCache = new Map<string, KeyObject>();
const I64_MAX = (1n << 63n) - 1n;
const I64_MIN = -(1n << 63n);
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const STRICT_HEX_RE = /^[0-9a-fA-F]+$/;
const STRICT_UINT_RE = /^\d{1,15}$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export type ParsedNodeCertificate = {
  wire: Uint8Array;
  version: 1 | 2;
  orgPubkey: Uint8Array;
  orgPubkeyB64: string;
  nodePubkey: Uint8Array;
  nodePubkeyB64: string;
  nodeNameBytes: Uint8Array;
  nodeName: string;
  issuedAt: bigint;
  expiresAt: bigint;
  flags: number;
  signature: Uint8Array;
  wgPubkey: Uint8Array | null;
  wgPubkeyB64: string | null;
  issuerPubkey: Uint8Array | null;
  issuerPubkeyB64: string | null;
  delegationSignature: Uint8Array | null;
  delegated: boolean;
};

export type ParsedOrgRevocation = {
  wire: Uint8Array;
  orgPubkey: Uint8Array;
  orgPubkeyB64: string;
  nodePubkey: Uint8Array;
  nodePubkeyB64: string;
  reason: number;
  lamport: bigint;
  signature: Uint8Array;
  /** Canonical org-scoped revocation map key: `<orgB64>:<nodeB64>`. */
  key: string;
};

export type CertRejectReason =
  | 'malformed'
  | 'untrusted-org'
  | 'wrong-identity'
  | 'wrong-wireguard-key'
  | 'expired'
  | 'bad-signature'
  | 'revoked'
  | 'issuer-revoked'
  | 'revocations-unavailable';

export type CertVerifyResult =
  | { ok: true; cert: ParsedNodeCertificate; attestation: OrgCertAttestation }
  | { ok: false; reason: CertRejectReason };

export type ProxyProofVerifyResult =
  | { ok: true; ip: string; cert: ParsedNodeCertificate; attestation: OrgCertAttestation }
  | { ok: false; reason: CertRejectReason | 'missing-headers' | 'invalid-ip' | 'invalid-timestamp' | 'stale-timestamp' | 'bad-proof-signature' };

export type OrgCertAdmissionProof = {
  /** Canonical standard base64-encoded binary MeshGuard NodeCertificate (186B v1 or 314B v2). */
  cert: string;
  /** Unix timestamp in seconds when `signature` was created (within ±60s of coordinator clock). */
  timestamp: number;
  /** Canonical standard base64-encoded 64-byte Ed25519 signature by `cert.nodePubkey`. */
  signature: string;
};

export type AdmissionAction = 'create' | 'creation-status' | 'request';

export type AdmissionProofVerifyResult =
  | { ok: true; cert: ParsedNodeCertificate; attestation: OrgCertAttestation }
  | { ok: false; reason: CertRejectReason | 'malformed-proof' | 'stale-timestamp' | 'bad-proof-signature' };

export type OrgTrustConfigOptions = {
  trustedOrgPubkeys: readonly string[];
  revocationsPath?: string;
  /** Optional static verified revocations (for in-memory tests or preloaded sets). */
  revocations?: Iterable<string | Uint8Array>;
  /** Certificate clock-skew tolerance in seconds (default `DEFAULT_CERT_SKEW_S = 300`). */
  certSkewSeconds?: number;
  /** Proxy proof replay/skew window in seconds (default `PROXY_PROOF_MAX_SKEW_S = 60`). */
  proxySkewSeconds?: number;
  /** Admission proof replay/skew window in seconds (default `ADMISSION_PROOF_MAX_SKEW_S = 60`). */
  admissionSkewSeconds?: number;
  /** Clock function returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
};

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function saturatingAddI64(a: bigint, b: bigint): bigint {
  const sum = a + b;
  if (sum > I64_MAX) return I64_MAX;
  if (sum < I64_MIN) return I64_MIN;
  return sum;
}

/**
 * Strictly decodes a canonical standard-base64 string into exactly `expectedBytes` bytes.
 * Rejects unpadded, over-padded, non-canonical trailing bits, whitespace, and wrong lengths.
 */
export function decodeBase64Exact(raw: unknown, expectedBytes: number): Uint8Array | null {
  if (typeof raw !== 'string') return null;
  const expectedLen = Math.ceil(expectedBytes / 3) * 4;
  if (raw.length !== expectedLen || !STRICT_BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== expectedBytes || buf.toString('base64') !== raw) return null;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Strictly decodes a hex string into exactly `expectedBytes` bytes. */
export function decodeHexExact(raw: unknown, expectedBytes: number): Uint8Array | null {
  if (typeof raw !== 'string' || raw.length !== expectedBytes * 2 || !STRICT_HEX_RE.test(raw)) return null;
  const buf = Buffer.from(raw, 'hex');
  if (buf.length !== expectedBytes) return null;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Canonical standard base64 representation of bytes. */
export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** Canonical org-scoped revocation map key: `<orgB64>:<targetPubkeyB64>`. */
export function revocationKey(orgPubkey: Uint8Array | string, targetPubkey: Uint8Array | string): string {
  const orgB64 = typeof orgPubkey === 'string' ? orgPubkey : encodeBase64(orgPubkey);
  const targetB64 = typeof targetPubkey === 'string' ? targetPubkey : encodeBase64(targetPubkey);
  return `${orgB64}:${targetB64}`;
}

function importEd25519PublicKey(rawPubkey: Uint8Array): KeyObject | null {
  if (rawPubkey.length !== 32 || isAllZero(rawPubkey)) return null;
  const cacheKey = encodeBase64(rawPubkey);
  const cached = publicKeyCache.get(cacheKey);
  if (cached) {
    publicKeyCache.delete(cacheKey);
    publicKeyCache.set(cacheKey, cached);
    return cached;
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawPubkey.buffer, rawPubkey.byteOffset, rawPubkey.byteLength)]),
      format: 'der',
      type: 'spki',
    });
    if (publicKeyCache.size >= PUBLIC_KEY_CACHE_LIMIT) {
      const oldest = publicKeyCache.keys().next().value;
      if (oldest !== undefined) publicKeyCache.delete(oldest);
    }
    publicKeyCache.set(cacheKey, key);
    return key;
  } catch {
    return null;
  }
}

/**
 * Imports a 32-byte Ed25519 seed (or 64-byte Zig/NaCl `seed || pubkey` secret key)
 * into a `node:crypto` Ed25519 private `KeyObject`.
 */
export function importEd25519PrivateKey(secret: Uint8Array | KeyObject): KeyObject {
  if (!(secret instanceof Uint8Array)) return secret;
  if (secret.length !== 32 && secret.length !== 64) {
    throw new Error(`Expected 32-byte Ed25519 seed or 64-byte secret key (got ${secret.length} bytes).`);
  }
  const seed = secret.subarray(0, 32);
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed.buffer, seed.byteOffset, seed.byteLength)]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** Extracts the raw 32-byte Ed25519 public key from a `KeyObject`. */
export function exportEd25519PublicKey(key: KeyObject): Uint8Array {
  const spki = key.export({ format: 'der', type: 'spki' });
  if (spki.length !== ED25519_SPKI_PREFIX.length + 32 || !spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('Expected an Ed25519 public key.');
  }
  return new Uint8Array(spki.subarray(ED25519_SPKI_PREFIX.length));
}

function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  const key = importEd25519PublicKey(publicKey);
  if (!key) return false;
  try {
    return verify(
      null,
      Buffer.from(message.buffer, message.byteOffset, message.byteLength),
      key,
      Buffer.from(signature.buffer, signature.byteOffset, signature.byteLength),
    );
  } catch {
    return false;
  }
}

function ed25519Sign(privateKey: Uint8Array | KeyObject, message: Uint8Array): Uint8Array {
  const key = importEd25519PrivateKey(privateKey);
  const sig = sign(null, Buffer.from(message.buffer, message.byteOffset, message.byteLength), key);
  return new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength);
}

function decodeNodeName(nodeNameBytes: Uint8Array): string {
  let end = nodeNameBytes.length;
  while (end > 0 && nodeNameBytes[end - 1] === 0) end--;
  return utf8Decoder.decode(nodeNameBytes.subarray(0, end));
}

// ─── NodeCertificate binary codec & verification ───

/**
 * Parses a binary MeshGuard `NodeCertificate` (186-byte v1 or 314-byte v1/v2 wire buffer).
 * Returns `null` if the buffer length or version byte is unsupported.
 */
export function parseNodeCertificate(bytes: Uint8Array): ParsedNodeCertificate | null {
  if (!(bytes instanceof Uint8Array) || (bytes.length !== V1_CERT_WIRE_SIZE && bytes.length !== ORG_CERT_WIRE_SIZE)) {
    return null;
  }
  const version = bytes[0];
  if (version !== CERT_VERSION_V1 && version !== CERT_VERSION_V2) return null;
  if (version === CERT_VERSION_V2 && bytes.length !== ORG_CERT_WIRE_SIZE) return null;

  const wire = new Uint8Array(ORG_CERT_WIRE_SIZE);
  wire.set(bytes);
  const view = new DataView(wire.buffer);
  const orgPubkey = wire.slice(1, 33);
  const nodePubkey = wire.slice(33, 65);
  const nodeNameBytes = wire.slice(65, 97);
  const issuedAt = view.getBigInt64(97, true);
  const expiresAt = view.getBigInt64(105, true);
  const flags = wire[113];
  const signature = wire.slice(114, 178);

  const isV2 = version === CERT_VERSION_V2;
  const wgPubkey = isV2 ? wire.slice(186, 218) : null;
  const issuerPubkey = isV2 ? wire.slice(218, 250) : null;
  const delegationSignature = isV2 ? wire.slice(250, 314) : null;
  const delegated = isV2 && (flags & CERT_FLAG_DELEGATED) !== 0;

  return {
    wire,
    version,
    orgPubkey,
    orgPubkeyB64: encodeBase64(orgPubkey),
    nodePubkey,
    nodePubkeyB64: encodeBase64(nodePubkey),
    nodeNameBytes,
    nodeName: decodeNodeName(nodeNameBytes),
    issuedAt,
    expiresAt,
    flags,
    signature,
    wgPubkey,
    wgPubkeyB64: wgPubkey ? encodeBase64(wgPubkey) : null,
    issuerPubkey,
    issuerPubkeyB64: issuerPubkey ? encodeBase64(issuerPubkey) : null,
    delegationSignature,
    delegated,
  };
}

/** Parses a strict base64-encoded binary `NodeCertificate` (186B v1 or 314B v1/v2). */
export function parseNodeCertificateBase64(raw: unknown): ParsedNodeCertificate | null {
  const bytes = decodeBase64Exact(raw, ORG_CERT_WIRE_SIZE) ?? decodeBase64Exact(raw, V1_CERT_WIRE_SIZE);
  return bytes ? parseNodeCertificate(bytes) : null;
}

/** Canonical signed payload covered by `cert.signature` (114B for v1, 178B for v2). */
export function certSignedPayload(cert: ParsedNodeCertificate): Uint8Array {
  const v1 = cert.wire.subarray(0, V1_SIGNED_LEN);
  if (cert.version === CERT_VERSION_V1) return v1;
  const out = new Uint8Array(V2_SIGNED_LEN);
  out.set(v1, 0);
  out.set(cert.wgPubkey!, V1_SIGNED_LEN);
  out.set(cert.issuerPubkey!, V1_SIGNED_LEN + 32);
  return out;
}

/**
 * Canonical 1-hop delegation grant payload covered by `cert.delegationSignature` (74B):
 * `version(1) || org_pubkey(32) || issuer_pubkey(32) || expires_at(8 LE verbatim) || flags(1)`.
 */
export function certDelegationPayload(cert: ParsedNodeCertificate): Uint8Array {
  const out = new Uint8Array(DELEGATION_SIGNED_LEN);
  out[0] = cert.version;
  out.set(cert.orgPubkey, 1);
  out.set(cert.issuerPubkey!, 33);
  out.set(cert.wire.subarray(105, 113), 65);
  out[73] = cert.flags;
  return out;
}

/**
 * Verifies the certificate's Ed25519 signature (and 1-hop org delegation grant signature when delegated).
 * Does not check trust anchor, time window, or revocations.
 */
export function verifyNodeCertificateSignature(cert: ParsedNodeCertificate): boolean {
  if (isAllZero(cert.orgPubkey) || isAllZero(cert.nodePubkey)) return false;
  if (cert.version === CERT_VERSION_V1) {
    return ed25519Verify(cert.orgPubkey, certSignedPayload(cert), cert.signature);
  }
  if (!cert.wgPubkey || isAllZero(cert.wgPubkey)) return false;
  if (cert.delegated) {
    if (!cert.issuerPubkey || isAllZero(cert.issuerPubkey) || !cert.delegationSignature) return false;
    return ed25519Verify(cert.issuerPubkey, certSignedPayload(cert), cert.signature)
      && ed25519Verify(cert.orgPubkey, certDelegationPayload(cert), cert.delegationSignature);
  }
  return ed25519Verify(cert.orgPubkey, certSignedPayload(cert), cert.signature);
}

/**
 * Checks certificate time validity at `nowSec` (Unix seconds) with bounded clock skew `skewSec`,
 * matching `NodeCertificate.isValidAt` in `org.zig` exactly (using saturating 64-bit signed arithmetic).
 */
export function isNodeCertificateValidAt(
  cert: ParsedNodeCertificate,
  nowSec: number | bigint,
  skewSec: number | bigint = DEFAULT_CERT_SKEW_S,
): boolean {
  if (cert.version !== CERT_VERSION_V1 && cert.version !== CERT_VERSION_V2) return false;
  if (cert.version === CERT_VERSION_V2 && (!cert.wgPubkey || isAllZero(cert.wgPubkey))) return false;
  const now = typeof nowSec === 'bigint' ? nowSec : BigInt(Math.trunc(nowSec));
  const skew = typeof skewSec === 'bigint' ? skewSec : BigInt(Math.max(0, Math.trunc(skewSec)));
  if (cert.issuedAt > saturatingAddI64(now, skew)) return false;
  if (cert.expiresAt === 0n) return true;
  return now < saturatingAddI64(cert.expiresAt, skew);
}

/** Projects a verified `ParsedNodeCertificate` into non-secret attestation metadata. */
export function certToAttestation(cert: ParsedNodeCertificate): OrgCertAttestation {
  const expiresAtNum = cert.expiresAt > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : cert.expiresAt < 0n
      ? 0
      : Number(cert.expiresAt);
  return {
    orgPubkey: cert.orgPubkeyB64,
    nodePubkey: cert.nodePubkeyB64,
    nodeName: cert.nodeName,
    version: cert.version,
    ...(cert.delegated && cert.issuerPubkeyB64 ? { delegated: true as const, issuerPubkey: cert.issuerPubkeyB64 } : {}),
    expiresAt: expiresAtNum,
  };
}

// ─── NodeCertificate issuing / serialization helpers ───

export type IssueCertInput = {
  orgPrivateKey: Uint8Array | KeyObject;
  orgPubkey: Uint8Array;
  nodePubkey: Uint8Array;
  nodeName: string;
  issuedAt: number | bigint;
  expiresAt: number | bigint;
  flags?: number;
};

function encodeCertPrefix(
  version: 1 | 2,
  orgPubkey: Uint8Array,
  nodePubkey: Uint8Array,
  nodeName: string,
  issuedAt: number | bigint,
  expiresAt: number | bigint,
  flags: number,
): Uint8Array {
  if (orgPubkey.length !== 32) throw new Error('orgPubkey must be 32 bytes.');
  if (nodePubkey.length !== 32) throw new Error('nodePubkey must be 32 bytes.');
  const wire = new Uint8Array(ORG_CERT_WIRE_SIZE);
  const view = new DataView(wire.buffer);
  wire[0] = version;
  wire.set(orgPubkey, 1);
  wire.set(nodePubkey, 33);
  const encodedName = Buffer.from(nodeName, 'utf8');
  wire.set(encodedName.subarray(0, 32), 65);
  view.setBigInt64(97, typeof issuedAt === 'bigint' ? issuedAt : BigInt(Math.trunc(issuedAt)), true);
  view.setBigInt64(105, typeof expiresAt === 'bigint' ? expiresAt : BigInt(Math.trunc(expiresAt)), true);
  wire[113] = flags & 0xff;
  return wire;
}

/** Signs and serializes a v1 `NodeCertificate` (returns 186 bytes if `compact`, else 314 bytes matching `saveCertificate`). */
export function signNodeCertificateV1(input: IssueCertInput & { compact?: boolean }): Uint8Array {
  const wire = encodeCertPrefix(CERT_VERSION_V1, input.orgPubkey, input.nodePubkey, input.nodeName, input.issuedAt, input.expiresAt, input.flags ?? 0);
  const sig = ed25519Sign(input.orgPrivateKey, wire.subarray(0, V1_SIGNED_LEN));
  wire.set(sig, 114);
  return input.compact ? wire.slice(0, V1_CERT_WIRE_SIZE) : wire;
}

/** Signs and serializes a v2 `NodeCertificate` (314 bytes) binding a non-zero WireGuard public key. */
export function signNodeCertificateV2(input: IssueCertInput & { wgPubkey: Uint8Array }): Uint8Array {
  if (input.wgPubkey.length !== 32 || isAllZero(input.wgPubkey)) throw new Error('wgPubkey must be a non-zero 32-byte key.');
  const wire = encodeCertPrefix(CERT_VERSION_V2, input.orgPubkey, input.nodePubkey, input.nodeName, input.issuedAt, input.expiresAt, input.flags ?? 0);
  wire.set(input.wgPubkey, 186);
  const payload = new Uint8Array(V2_SIGNED_LEN);
  payload.set(wire.subarray(0, V1_SIGNED_LEN), 0);
  payload.set(input.wgPubkey, V1_SIGNED_LEN);
  const sig = ed25519Sign(input.orgPrivateKey, payload);
  wire.set(sig, 114);
  return wire;
}

/** Signs and serializes a 1-hop delegated v2 `NodeCertificate` (314 bytes). */
export function signDelegatedNodeCertificateV2(
  input: IssueCertInput & {
    issuerPrivateKey: Uint8Array | KeyObject;
    issuerPubkey: Uint8Array;
    wgPubkey: Uint8Array;
  },
): Uint8Array {
  if (input.wgPubkey.length !== 32 || isAllZero(input.wgPubkey)) throw new Error('wgPubkey must be a non-zero 32-byte key.');
  if (input.issuerPubkey.length !== 32 || isAllZero(input.issuerPubkey)) throw new Error('issuerPubkey must be a non-zero 32-byte key.');
  const flags = (input.flags ?? 0) | CERT_FLAG_DELEGATED;
  const wire = encodeCertPrefix(CERT_VERSION_V2, input.orgPubkey, input.nodePubkey, input.nodeName, input.issuedAt, input.expiresAt, flags);
  wire.set(input.wgPubkey, 186);
  wire.set(input.issuerPubkey, 218);

  const grantPayload = new Uint8Array(DELEGATION_SIGNED_LEN);
  grantPayload[0] = CERT_VERSION_V2;
  grantPayload.set(input.orgPubkey, 1);
  grantPayload.set(input.issuerPubkey, 33);
  grantPayload.set(wire.subarray(105, 113), 65);
  grantPayload[73] = flags & 0xff;
  const grantSig = ed25519Sign(input.orgPrivateKey, grantPayload);
  wire.set(grantSig, 250);

  const leafPayload = new Uint8Array(V2_SIGNED_LEN);
  leafPayload.set(wire.subarray(0, V1_SIGNED_LEN), 0);
  leafPayload.set(input.wgPubkey, V1_SIGNED_LEN);
  leafPayload.set(input.issuerPubkey, V1_SIGNED_LEN + 32);
  const leafSig = ed25519Sign(input.issuerPrivateKey, leafPayload);
  wire.set(leafSig, 114);
  return wire;
}

// ─── OrgCertRevoke binary codec, verification & loading ───

/**
 * Parses a 138-byte binary `OrgCertRevoke` wire record (`0x42` message):
 * `[0x42][32B org_pubkey][32B node_pubkey][1B reason][8B lamport LE][64B signature]`.
 */
export function parseOrgRevocation(bytes: Uint8Array): ParsedOrgRevocation | null {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ORG_REVOKE_WIRE_SIZE || bytes[0] !== ORG_REVOKE_MSG_TYPE) {
    return null;
  }
  const wire = new Uint8Array(bytes);
  const view = new DataView(wire.buffer);
  const orgPubkey = wire.slice(1, 33);
  const nodePubkey = wire.slice(33, 65);
  const orgPubkeyB64 = encodeBase64(orgPubkey);
  const nodePubkeyB64 = encodeBase64(nodePubkey);
  return {
    wire,
    orgPubkey,
    orgPubkeyB64,
    nodePubkey,
    nodePubkeyB64,
    reason: wire[65],
    lamport: view.getBigUint64(66, true),
    signature: wire.slice(74, 138),
    key: `${orgPubkeyB64}:${nodePubkeyB64}`,
  };
}

/**
 * Canonical `OrgCertRevoke` signed payload (65 bytes), matching `codec.orgRevokeSignedBytes`:
 * `"meshguard-org-revoke-v1\0" || node_pubkey(32) || reason(1) || lamport(8 LE)`.
 */
export function orgRevokeSignedPayload(rev: ParsedOrgRevocation): Uint8Array {
  const out = new Uint8Array(ORG_REVOKE_SIGN_DOMAIN.length + 32 + 1 + 8);
  out.set(ORG_REVOKE_SIGN_DOMAIN, 0);
  out.set(rev.nodePubkey, ORG_REVOKE_SIGN_DOMAIN.length);
  out[ORG_REVOKE_SIGN_DOMAIN.length + 32] = rev.reason;
  out.set(rev.wire.subarray(66, 74), ORG_REVOKE_SIGN_DOMAIN.length + 33);
  return out;
}

/** Verifies a 138-byte `OrgCertRevoke` record's Ed25519 signature (and optional trusted-org membership). */
export function verifyOrgRevocation(
  bytes: Uint8Array,
  trustedOrgPubkeys?: ReadonlySet<string>,
): ParsedOrgRevocation | null {
  const rev = parseOrgRevocation(bytes);
  if (!rev) return null;
  if (trustedOrgPubkeys && !trustedOrgPubkeys.has(rev.orgPubkeyB64)) return null;
  if (!ed25519Verify(rev.orgPubkey, orgRevokeSignedPayload(rev), rev.signature)) return null;
  return rev;
}

/** Signs and encodes a 138-byte `OrgCertRevoke` wire record. */
export function signOrgRevocation(input: {
  orgPrivateKey: Uint8Array | KeyObject;
  orgPubkey: Uint8Array;
  nodePubkey: Uint8Array;
  reason?: number;
  lamport: number | bigint;
}): Uint8Array {
  if (input.orgPubkey.length !== 32) throw new Error('orgPubkey must be 32 bytes.');
  if (input.nodePubkey.length !== 32) throw new Error('nodePubkey must be 32 bytes.');
  const wire = new Uint8Array(ORG_REVOKE_WIRE_SIZE);
  const view = new DataView(wire.buffer);
  wire[0] = ORG_REVOKE_MSG_TYPE;
  wire.set(input.orgPubkey, 1);
  wire.set(input.nodePubkey, 33);
  wire[65] = (input.reason ?? 0) & 0xff;
  view.setBigUint64(66, typeof input.lamport === 'bigint' ? input.lamport : BigInt(input.lamport), true);
  const payload = new Uint8Array(ORG_REVOKE_SIGN_DOMAIN.length + 32 + 1 + 8);
  payload.set(ORG_REVOKE_SIGN_DOMAIN, 0);
  payload.set(input.nodePubkey, ORG_REVOKE_SIGN_DOMAIN.length);
  payload[ORG_REVOKE_SIGN_DOMAIN.length + 32] = wire[65];
  payload.set(wire.subarray(66, 74), ORG_REVOKE_SIGN_DOMAIN.length + 33);
  const sig = ed25519Sign(input.orgPrivateKey, payload);
  wire.set(sig, 74);
  return wire;
}

function decodeEncodedRevocationBlob(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  return decodeBase64Exact(trimmed, ORG_REVOKE_WIRE_SIZE) ?? decodeHexExact(trimmed, ORG_REVOKE_WIRE_SIZE);
}

/**
 * Parses a revocation file's raw bytes into candidate 138-byte `OrgCertRevoke` records.
 * Supports:
 * - Empty file (0 records)
 * - Single or concatenated 138-byte binary `OrgCertRevoke` records (each starting with `0x42`)
 * - JSON array of base64- or hex-encoded 138-byte records
 * - Newline-delimited base64- or hex-encoded 138-byte records (ignoring blank lines and `#` comments)
 * Throws on corrupted or unrecognized file formats (fail closed).
 */
export function parseOrgRevocationsFile(bytes: Uint8Array, sourceName = 'revocations file'): Uint8Array[] {
  if (bytes.length === 0) return [];
  if (bytes.length % ORG_REVOKE_WIRE_SIZE === 0 && bytes[0] === ORG_REVOKE_MSG_TYPE) {
    let allBinary = true;
    for (let offset = 0; offset < bytes.length; offset += ORG_REVOKE_WIRE_SIZE) {
      if (bytes[offset] !== ORG_REVOKE_MSG_TYPE) {
        allBinary = false;
        break;
      }
    }
    if (allBinary) {
      const records: Uint8Array[] = [];
      for (let offset = 0; offset < bytes.length; offset += ORG_REVOKE_WIRE_SIZE) {
        records.push(bytes.slice(offset, offset + ORG_REVOKE_WIRE_SIZE));
      }
      return records;
    }
  }
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {
      throw new Error(`Invalid JSON in ${sourceName}.`);
    }
    if (!Array.isArray(parsed)) throw new Error(`Expected a JSON array of encoded revocations in ${sourceName}.`);
    const records: Uint8Array[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const entry = parsed[i];
      const decoded = typeof entry === 'string' ? decodeEncodedRevocationBlob(entry) : null;
      if (!decoded) throw new Error(`Invalid OrgCertRevoke entry at index ${i} in ${sourceName}.`);
      records.push(decoded);
    }
    return records;
  }
  const records: Uint8Array[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const decoded = decodeEncodedRevocationBlob(line);
    if (!decoded) throw new Error(`Invalid OrgCertRevoke record at line ${i + 1} in ${sourceName}.`);
    records.push(decoded);
  }
  return records;
}

/**
 * Loads and cryptographically verifies revocations from a file or a directory of `*.revoke` files.
 * Returns a Set of `<orgB64>:<nodeB64>` keys for verified revocations signed by a trusted org.
 * Throws if `path` does not exist (unless `allowMissingDir` is true), cannot be read, or contains
 * malformed single-file records (fail closed). Forged or untrusted-org records are never added.
 */
export function loadOrgRevocations(
  path: string,
  trustedOrgPubkeys?: ReadonlySet<string>,
  options: { allowMissingDir?: boolean } = {},
): Set<string> {
  const revoked = new Set<string>();
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    if (options.allowMissingDir && (err as NodeJS.ErrnoException)?.code === 'ENOENT') return revoked;
    throw new Error(`Failed to read MESHROOMS_ORG_REVOCATIONS_FILE "${path}": ${(err as Error).message}`);
  }
  if (stat.isDirectory()) {
    const entries = readdirSync(path).sort();
    for (const name of entries) {
      if (!name.endsWith('.revoke')) continue;
      const fullPath = join(path, name);
      const raw = readFileSync(fullPath);
      const verified = verifyOrgRevocation(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), trustedOrgPubkeys);
      if (verified) revoked.add(verified.key);
    }
    return revoked;
  }
  if (!stat.isFile()) {
    throw new Error(`MESHROOMS_ORG_REVOCATIONS_FILE "${path}" must be a regular file or a directory of *.revoke files.`);
  }
  const raw = readFileSync(path);
  const records = parseOrgRevocationsFile(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), path);
  for (const record of records) {
    const verified = verifyOrgRevocation(record, trustedOrgPubkeys);
    if (verified) revoked.add(verified.key);
  }
  return revoked;
}

// ─── Domain-separated proof payloads & signing helpers ───

function hasControlSeparator(value: string): boolean {
  return value.includes('\0') || value.includes('\r') || value.includes('\n');
}

/**
 * Builds the canonical domain-separated payload signed by a reverse proxy's MeshGuard node key:
 * `"meshrooms-meshguard-proxy-v1\0" || METHOD || "\0" || PATH || "\0" || FORWARDED_IP || "\0" || TIMESTAMP_SEC`.
 */
export function proxyProofPayload(method: string, path: string, forwardedIp: string, timestampSec: number | string): Uint8Array | null {
  const normalizedMethod = method.toUpperCase();
  const tsText = typeof timestampSec === 'number'
    ? (Number.isSafeInteger(timestampSec) && timestampSec >= 0 ? String(timestampSec) : '')
    : timestampSec;
  if (!/^[A-Z]+$/.test(normalizedMethod)) return null;
  if (!path.startsWith('/') || hasControlSeparator(path)) return null;
  if (isIP(forwardedIp) === 0 || hasControlSeparator(forwardedIp)) return null;
  if (!STRICT_UINT_RE.test(tsText)) return null;
  return Buffer.from(`${PROXY_PROOF_DOMAIN}${normalizedMethod}\0${path}\0${forwardedIp}\0${tsText}`, 'utf8');
}

/** Signs HTTP reverse-proxy proof headers for a request forwarded on behalf of `forwardedIp`. */
export function signProxyRequestProof(input: {
  certBytes: Uint8Array;
  nodePrivateKey: Uint8Array | KeyObject;
  method: string;
  path: string;
  forwardedIp: string;
  timestampSec: number;
}): Record<string, string> {
  const payload = proxyProofPayload(input.method, input.path, input.forwardedIp, input.timestampSec);
  if (!payload) throw new Error('Invalid proxy proof input (check method, path, forwardedIp, and timestampSec).');
  const sig = ed25519Sign(input.nodePrivateKey, payload);
  return {
    [PROXY_CERT_HEADER]: encodeBase64(input.certBytes),
    [PROXY_TIMESTAMP_HEADER]: String(input.timestampSec),
    [PROXY_SIGNATURE_HEADER]: encodeBase64(sig),
  };
}

/**
 * Builds the canonical domain-separated payload signed by a requester's MeshGuard node key for
 * self-hosted room creation or join-request attestation:
 * `"meshrooms-meshguard-admission-v1\0" || ORIGIN || "\0" || ACTION || "\0" || ROOM_ID || "\0" || DEVICE_ID || "\0" || TIMESTAMP_SEC`.
 */
export function admissionProofPayload(
  origin: string,
  action: AdmissionAction,
  roomId: string,
  deviceId: string,
  timestampSec: number,
): Uint8Array | null {
  if (!origin || hasControlSeparator(origin)) return null;
  if (action !== 'create' && action !== 'creation-status' && action !== 'request') return null;
  if (!roomId || hasControlSeparator(roomId)) return null;
  if (!deviceId || hasControlSeparator(deviceId)) return null;
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) return null;
  return Buffer.from(`${ADMISSION_PROOF_DOMAIN}${origin}\0${action}\0${roomId}\0${deviceId}\0${timestampSec}`, 'utf8');
}

/** Signs a self-hosted org-cert admission proof bound to a Meshrooms device id, origin, room, action, and timestamp. */
export function signAdmissionProof(input: {
  certBytes: Uint8Array;
  nodePrivateKey: Uint8Array | KeyObject;
  origin: string;
  action: AdmissionAction;
  roomId: string;
  deviceId: string;
  timestampSec: number;
}): OrgCertAdmissionProof {
  const payload = admissionProofPayload(input.origin, input.action, input.roomId, input.deviceId, input.timestampSec);
  if (!payload) throw new Error('Invalid admission proof input.');
  const sig = ed25519Sign(input.nodePrivateKey, payload);
  return {
    cert: encodeBase64(input.certBytes),
    timestamp: input.timestampSec,
    signature: encodeBase64(sig),
  };
}

// ─── Env parsing & OrgTrustVerifier ───

/**
 * Parses `MESHROOMS_TRUSTED_ORG_PUBKEYS` (comma-separated canonical base64 32-byte Ed25519 public keys).
 * Throws on any malformed or non-Ed25519 key.
 */
export function parseTrustedOrgPubkeys(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const entries = raw.split(',').map(part => part.trim()).filter(Boolean);
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const entry of entries) {
    const decoded = decodeBase64Exact(entry, 32);
    if (!decoded || !importEd25519PublicKey(decoded)) {
      throw new Error(`Invalid MESHROOMS_TRUSTED_ORG_PUBKEYS entry "${entry}": expected a canonical base64-encoded 32-byte Ed25519 public key.`);
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      keys.push(entry);
    }
  }
  return keys;
}

/**
 * Stateful MeshGuard organization trust verifier holding trusted org keys and signed revocations.
 * When backed by `revocationsPath`, checks for on-disk updates and fails closed if the configured
 * revocation path becomes unreadable.
 */
export class OrgTrustVerifier {
  readonly trustedOrgPubkeys: ReadonlySet<string>;
  readonly revocationsPath?: string;
  private readonly certSkewSeconds: number;
  private readonly proxySkewSeconds: number;
  private readonly admissionSkewSeconds: number;
  private readonly now: () => number;
  private readonly staticRevocations: Set<string>;
  private loadedRevocations: Set<string> = new Set();
  private lastPathStamp?: string;
  private lastDirDeepCheckAt = 0;
  private revocationsHealthy = true;

  constructor(options: OrgTrustConfigOptions) {
    const parsedKeys = parseTrustedOrgPubkeys(options.trustedOrgPubkeys.join(','));
    if (!parsedKeys.length) {
      throw new Error('OrgTrustVerifier requires at least one valid trusted Ed25519 org public key.');
    }
    this.trustedOrgPubkeys = new Set(parsedKeys);
    this.revocationsPath = options.revocationsPath?.trim() || undefined;
    this.certSkewSeconds = options.certSkewSeconds ?? DEFAULT_CERT_SKEW_S;
    this.proxySkewSeconds = options.proxySkewSeconds ?? PROXY_PROOF_MAX_SKEW_S;
    this.admissionSkewSeconds = options.admissionSkewSeconds ?? ADMISSION_PROOF_MAX_SKEW_S;
    this.now = options.now ?? Date.now;
    this.staticRevocations = new Set<string>();

    if (options.revocations) {
      for (const entry of options.revocations) {
        if (typeof entry === 'string') {
          this.staticRevocations.add(entry);
        } else {
          const verified = verifyOrgRevocation(entry, this.trustedOrgPubkeys);
          if (verified) this.staticRevocations.add(verified.key);
        }
      }
    }
    if (this.revocationsPath) {
      this.reloadRevocations();
    }
  }

  private computePathStamp(path: string): string {
    const st = statSync(path);
    if (st.isDirectory()) {
      const names = readdirSync(path).filter(n => n.endsWith('.revoke')).sort();
      return `d:${st.mtimeMs}:${st.ctimeMs}:${names.join(',')}`;
    }
    return `f:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  }

  /** Reloads revocations from `revocationsPath` synchronously; throws on error. */
  reloadRevocations(): number {
    if (!this.revocationsPath) return this.staticRevocations.size;
    try {
      const loaded = loadOrgRevocations(this.revocationsPath, this.trustedOrgPubkeys);
      const stamp = this.computePathStamp(this.revocationsPath);
      this.loadedRevocations = loaded;
      this.lastPathStamp = stamp;
      this.lastDirDeepCheckAt = performance.now();
      this.revocationsHealthy = true;
      return this.revocationCount;
    } catch (err) {
      this.revocationsHealthy = false;
      throw err;
    }
  }

  private refreshRevocationsIfChanged(): boolean {
    if (!this.revocationsPath) return true;
    try {
      const stamp = this.computePathStamp(this.revocationsPath);
      const periodicDirReload = stamp.startsWith('d:') && performance.now() - this.lastDirDeepCheckAt >= 5_000;
      if (stamp !== this.lastPathStamp || !this.revocationsHealthy || periodicDirReload) {
        this.loadedRevocations = loadOrgRevocations(this.revocationsPath, this.trustedOrgPubkeys);
        this.lastPathStamp = stamp;
        this.lastDirDeepCheckAt = performance.now();
        this.revocationsHealthy = true;
      }
      return true;
    } catch {
      this.revocationsHealthy = false;
      return false;
    }
  }

  /** Number of active verified revocation keys (static + loaded). */
  get revocationCount(): number {
    if (!this.staticRevocations.size) return this.loadedRevocations.size;
    if (!this.loadedRevocations.size) return this.staticRevocations.size;
    const merged = new Set([...this.staticRevocations, ...this.loadedRevocations]);
    return merged.size;
  }

  private isRevoked(orgPubkeyB64: string, targetPubkeyB64: string): boolean {
    const key = `${orgPubkeyB64}:${targetPubkeyB64}`;
    return this.staticRevocations.has(key) || this.loadedRevocations.has(key);
  }

  /**
   * Verifies a binary MeshGuard `NodeCertificate` (186B v1 or 314B v1/v2) against trusted orgs,
   * optional node / WireGuard key bindings, time window with bounded skew, Ed25519 signature(s)
   * (including 1-hop delegation when set), and org-signed revocations (both node and delegated issuer).
   */
  verifyCertificate(
    certBytes: Uint8Array,
    options: {
      expectedNodePubkey?: Uint8Array;
      expectedWgPubkey?: Uint8Array;
      nowSec?: number | bigint;
      skewSec?: number | bigint;
    } = {},
  ): CertVerifyResult {
    const cert = parseNodeCertificate(certBytes);
    if (!cert) return { ok: false, reason: 'malformed' };
    if (!this.trustedOrgPubkeys.has(cert.orgPubkeyB64)) return { ok: false, reason: 'untrusted-org' };
    if (options.expectedNodePubkey && !bytesEqual(cert.nodePubkey, options.expectedNodePubkey)) {
      return { ok: false, reason: 'wrong-identity' };
    }
    if (options.expectedWgPubkey && cert.version === CERT_VERSION_V2) {
      if (!cert.wgPubkey || !bytesEqual(cert.wgPubkey, options.expectedWgPubkey)) {
        return { ok: false, reason: 'wrong-wireguard-key' };
      }
    }
    const nowSec = options.nowSec ?? Math.floor(this.now() / 1000);
    const skewSec = options.skewSec ?? this.certSkewSeconds;
    if (!isNodeCertificateValidAt(cert, nowSec, skewSec)) return { ok: false, reason: 'expired' };
    if (!verifyNodeCertificateSignature(cert)) return { ok: false, reason: 'bad-signature' };
    if (!this.refreshRevocationsIfChanged()) return { ok: false, reason: 'revocations-unavailable' };
    if (this.isRevoked(cert.orgPubkeyB64, cert.nodePubkeyB64)) return { ok: false, reason: 'revoked' };
    if (cert.delegated && cert.issuerPubkeyB64 && this.isRevoked(cert.orgPubkeyB64, cert.issuerPubkeyB64)) {
      return { ok: false, reason: 'issuer-revoked' };
    }
    return { ok: true, cert, attestation: certToAttestation(cert) };
  }

  /**
   * Verifies a reverse proxy's signed MeshGuard request proof headers for `(method, path, candidateIps)`.
   * Evaluates candidate IPs in priority order (`X-Real-IP`, then rightmost `X-Forwarded-For` hop) and
   * returns the exact IP cryptographically signed by the certified proxy node within ±`proxySkewSeconds`.
   */
  verifyProxyRequest(input: {
    headers: Headers;
    method: string;
    path: string;
    candidateIps: readonly string[];
    nowMs?: number;
  }): ProxyProofVerifyResult {
    const rawCert = input.headers.get(PROXY_CERT_HEADER)?.trim();
    const rawTimestamp = input.headers.get(PROXY_TIMESTAMP_HEADER)?.trim();
    const rawSignature = input.headers.get(PROXY_SIGNATURE_HEADER)?.trim();
    if (!rawCert || !rawTimestamp || !rawSignature) {
      return { ok: false, reason: 'missing-headers' };
    }
    if (!STRICT_UINT_RE.test(rawTimestamp)) return { ok: false, reason: 'invalid-timestamp' };
    const timestampSec = Number(rawTimestamp);
    if (!Number.isSafeInteger(timestampSec)) return { ok: false, reason: 'invalid-timestamp' };

    const nowSec = Math.floor((input.nowMs ?? this.now()) / 1000);
    if (Math.abs(nowSec - timestampSec) > this.proxySkewSeconds) {
      return { ok: false, reason: 'stale-timestamp' };
    }

    const sigBytes = decodeBase64Exact(rawSignature, 64);
    if (!sigBytes) return { ok: false, reason: 'bad-proof-signature' };

    const certBytes = decodeBase64Exact(rawCert, ORG_CERT_WIRE_SIZE) ?? decodeBase64Exact(rawCert, V1_CERT_WIRE_SIZE);
    if (!certBytes) return { ok: false, reason: 'malformed' };

    const validCandidates: string[] = [];
    for (const candidate of input.candidateIps) {
      const trimmed = candidate.trim();
      if (trimmed && isIP(trimmed) !== 0 && !validCandidates.includes(trimmed)) {
        validCandidates.push(trimmed);
      }
    }
    if (!validCandidates.length) return { ok: false, reason: 'invalid-ip' };

    const certVerdict = this.verifyCertificate(certBytes, { nowSec });
    if (!certVerdict.ok) return certVerdict;

    for (const ip of validCandidates) {
      const payload = proxyProofPayload(input.method, input.path, ip, timestampSec);
      if (payload && ed25519Verify(certVerdict.cert.nodePubkey, payload, sigBytes)) {
        return { ok: true, ip, cert: certVerdict.cert, attestation: certVerdict.attestation };
      }
    }
    return { ok: false, reason: 'bad-proof-signature' };
  }

  /**
   * Verifies a self-hosted org-cert admission proof carried inside a signed Meshrooms command payload.
   * Binds the MeshGuard node certificate to `(origin, action, roomId, deviceId, timestamp)`.
   */
  verifyAdmissionProof(
    proof: unknown,
    context: {
      origin: string;
      action: AdmissionAction;
      roomId: string;
      deviceId: string;
      nowMs?: number;
    },
  ): AdmissionProofVerifyResult {
    if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
      return { ok: false, reason: 'malformed-proof' };
    }
    const { cert: rawCert, timestamp, signature: rawSignature } = proof as Record<string, unknown>;
    if (typeof rawCert !== 'string' || typeof rawSignature !== 'string' || typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0) {
      return { ok: false, reason: 'malformed-proof' };
    }
    const nowSec = Math.floor((context.nowMs ?? this.now()) / 1000);
    if (Math.abs(nowSec - timestamp) > this.admissionSkewSeconds) {
      return { ok: false, reason: 'stale-timestamp' };
    }
    const sigBytes = decodeBase64Exact(rawSignature, 64);
    if (!sigBytes) return { ok: false, reason: 'bad-proof-signature' };
    const certBytes = decodeBase64Exact(rawCert, ORG_CERT_WIRE_SIZE) ?? decodeBase64Exact(rawCert, V1_CERT_WIRE_SIZE);
    if (!certBytes) return { ok: false, reason: 'malformed' };

    const certVerdict = this.verifyCertificate(certBytes, { nowSec });
    if (!certVerdict.ok) return certVerdict;

    const payload = admissionProofPayload(context.origin, context.action, context.roomId, context.deviceId, timestamp);
    if (!payload || !ed25519Verify(certVerdict.cert.nodePubkey, payload, sigBytes)) {
      return { ok: false, reason: 'bad-proof-signature' };
    }
    return { ok: true, cert: certVerdict.cert, attestation: certVerdict.attestation };
  }
}

/**
 * Parses MeshGuard org-trust settings from environment variables:
 * - `MESHROOMS_TRUSTED_ORG_PUBKEYS`: comma-separated canonical base64 Ed25519 org public keys
 * - `MESHROOMS_ORG_REVOCATIONS_FILE`: optional path to a signed `OrgCertRevoke` file or directory of `*.revoke` files
 * - `MESHROOMS_ORG_CERT_ADMISSION`: optional `"1"` or `"0"` (default off)
 */
export function parseOrgTrustConfig(
  env: Record<string, string | undefined>,
  now: () => number = Date.now,
): { orgTrust?: OrgTrustVerifier; orgCertAdmission: boolean } {
  const trustedOrgPubkeys = parseTrustedOrgPubkeys(env.MESHROOMS_TRUSTED_ORG_PUBKEYS);
  const revocationsPath = env.MESHROOMS_ORG_REVOCATIONS_FILE?.trim() || undefined;
  const admissionRaw = env.MESHROOMS_ORG_CERT_ADMISSION?.trim();
  if (admissionRaw !== undefined && admissionRaw !== '' && admissionRaw !== '0' && admissionRaw !== '1') {
    throw new Error('MESHROOMS_ORG_CERT_ADMISSION must be "1" or "0".');
  }
  const orgCertAdmission = admissionRaw === '1';

  if (revocationsPath && !trustedOrgPubkeys.length) {
    throw new Error('MESHROOMS_ORG_REVOCATIONS_FILE requires MESHROOMS_TRUSTED_ORG_PUBKEYS to be configured.');
  }
  if (orgCertAdmission && !trustedOrgPubkeys.length) {
    throw new Error('MESHROOMS_ORG_CERT_ADMISSION=1 requires MESHROOMS_TRUSTED_ORG_PUBKEYS to be configured.');
  }
  if (!trustedOrgPubkeys.length) {
    return { orgTrust: undefined, orgCertAdmission: false };
  }
  const orgTrust = new OrgTrustVerifier({ trustedOrgPubkeys, revocationsPath, now });
  return { orgTrust, orgCertAdmission };
}
