/**
 * Opt-in, policy-gated auto-update for standalone npm-installed Meshrooms bridges (~/.meshrooms/bin).
 *
 * Trust model (Issue #354 Part 2):
 * - Reuses the exact offline Minisign Ed25519 key & signature format used by the desktop app updater
 *   (`desktop/src-tauri/tauri.conf.json` and `scripts/desktop-update-publish.ts`).
 * - A room service's `currentAgentVersion` (persisted by the runner in `live/bridge-current.json`) is treated ONLY as
 *   an untrusted hint that a newer version may exist. Code is NEVER fetched from the room service or unsigned npm alone.
 * - The daemon fetches the offline-signed bridge manifest from `https://meshrooms.ai/bridge/latest.json`, verifies its
 *   Minisign Ed25519 signature bound to `version:<version>` against the embedded pinned public key, checks the target
 *   version against the operator's policy (`off` | `patch` | `beta` | `any`) and forbids downgrades, downloads the
 *   tarball over HTTPS without redirects, verifies BOTH its SHA-256 and SHA-512 digests (plus optional tarball Minisign
 *   signature), validates the extracted `@wormdb/meshrooms` bundle integrity, installs into `~/.meshrooms/bin`, and
 *   restarts the daemon only during an idle window with zero active wakes.
 * - Desktop-managed / desktop-bundled daemons (`--approvals`, `~/.meshrooms/app/bridge`, or desktop bridge builds) MUST
 *   skip auto-update and defer to the Tauri desktop app updater.
 * - Policy is stored exclusively in daemon-owned config (`<daemonDir>/auto-update.json`, mode `0o600`), outside every
 *   room and wake-writable directory, so wakes can neither read nor modify it.
 * - On any fetch, signature, hash, integrity, install, or restart failure, the currently running version stays
 *   untouched, the failure is recorded once per advertised version, and a Part-1 `needs-owner` operator request is
 *   emitted explaining why manual update is needed.
 */
import { createHash, createPublicKey, randomUUID, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { OperatorRequestDraft } from '../src/browser/operator-requests';
import { bridgeUpdateCommand, compareVersions, isVersion } from '../src/browser/versions';
import { daemonDir, type RoomRef } from './agent-daemon';
import {
  binDir,
  BRIDGE_VERSION,
  bunTooOld,
  installBridgeBundle,
  isDesktopBridgeBuild,
  LAUNCHER,
  restoreBridgeInstall,
  runningBundle,
  snapshotBridgeInstall,
  whileBusy,
  type BridgeInstallSnapshot,
} from './agent-install';
import { hasActiveWakes, WAKE_WRITABLE, type ActiveWakeDeps } from './agent-watch';
import { askOperatorBrowser, BRIDGE_CURRENT_FILE, BrowserAgent } from './browser-agent';
import { UI_FILE, type UiManifest } from './local-ui';
import {
  cleanNeedsOwnerSummary,
  NEEDS_OWNER_LIMITS,
  NEEDS_OWNER_SUMMARY_MAX_BYTES,
  needsOwnerProblem,
  type NeedsOwnerSignal,
} from './wake-needs-owner';

/** Supported operator-selected auto-update policies; `'off'` is always the default. */
export const AUTO_UPDATE_POLICIES = ['off', 'patch', 'beta', 'any'] as const;
export type AutoUpdatePolicy = (typeof AUTO_UPDATE_POLICIES)[number];

/** Daemon-owned config & state files inside `<daemonDir>` (mode 0o600, outside all room/wake dirs). */
export const AUTO_UPDATE_CONFIG = 'auto-update.json';
export const AUTO_UPDATE_STATE = 'auto-update-state.json';

/** Canonical hosted bridge manifest location. */
export const BRIDGE_UPDATE_ORIGIN = 'https://meshrooms.ai';
export const BRIDGE_UPDATE_MANIFEST_URL = `${BRIDGE_UPDATE_ORIGIN}/bridge/latest.json`;

/** Domain-separation marker embedded in every signed bridge manifest payload. */
export const BRIDGE_MANIFEST_KIND = 'meshrooms-bridge-manifest';
export const BRIDGE_MANIFEST_SCHEMA = 1 as const;

/**
 * Pinned offline Minisign Ed25519 public key (exact same key as `desktop/src-tauri/tauri.conf.json`
 * `plugins.updater.pubkey`: base64 of the 2-line minisign public key file).
 */
export const BRIDGE_UPDATE_PUBKEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFDNTkzNENDNTBGQ0I5QjMKUldTenVmeFF6RFJackQxNFNUWVRFYm1rS3ZEbUsrRHVKMTJZanBoeVZyeVF5UTJSN0xScmZrQlUK';

export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
export const MAX_TAR_FILES = 1000;
export const AUTO_UPDATE_MIN_CHECK_INTERVAL_MS = 5 * 60_000;
export const AUTO_UPDATE_MANIFEST_TIMEOUT_MS = 30_000;
export const AUTO_UPDATE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const SHA512_HEX = /^[a-f0-9]{128}$/;
const SEMVER_PARTS = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const MAX_CONFIG_BYTES = 8 * 1024;

export type BridgeUpdateManifestPayload = {
  readonly kind: typeof BRIDGE_MANIFEST_KIND;
  readonly schema: typeof BRIDGE_MANIFEST_SCHEMA;
  readonly version: string;
  readonly pub_date: string;
  readonly url: string;
  readonly sha256: string;
  readonly sha512: string;
  readonly minBunVersion?: string;
  readonly checksumsUrl?: string;
  readonly notes?: string;
  readonly tarballSignature?: string;
};

export type BridgeUpdateManifest = BridgeUpdateManifestPayload & {
  /** Base64-encoded Minisign Ed25519 signature over `canonicalBridgeManifestBytes(payload)`, bound to `version:<version>`. */
  readonly signature: string;
};

const MANIFEST_PAYLOAD_KEYS = [
  'checksumsUrl',
  'kind',
  'minBunVersion',
  'notes',
  'pub_date',
  'schema',
  'sha256',
  'sha512',
  'tarballSignature',
  'url',
  'version',
] as const;

const ALLOWED_MANIFEST_KEYS = new Set<string>([...MANIFEST_PAYLOAD_KEYS, 'signature']);

export type AutoUpdateOutcome =
  | 'updated'
  | 'restarting'
  | 'failed'
  | 'rejected-downgrade'
  | 'skipped-policy'
  | 'up-to-date';

export type AutoUpdateFailureStage =
  | 'fetch-manifest'
  | 'verify-manifest'
  | 'verify-signature'
  | 'downgrade'
  | 'bun-too-old'
  | 'fetch-tarball'
  | 'verify-hash'
  | 'verify-bundle'
  | 'install'
  | 'restart';

export type AutoUpdateConfigRecord = {
  policy: AutoUpdatePolicy;
  updatedAt?: number;
};

export type AutoUpdateStateRecord = {
  lastAttemptedVersion?: string;
  lastTargetVersion?: string;
  lastAdvertisedVersion?: string;
  lastPolicy?: AutoUpdatePolicy;
  lastOutcome?: AutoUpdateOutcome;
  lastCheckedAt?: number;
  lastUpdatedAt?: number;
  lastError?: string;
};

export type StandaloneEligibility =
  | { eligible: true; binDir: string }
  | {
      eligible: false;
      reason: 'desktop-approvals' | 'desktop-bundled' | 'desktop-version' | 'source-checkout' | 'non-standalone-path';
      detail: string;
    };

export type AutoUpdateDaemonInfo = {
  running?: boolean;
  version?: string;
  approvals?: boolean;
  crashRestart?: string;
  script?: string;
  bundlePath?: string;
  desktopBridgeBuild?: boolean;
};

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type AutoUpdateStatus = {
  policy: AutoUpdatePolicy;
  eligible: boolean;
  ineligibleReason?: string;
  manifestUrl: string;
  lastAttemptedVersion: string | null;
  lastTargetVersion: string | null;
  lastOutcome: AutoUpdateOutcome | null;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastError: string | null;
};

export type AutoUpdateCheckResult =
  | { action: 'skipped'; reason: 'ineligible' | 'policy-off' | 'up-to-date' | 'policy-disallowed' | 'already-attempted'; detail?: string; advertisedVersion?: string; targetVersion?: string }
  | { action: 'deferred'; reason: 'active-wake' | 'cooldown' | 'in-flight'; advertisedVersion?: string }
  | { action: 'updated'; advertisedVersion: string; targetVersion: string }
  | { action: 'failed'; stage: AutoUpdateFailureStage; advertisedVersion: string; targetVersion?: string; error: string; needsOwnerEmitted: boolean };

// ---------------------------------------------------------------------------
// Minisign Ed25519 verification (exact wire compatibility with Tauri / desktop-update-publish.ts)
// ---------------------------------------------------------------------------

/**
 * Parses a base64-encoded Minisign Ed25519 public key (matching `desktop/src-tauri/tauri.conf.json`
 * `plugins.updater.pubkey` and `scripts/desktop-update-publish.ts`).
 */
export function parseMinisignPublicKey(pubkeyB64: string): { keyId: Buffer; key: KeyObject } {
  const decoded = Buffer.from(pubkeyB64.trim(), 'base64').toString('utf8');
  const lines = decoded.split('\n').map(line => line.trim()).filter(Boolean);
  const keyLine = lines.find(line => !line.startsWith('untrusted comment:'));
  if (!keyLine) throw new Error('The update public key is not a minisign Ed25519 key.');
  const raw = Buffer.from(keyLine, 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') {
    throw new Error('The update public key is not a minisign Ed25519 key.');
  }
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw.subarray(10)]);
  return {
    keyId: Buffer.from(raw.subarray(2, 10)),
    key: createPublicKey({ key: spki, format: 'der', type: 'spki' }),
  };
}

/**
 * Verifies a base64-encoded Minisign Ed25519 signature over `data` against `pubkeyB64`.
 * Checks key ID, algorithm (`ED` BLAKE2b-512 prehash or `Ed` raw Ed25519), primary signature,
 * version binding (`version:<version>` token in `trusted comment:` when `version` is given),
 * and the global signature over `(primarySig || trustedCommentText)`.
 */
export function verifyMinisignSignature(
  data: Uint8Array | Buffer,
  signatureB64: string,
  pubkeyB64: string,
  version?: string,
): boolean {
  if (typeof signatureB64 !== 'string' || !signatureB64.trim()) return false;
  const { keyId, key } = parseMinisignPublicKey(pubkeyB64);
  const text = Buffer.from(signatureB64.trim(), 'base64').toString('utf8');
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  if (!lines[0]?.startsWith('untrusted comment:')) return false;
  const sigIndex = lines.findIndex((line, i) => i > 0 && !line.startsWith('trusted comment:') && !line.startsWith('untrusted comment:') && line.trim().length > 0);
  const trustedIndex = lines.findIndex(line => line.startsWith('trusted comment: '));
  if (sigIndex < 1 || trustedIndex <= sigIndex) return false;
  const sigLine = lines[sigIndex];
  const trusted = lines[trustedIndex];
  const globalLine = lines[trustedIndex + 1];
  if (!sigLine || !trusted || !globalLine) return false;

  const sig = Buffer.from(sigLine.trim(), 'base64');
  if (sig.length !== 74 || !sig.subarray(2, 10).equals(keyId)) return false;
  const algorithm = sig.subarray(0, 2).toString('latin1');
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const signed = algorithm === 'ED'
    ? createHash('blake2b512').update(payload).digest()
    : algorithm === 'Ed'
      ? payload
      : undefined;
  if (!signed) return false;
  const primarySig = sig.subarray(10);
  if (!verify(null, signed, key, primarySig)) return false;

  const trustedText = trusted.slice('trusted comment: '.length);
  if (version !== undefined && !trustedText.split('\t').includes(`version:${version}`)) return false;
  const globalSig = Buffer.from(globalLine.trim(), 'base64');
  if (globalSig.length !== 64) return false;
  return verify(null, Buffer.concat([primarySig, Buffer.from(trustedText, 'utf8')]), key, globalSig);
}

// ---------------------------------------------------------------------------
// Manifest serialization, validation & tarball cryptographic verification
// ---------------------------------------------------------------------------

/** Canonical UTF-8 bytes signed by the offline Minisign key (`bridge/releases/<version>/manifest.json`). */
export function canonicalBridgeManifestBytes(payload: BridgeUpdateManifestPayload): Buffer {
  const ordered: Record<string, unknown> = {};
  for (const key of MANIFEST_PAYLOAD_KEYS) {
    const value = payload[key];
    if (value !== undefined) ordered[key] = value;
  }
  return Buffer.from(`${JSON.stringify(ordered)}\n`, 'utf8');
}

function assertAllowedUpdateUrl(rawUrl: string, options: { expectedOrigin?: string; allowLoopbackHttp?: boolean; label: string }): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); }
  catch { throw new Error(`${options.label} is not a valid URL.`); }
  if (parsed.username || parsed.password) throw new Error(`${options.label} may not include credentials.`);
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(options.allowLoopbackHttp && parsed.protocol === 'http:' && loopback)) {
    throw new Error(`${options.label} must use HTTPS.`);
  }
  if (options.expectedOrigin && parsed.origin !== options.expectedOrigin) {
    throw new Error(`${options.label} origin (${parsed.origin}) does not match expected update origin (${options.expectedOrigin}).`);
  }
  return parsed;
}

/**
 * Strictly validates a bridge update manifest object AND cryptographically verifies its Minisign Ed25519 signature
 * against the pinned public key, bound to `version:<manifest.version>`.
 */
export function verifyBridgeManifest(
  raw: unknown,
  options: { pubkey?: string; manifestUrl?: string; allowLoopbackHttp?: boolean } = {},
): BridgeUpdateManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Bridge update manifest must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) throw new Error(`Bridge update manifest contains unexpected field: ${key}`);
  }
  if (obj.kind !== BRIDGE_MANIFEST_KIND) throw new Error('Bridge update manifest has invalid kind.');
  if (obj.schema !== BRIDGE_MANIFEST_SCHEMA) throw new Error('Bridge update manifest has unsupported schema version.');
  if (!isVersion(obj.version)) throw new Error('Bridge update manifest has no valid semver version.');
  if (typeof obj.pub_date !== 'string' || !obj.pub_date.trim() || Number.isNaN(Date.parse(obj.pub_date))) {
    throw new Error('Bridge update manifest has invalid pub_date.');
  }
  const manifestUrl = options.manifestUrl ?? BRIDGE_UPDATE_MANIFEST_URL;
  const manifestOrigin = assertAllowedUpdateUrl(manifestUrl, { allowLoopbackHttp: options.allowLoopbackHttp, label: 'Manifest URL' }).origin;
  if (typeof obj.url !== 'string') throw new Error('Bridge update manifest has no tarball url.');
  assertAllowedUpdateUrl(obj.url, { expectedOrigin: manifestOrigin, allowLoopbackHttp: options.allowLoopbackHttp, label: 'Tarball URL' });
  if (typeof obj.sha256 !== 'string' || !SHA256_HEX.test(obj.sha256)) {
    throw new Error('Bridge update manifest sha256 must be 64 lowercase hex digits.');
  }
  if (typeof obj.sha512 !== 'string' || !SHA512_HEX.test(obj.sha512)) {
    throw new Error('Bridge update manifest sha512 must be 128 lowercase hex digits.');
  }
  if (obj.minBunVersion !== undefined && !isVersion(obj.minBunVersion)) {
    throw new Error('Bridge update manifest minBunVersion is not a valid semver version.');
  }
  if (obj.checksumsUrl !== undefined) {
    if (typeof obj.checksumsUrl !== 'string') throw new Error('Bridge update manifest checksumsUrl must be a string.');
    assertAllowedUpdateUrl(obj.checksumsUrl, { expectedOrigin: manifestOrigin, allowLoopbackHttp: options.allowLoopbackHttp, label: 'Checksums URL' });
  }
  if (obj.notes !== undefined) {
    if (typeof obj.notes !== 'string' || obj.notes.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(obj.notes)) {
      throw new Error('Bridge update manifest notes must be plain text (max 2000 characters).');
    }
  }
  if (obj.tarballSignature !== undefined && (typeof obj.tarballSignature !== 'string' || !obj.tarballSignature.trim())) {
    throw new Error('Bridge update manifest tarballSignature must be a non-empty string.');
  }
  if (typeof obj.signature !== 'string' || !obj.signature.trim()) {
    throw new Error('Bridge update manifest is missing its Minisign signature.');
  }

  const payload: BridgeUpdateManifestPayload = {
    kind: BRIDGE_MANIFEST_KIND,
    schema: BRIDGE_MANIFEST_SCHEMA,
    version: obj.version,
    pub_date: obj.pub_date,
    url: obj.url,
    sha256: obj.sha256,
    sha512: obj.sha512,
    ...(obj.minBunVersion !== undefined ? { minBunVersion: obj.minBunVersion } : {}),
    ...(obj.checksumsUrl !== undefined ? { checksumsUrl: obj.checksumsUrl } : {}),
    ...(obj.notes !== undefined ? { notes: obj.notes } : {}),
    ...(obj.tarballSignature !== undefined ? { tarballSignature: obj.tarballSignature.trim() } : {}),
  };

  const pubkey = options.pubkey ?? BRIDGE_UPDATE_PUBKEY;
  const canonical = canonicalBridgeManifestBytes(payload);
  if (!verifyMinisignSignature(canonical, obj.signature, pubkey, payload.version)) {
    throw Object.assign(new Error(`Bridge update manifest Minisign signature verification failed for version ${payload.version}.`), {
      autoUpdateStage: 'verify-signature' as AutoUpdateFailureStage,
    });
  }
  return { ...payload, signature: obj.signature.trim() };
}

function digestEqualsHex(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex, 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Verifies the downloaded tarball bytes against BOTH `manifest.sha256` and `manifest.sha512` (using constant-time
 * comparisons), and if `manifest.tarballSignature` is present, also verifies its Minisign Ed25519 signature bound to
 * `manifest.version`.
 */
export function verifyBridgeTarball(
  tarballBytes: Uint8Array | Buffer,
  manifest: BridgeUpdateManifest,
  pubkey = BRIDGE_UPDATE_PUBKEY,
): { sha256: string; sha512: string } {
  const buf = Buffer.isBuffer(tarballBytes) ? tarballBytes : Buffer.from(tarballBytes.buffer, tarballBytes.byteOffset, tarballBytes.byteLength);
  if (buf.length === 0) throw new Error('Downloaded bridge tarball is empty.');
  if (buf.length > MAX_TARBALL_BYTES) throw new Error(`Downloaded bridge tarball exceeds ${MAX_TARBALL_BYTES} byte limit.`);
  const actualSha256 = createHash('sha256').update(buf).digest('hex');
  if (!digestEqualsHex(actualSha256, manifest.sha256)) {
    throw Object.assign(new Error(`Tarball SHA-256 mismatch for version ${manifest.version}.`), {
      autoUpdateStage: 'verify-hash' as AutoUpdateFailureStage,
    });
  }
  const actualSha512 = createHash('sha512').update(buf).digest('hex');
  if (!digestEqualsHex(actualSha512, manifest.sha512)) {
    throw Object.assign(new Error(`Tarball SHA-512 mismatch for version ${manifest.version}.`), {
      autoUpdateStage: 'verify-hash' as AutoUpdateFailureStage,
    });
  }
  if (manifest.tarballSignature !== undefined && !verifyMinisignSignature(buf, manifest.tarballSignature, pubkey, manifest.version)) {
    throw Object.assign(new Error(`Tarball Minisign signature verification failed for version ${manifest.version}.`), {
      autoUpdateStage: 'verify-signature' as AutoUpdateFailureStage,
    });
  }
  return { sha256: actualSha256, sha512: actualSha512 };
}

// ---------------------------------------------------------------------------
// Pure-TS hardened POSIX USTAR / PAX tar.gz reader & writer + bundle validator
// ---------------------------------------------------------------------------

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul >= 0 ? nul : len).toString('utf8');
}

function readTarOctal(buf: Buffer, start: number, len: number): number {
  // Support GNU base-256 big-endian sizes (high bit set on first byte) as well as standard ASCII octal.
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < len; i++) val = val * 256 + buf[start + i];
    return val;
  }
  const raw = readTarString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid octal field in tar header: ${raw}`);
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(block: Buffer): boolean {
  const recorded = readTarOctal(block, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  return recorded === unsignedSum || recorded === signedSum;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number.parseInt(data.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > data.length) {
      throw new Error('Malformed PAX extended header in tar archive.');
    }
    const record = data.subarray(space + 1, offset + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += len;
  }
  return out;
}

function sanitizeTarEntryPath(raw: string): string {
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`Unsafe tar entry path: ${raw}`);
  }
  // Strip benign leading `./` segments npm/tar emit.
  let cleaned = raw;
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  while (cleaned.endsWith('/')) cleaned = cleaned.slice(0, -1);
  if (!cleaned) return '';
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Tar archive contains an absolute path: ${raw}`);
  }
  const parts = cleaned.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Tar archive contains invalid path segment: ${raw}`);
  }
  return parts.join('/');
}

/**
 * Safely extracts a `.tar.gz` / `.tgz` archive in memory: rejects zip bombs, corrupt tar checksums, symlinks,
 * hardlinks, device nodes, path traversal, duplicate paths, and excessive file counts.
 */
export function extractTarGz(
  tarballBytes: Uint8Array | Buffer,
  options: { maxUnpackedBytes?: number; maxFiles?: number } = {},
): Map<string, Buffer> {
  const maxUnpacked = options.maxUnpackedBytes ?? MAX_UNPACKED_BYTES;
  const maxFiles = options.maxFiles ?? MAX_TAR_FILES;
  let tar: Buffer;
  try {
    tar = gunzipSync(tarballBytes, { maxOutputLength: maxUnpacked });
  } catch (error) {
    throw new Error(`Failed to decompress bridge tarball: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (tar.length === 0 || tar.length % 512 !== 0) {
    throw new Error('Corrupt bridge tar archive: size is not a multiple of 512 bytes.');
  }

  const files = new Map<string, Buffer>();
  let offset = 0;
  let totalFileBytes = 0;
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | undefined;
  let nextLongName: string | undefined;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) break;
    if (!verifyTarChecksum(header)) throw new Error('Corrupt bridge tar archive: header checksum mismatch.');

    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = readTarOctal(header, 124, 12);
    const prefix = readTarString(header, 345, 155);
    const nameField = readTarString(header, 0, 100);
    let rawPath = prefix ? `${prefix}/${nameField}` : nameField;

    if (nextPax?.size !== undefined) {
      const parsedSize = Number(nextPax.size);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) throw new Error('Invalid PAX file size in tar archive.');
      size = parsedSize;
    }
    if (nextPax?.path !== undefined) rawPath = nextPax.path;
    else if (nextLongName !== undefined) rawPath = nextLongName;
    else if (globalPax.path !== undefined && !rawPath) rawPath = globalPax.path;

    const paddedSize = Math.ceil(size / 512) * 512;
    if (size < 0 || offset + paddedSize > tar.length) {
      throw new Error('Corrupt bridge tar archive: truncated entry payload.');
    }
    const body = tar.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeFlag === 'x') {
      nextPax = parsePaxRecords(body);
      continue;
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(body) };
      continue;
    }
    if (typeFlag === 'L') {
      const nul = body.indexOf(0);
      nextLongName = body.subarray(0, nul >= 0 ? nul : body.length).toString('utf8');
      continue;
    }
    nextPax = undefined;
    nextLongName = undefined;

    if (typeFlag === '5') {
      // Directory entry: still validate path safety, ignore empty root `.`.
      sanitizeTarEntryPath(rawPath);
      continue;
    }
    if (typeFlag !== '0') {
      throw new Error(`Bridge tar archive contains disallowed entry type '${typeFlag}' at ${rawPath}.`);
    }

    const cleanPath = sanitizeTarEntryPath(rawPath);
    if (!cleanPath) throw new Error('Bridge tar archive contains an unnamed file entry.');
    if (files.has(cleanPath)) throw new Error(`Bridge tar archive contains duplicate entry: ${cleanPath}`);
    if (files.size + 1 > maxFiles) throw new Error(`Bridge tar archive exceeds maximum file count (${maxFiles}).`);
    totalFileBytes += size;
    if (totalFileBytes > maxUnpacked) throw new Error(`Bridge tar archive exceeds unpacked size limit (${maxUnpacked} bytes).`);
    files.set(cleanPath, Buffer.from(body));
  }

  return files;
}

function writeTarHeader(name: string, size: number, typeFlag: string, mode: number): Buffer {
  const header = Buffer.alloc(512, 0);
  let namePart = name;
  let prefixPart = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const dir = posix.dirname(name);
    const base = posix.basename(name);
    if (dir !== '.' && Buffer.byteLength(dir, 'utf8') <= 155 && Buffer.byteLength(base, 'utf8') <= 100) {
      prefixPart = dir;
      namePart = base;
    } else {
      namePart = name.slice(0, 100);
    }
  }
  header.write(namePart, 0, 100, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefixPart) header.write(prefixPart, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, 'utf8') + 1;
  while (String(len).length + Buffer.byteLength(body, 'utf8') !== len) {
    len = String(len).length + Buffer.byteLength(body, 'utf8');
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

/**
 * Deterministically creates a POSIX USTAR/PAX `.tar.gz` archive from relative POSIX paths -> content.
 * Used by release tooling (`scripts/bridge-update-publish.ts`) and tests with zero external binary dependencies.
 */
export function createTarGz(entries: ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>): Buffer {
  const list = entries instanceof Map
    ? [...entries.entries()]
    : Object.entries(entries);
  list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const chunks: Buffer[] = [];
  for (const [rawPath, content] of list) {
    const cleanPath = sanitizeTarEntryPath(rawPath);
    if (!cleanPath) throw new Error(`Invalid tar path: ${rawPath}`);
    const data = typeof content === 'string'
      ? Buffer.from(content, 'utf8')
      : Buffer.isBuffer(content)
        ? content
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    if (Buffer.byteLength(cleanPath, 'utf8') > 100) {
      const paxData = paxRecord('path', cleanPath);
      chunks.push(writeTarHeader(`PaxHeaders/${posix.basename(cleanPath).slice(0, 80)}`, paxData.length, 'x', 0o644));
      chunks.push(paxData);
      const paxPad = (512 - (paxData.length % 512)) % 512;
      if (paxPad) chunks.push(Buffer.alloc(paxPad, 0));
    }
    const mode = cleanPath.endsWith('bin/meshrooms.js') ? 0o755 : 0o644;
    chunks.push(writeTarHeader(cleanPath, data.length, '0', mode));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

export type ValidatedBridgeTarball = {
  files: Map<string, Buffer>;
  bundle: Buffer;
  listen?: Buffer;
  uiFiles: Map<string, Buffer>;
  uiManifest?: UiManifest;
};

/**
 * Extracts a `.tgz` / `.tar.gz` bridge package and verifies structural & bundle integrity for `expectedVersion`:
 * - `package/package.json` exists, is valid JSON, names `@wormdb/meshrooms`, and matches `expectedVersion`
 * - `package/bin/meshrooms.js` exists, is non-empty UTF-8 JS without NUL bytes
 * - any `package/ui/*` files conform strictly to `local-ui.ts`'s `UI_FILE` rules and include `index.html`.
 */
export function validateBridgeTarball(tarballBytes: Uint8Array | Buffer, expectedVersion: string): ValidatedBridgeTarball {
  const files = extractTarGz(tarballBytes);
  const pkgBytes = files.get('package/package.json');
  if (!pkgBytes) throw new Error('Bridge tarball is missing package/package.json.');
  let pkg: { name?: unknown; version?: unknown };
  try { pkg = JSON.parse(pkgBytes.toString('utf8')); }
  catch { throw new Error('Bridge tarball package/package.json is not valid JSON.'); }
  if (pkg?.name !== '@wormdb/meshrooms') {
    throw new Error(`Bridge tarball package name must be @wormdb/meshrooms (got ${String(pkg?.name)}).`);
  }
  if (pkg?.version !== expectedVersion) {
    throw new Error(`Bridge tarball package.json version (${String(pkg?.version)}) does not match manifest version (${expectedVersion}).`);
  }

  const bundle = files.get('package/bin/meshrooms.js');
  if (!bundle || bundle.length === 0) throw new Error('Bridge tarball is missing package/bin/meshrooms.js.');
  if (bundle.includes(0)) throw new Error('Bridge bundle package/bin/meshrooms.js contains NUL bytes.');

  const listen = files.get('package/bin/meshrooms.listen.js');
  if (listen && listen.includes(0)) throw new Error('Bridge listen client contains NUL bytes.');

  const uiFiles = new Map<string, Buffer>();
  for (const [path, bytes] of files) {
    if (!path.startsWith('package/ui/')) continue;
    const rel = path.slice('package/ui/'.length);
    if (!UI_FILE.test(rel) || rel.endsWith('.map')) {
      throw new Error(`Bridge tarball contains disallowed UI file: ${rel}`);
    }
    uiFiles.set(rel, bytes);
  }
  let uiManifest: UiManifest | undefined;
  if (uiFiles.size > 0) {
    if (!uiFiles.has('index.html')) throw new Error('Bridge tarball ui/ directory is missing index.html.');
    uiManifest = {};
    for (const [rel, bytes] of [...uiFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      uiManifest[rel] = createHash('sha256').update(bytes).digest('hex');
    }
  }
  return { files, bundle, ...(listen ? { listen } : {}), uiFiles, ...(uiManifest ? { uiManifest } : {}) };
}

// ---------------------------------------------------------------------------
// Policy tiers & semver eligibility
// ---------------------------------------------------------------------------

export function isAutoUpdatePolicy(value: unknown): value is AutoUpdatePolicy {
  return typeof value === 'string' && (AUTO_UPDATE_POLICIES as readonly string[]).includes(value);
}

export function parseSemverParts(version: string): { major: number; minor: number; patch: number; prerelease?: string } | undefined {
  const match = SEMVER_PARTS.exec(version);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

/**
 * Whether moving from `running` to `target` is permitted under `policy`.
 * - `'off'`: never.
 * - Downgrades and equal versions: never.
 * - `'patch'`: same `major.minor` stable patch bumps only (`0.3.0` -> `0.3.1`, no prerelease on either side).
 * - `'beta'`: same `major.minor` patch or prerelease bumps (`0.3.0-beta.1` -> `0.3.0-beta.2` or `0.3.0`, or `0.3.0` -> `0.3.1`).
 * - `'any'`: any strictly newer semver version.
 */
export function autoUpdateAllowed(running: string, target: string, policy: AutoUpdatePolicy): boolean {
  if (policy === 'off') return false;
  if (!isVersion(running) || !isVersion(target)) return false;
  if (compareVersions(target, running) <= 0) return false;
  if (policy === 'any') return true;
  const r = parseSemverParts(running), t = parseSemverParts(target);
  if (!r || !t) return false;
  if (r.major !== t.major || r.minor !== t.minor) return false;
  if (policy === 'patch') return !r.prerelease && !t.prerelease;
  return true;
}

// ---------------------------------------------------------------------------
// Standalone vs desktop-managed scope check
// ---------------------------------------------------------------------------

function foldPath(path: string, platform = process.platform): string {
  const normalized = resolve(path);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function realFoldPath(path: string, platform = process.platform): string {
  let target = resolve(path);
  try { target = realpathSync(target); }
  catch {
    // Resolve the deepest existing ancestor so symlinks higher up are still caught.
    let ancestor = dirname(target);
    const tail: string[] = [target.slice(ancestor.length).replace(/^[\\/]+/, '')];
    while (ancestor !== dirname(ancestor) && !existsSync(ancestor)) {
      const parent = dirname(ancestor);
      tail.unshift(ancestor.slice(parent.length).replace(/^[\\/]+/, ''));
      ancestor = parent;
    }
    try { target = join(realpathSync(ancestor), ...tail); } catch { /* Keep resolved path. */ }
  }
  return platform === 'win32' ? target.toLowerCase() : target;
}

function isSameOrInside(inner: string, outer: string, platform = process.platform): boolean {
  const check = (a: string, b: string) => {
    const slash = platform === 'win32' ? '\\' : sep;
    return a === b || a.startsWith(b.endsWith(slash) ? b : b + slash) || a.startsWith(b.endsWith('/') ? b : `${b}/`);
  };
  return check(foldPath(inner, platform), foldPath(outer, platform))
    || check(realFoldPath(inner, platform), realFoldPath(outer, platform));
}

/**
 * Determines whether this daemon is a standalone `~/.meshrooms/bin` npm-installed bridge eligible for auto-update.
 * Desktop-managed (`--approvals` / `crashRestart: 'app'`), desktop-bundled (`~/.meshrooms/app/bridge/...`),
 * desktop-versioned (`*.desktop.<n>`), and source checkouts are refused so auto-update never fights the Tauri updater.
 */
export function checkStandaloneEligibility(input: {
  approvals?: boolean;
  crashRestart?: string;
  runningVersion?: string;
  desktopBridgeBuild?: boolean;
  scriptPath?: string;
  bundlePath?: string;
  binDir?: string;
  home?: string;
  platform?: NodeJS.Platform;
}): StandaloneEligibility {
  const platform = input.platform ?? process.platform;
  const home = input.home ?? homedir();
  const targetBinDir = resolve(input.binDir ?? binDir({}, home));

  if (input.approvals || input.crashRestart === 'app') {
    return {
      eligible: false,
      reason: 'desktop-approvals',
      detail: 'Desktop-managed daemon (--approvals): auto-update is handled by the Meshrooms desktop app updater.',
    };
  }
  if (input.desktopBridgeBuild || (input.runningVersion && /\.desktop\.\d+$/i.test(input.runningVersion))) {
    return {
      eligible: false,
      reason: 'desktop-version',
      detail: 'Desktop-bundled bridge build: auto-update is handled by the Meshrooms desktop app updater.',
    };
  }

  const desktopBridgeRoot = join(home, '.meshrooms', 'app', 'bridge');
  const candidatePaths = [input.bundlePath, input.scriptPath].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const p of candidatePaths) {
    const normalized = p.replaceAll('\\', '/').toLowerCase();
    if (isSameOrInside(p, desktopBridgeRoot, platform) || normalized.includes('/.meshrooms/app/bridge/')) {
      return {
        eligible: false,
        reason: 'desktop-bundled',
        detail: 'Running from the desktop app bridge folder (~/.meshrooms/app/bridge): managed by the Meshrooms desktop app updater.',
      };
    }
  }

  const execScript = input.bundlePath ?? (input.scriptPath && /\.[cm]?js$/i.test(input.scriptPath) ? input.scriptPath : undefined);
  if (!execScript) {
    return {
      eligible: false,
      reason: 'source-checkout',
      detail: 'Running from a source checkout rather than an installed standalone bridge bundle.',
    };
  }
  if (!isSameOrInside(execScript, targetBinDir, platform)) {
    return {
      eligible: false,
      reason: 'non-standalone-path',
      detail: `Bridge script (${execScript}) is outside standalone bin folder (${targetBinDir}); skipping auto-update.`,
    };
  }
  return { eligible: true, binDir: targetBinDir };
}

// ---------------------------------------------------------------------------
// Daemon-owned config & state (<daemonDir>/auto-update.json & auto-update-state.json)
// ---------------------------------------------------------------------------

/**
 * Verifies that `dir` is a daemon-owned directory strictly outside every room folder and wake-writable directory.
 * Throws if `dir` points inside any room folder, `browser-agents/`, or wake-writable folder (even via symlinks).
 */
export function assertSafeAutoUpdateDir(dir: string, roomDirs: readonly string[] = [], platform = process.platform): string {
  if (!dir || !isAbsolute(resolve(dir))) throw new Error('Auto-update directory must be a valid path.');
  const realDir = realFoldPath(dir, platform);
  const slashNorm = realDir.replaceAll('\\', '/').replace(/\/+$/, '');
  if (/(?:^|\/)browser-agents(?:\/|$)/i.test(slashNorm) || /(?:^|\/)wake$/i.test(slashNorm)) {
    throw new Error(`Refusing auto-update config inside room/wake directory: ${dir}`);
  }
  for (const roomDir of roomDirs) {
    const realRoom = realFoldPath(roomDir, platform);
    if (isSameOrInside(realDir, realRoom, platform)) {
      throw new Error(`Refusing auto-update config inside room directory: ${roomDir}`);
    }
    for (const sub of WAKE_WRITABLE) {
      const realSub = realFoldPath(join(roomDir, sub), platform);
      if (isSameOrInside(realDir, realSub, platform)) {
        throw new Error(`Refusing auto-update config inside wake-writable directory: ${join(roomDir, sub)}`);
      }
    }
  }
  return resolve(dir);
}

function readPrivateJsonFile(filePath: string, platform = process.platform, uid = process.getuid?.()): { data?: Record<string, unknown>; problem?: string } {
  let fd: number | undefined;
  try {
    // Check lstat first because Windows does not support O_NOFOLLOW on openSync.
    const linkInfo = lstatSync(filePath, { throwIfNoEntry: false });
    if (!linkInfo) return {};
    if (linkInfo.isSymbolicLink()) return { problem: 'config path is a symlink' };
    if (!linkInfo.isFile()) return { problem: 'config path is not a regular file' };

    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: 'config path is not a regular file' };
    if (platform !== 'win32' && (stat.ino !== linkInfo.ino || stat.dev !== linkInfo.dev)) {
      return { problem: 'config path changed while opening' };
    }
    if (platform !== 'win32' && uid !== undefined) {
      if (stat.uid !== uid) return { problem: 'config file is owned by another user' };
      if ((stat.mode & 0o022) !== 0) return { problem: 'config file is writable by group or others' };
    }
    if (stat.size > MAX_CONFIG_BYTES) return { problem: 'config file is unexpectedly large' };
    const buf = Buffer.alloc(stat.size);
    let got = 0;
    while (got < stat.size) {
      const n = readSync(fd, buf, got, stat.size - got, got);
      if (n <= 0) break;
      got += n;
    }
    const parsed = JSON.parse(buf.subarray(0, got).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { problem: 'config file is not a JSON object' };
    return { data: parsed as Record<string, unknown> };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT') return {};
    if (code === 'ELOOP') return { problem: 'config path is a symlink' };
    return { problem: error instanceof Error ? error.message : String(error) };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* Already closed. */ }
  }
}

function writePrivateAtomicJson(filePath: string, payload: unknown, platform = process.platform) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error(`Refusing to overwrite non-regular file at ${filePath}.`);
  }
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (platform !== 'win32') {
    try { chmodSync(tmp, 0o600); } catch { /* Best effort. */ }
  }
  try {
    whileBusy(() => renameSync(tmp, filePath), 2_000, platform);
  } catch (error) {
    try { whileBusy(() => rmSync(tmp, { force: true }), 500, platform); } catch { /* Preserve rename error. */ }
    throw error;
  }
}

/**
 * Reads the daemon-owned auto-update policy from `<dir>/auto-update.json`.
 * Always fails closed to `'off'` if missing, unsafe path, symlinked, world/group-writable, or malformed.
 */
export function readAutoUpdateConfig(
  dir = daemonDir(),
  options: { roomDirs?: readonly string[]; platform?: NodeJS.Platform; uid?: number } = {},
): AutoUpdateConfigRecord & { problem?: string } {
  const platform = options.platform ?? process.platform;
  try {
    assertSafeAutoUpdateDir(dir, options.roomDirs, platform);
  } catch (error) {
    return { policy: 'off', problem: error instanceof Error ? error.message : String(error) };
  }
  const path = join(dir, AUTO_UPDATE_CONFIG);
  const { data, problem } = readPrivateJsonFile(path, platform, options.uid);
  if (problem) return { policy: 'off', problem };
  if (!data) return { policy: 'off' };
  if (!isAutoUpdatePolicy(data.policy)) return { policy: 'off', problem: 'invalid auto-update policy value' };
  return {
    policy: data.policy,
    ...(typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? { updatedAt: data.updatedAt } : {}),
  };
}

/**
 * Persists the operator-selected auto-update policy into `<dir>/auto-update.json` (`0o600` perms).
 * Refuses execution inside any wake process or inside any room/wake directory.
 */
export function writeAutoUpdatePolicy(
  dir: string,
  policy: AutoUpdatePolicy,
  options: { inWake?: boolean; env?: Record<string, string | undefined>; roomDirs?: readonly string[]; now?: () => number; platform?: NodeJS.Platform } = {},
): AutoUpdateConfigRecord {
  const env = options.env ?? process.env;
  if (options.inWake || env.MESHROOMS_WAKE_ROOM !== undefined) {
    throw Object.assign(new Error('Auto-update policy cannot be modified during a wake.'), { status: 403, code: 'WAKE_FORBIDDEN' });
  }
  if (!isAutoUpdatePolicy(policy)) {
    throw new Error(`Invalid auto-update policy '${String(policy)}'. Use one of: ${AUTO_UPDATE_POLICIES.join(', ')}.`);
  }
  const platform = options.platform ?? process.platform;
  const safeDir = assertSafeAutoUpdateDir(dir, options.roomDirs, platform);
  const record: AutoUpdateConfigRecord = { policy, updatedAt: (options.now ?? Date.now)() };
  writePrivateAtomicJson(join(safeDir, AUTO_UPDATE_CONFIG), record, platform);
  return record;
}

const VALID_OUTCOMES = new Set<string>(['updated', 'restarting', 'failed', 'rejected-downgrade', 'skipped-policy', 'up-to-date']);

export function readAutoUpdateState(dir = daemonDir(), options: { platform?: NodeJS.Platform; uid?: number } = {}): AutoUpdateStateRecord {
  const { data } = readPrivateJsonFile(join(dir, AUTO_UPDATE_STATE), options.platform ?? process.platform, options.uid);
  if (!data) return {};
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const lastOutcome = typeof data.lastOutcome === 'string' && VALID_OUTCOMES.has(data.lastOutcome) ? (data.lastOutcome as AutoUpdateOutcome) : undefined;
  return {
    ...(isVersion(data.lastAttemptedVersion) ? { lastAttemptedVersion: data.lastAttemptedVersion } : {}),
    ...(isVersion(data.lastTargetVersion) ? { lastTargetVersion: data.lastTargetVersion } : {}),
    ...(isVersion(data.lastAdvertisedVersion) ? { lastAdvertisedVersion: data.lastAdvertisedVersion } : {}),
    ...(isAutoUpdatePolicy(data.lastPolicy) ? { lastPolicy: data.lastPolicy } : {}),
    ...(lastOutcome ? { lastOutcome } : {}),
    ...(num(data.lastCheckedAt) !== undefined ? { lastCheckedAt: num(data.lastCheckedAt) } : {}),
    ...(num(data.lastUpdatedAt) !== undefined ? { lastUpdatedAt: num(data.lastUpdatedAt) } : {}),
    ...(str(data.lastError) ? { lastError: str(data.lastError)!.slice(0, 500) } : {}),
  };
}

export function writeAutoUpdateState(dir: string, state: AutoUpdateStateRecord, options: { roomDirs?: readonly string[]; platform?: NodeJS.Platform } = {}) {
  const platform = options.platform ?? process.platform;
  const safeDir = assertSafeAutoUpdateDir(dir, options.roomDirs, platform);
  writePrivateAtomicJson(join(safeDir, AUTO_UPDATE_STATE), state, platform);
}

const isoOrNull = (at: number | undefined): string | null =>
  typeof at === 'number' && Number.isFinite(at) ? new Date(at).toISOString() : null;

/**
 * Returns the structured `autoUpdate` status section for `daemon status` and `daemon auto-update`.
 */
export function readAutoUpdateStatus(
  dir = daemonDir(),
  options: {
    manifestUrl?: string;
    binDir?: string;
    home?: string;
    platform?: NodeJS.Platform;
    roomDirs?: readonly string[];
    daemon?: AutoUpdateDaemonInfo;
  } = {},
): AutoUpdateStatus {
  const config = readAutoUpdateConfig(dir, { roomDirs: options.roomDirs, platform: options.platform });
  const state = readAutoUpdateState(dir, { platform: options.platform });
  const inferredBundlePath = options.daemon && 'bundlePath' in options.daemon
    ? options.daemon.bundlePath
    : options.daemon?.script
      ? undefined
      : runningBundle();
  const eligibility = checkStandaloneEligibility({
    approvals: options.daemon?.approvals,
    crashRestart: options.daemon?.crashRestart,
    runningVersion: options.daemon?.version ?? BRIDGE_VERSION,
    desktopBridgeBuild: options.daemon?.desktopBridgeBuild ?? isDesktopBridgeBuild(),
    scriptPath: options.daemon?.script,
    bundlePath: inferredBundlePath,
    binDir: options.binDir,
    home: options.home,
    platform: options.platform,
  });
  return {
    policy: config.policy,
    eligible: eligibility.eligible,
    ...(!eligibility.eligible ? { ineligibleReason: eligibility.detail } : {}),
    manifestUrl: options.manifestUrl ?? BRIDGE_UPDATE_MANIFEST_URL,
    lastAttemptedVersion: state.lastAttemptedVersion ?? null,
    lastTargetVersion: state.lastTargetVersion ?? null,
    lastOutcome: state.lastOutcome ?? null,
    lastCheckedAt: isoOrNull(state.lastCheckedAt),
    lastUpdatedAt: isoOrNull(state.lastUpdatedAt),
    lastError: state.lastError ?? config.problem ?? null,
  };
}

export type AutoUpdateCliInput = {
  /** Positional argument: undefined or `'status'` to inspect; `'off' | 'patch' | 'beta' | 'any'` to set. */
  policy?: string;
  dir?: string;
  inWake?: boolean;
  env?: Record<string, string | undefined>;
  roomDirs?: readonly string[];
  binDir?: string;
  home?: string;
  manifestUrl?: string;
  now?: () => number;
  platform?: NodeJS.Platform;
  daemon?: AutoUpdateDaemonInfo;
};

/**
 * Clean CLI entrypoint for `meshrooms daemon auto-update [off|patch|beta|any|status]`, ready to be dispatched from
 * `server/agent-cli.ts` in one line.
 */
export function runAutoUpdateCli(input: AutoUpdateCliInput = {}): AutoUpdateStatus & { changed?: boolean; configPath: string; note?: string } {
  const dir = input.dir ?? daemonDir(input.env, input.home);
  const configPath = join(resolve(dir), AUTO_UPDATE_CONFIG);
  const statusOptions = {
    manifestUrl: input.manifestUrl,
    binDir: input.binDir,
    home: input.home,
    platform: input.platform,
    roomDirs: input.roomDirs,
    daemon: input.daemon,
  };

  if (input.policy === undefined || input.policy === 'status') {
    const status = readAutoUpdateStatus(dir, statusOptions);
    return {
      ...status,
      configPath,
      ...(!status.eligible ? { note: status.ineligibleReason } : {}),
    };
  }

  if (!isAutoUpdatePolicy(input.policy)) {
    throw new Error(`Use daemon auto-update ${AUTO_UPDATE_POLICIES.join('|')}, or daemon auto-update to inspect the current policy.`);
  }
  writeAutoUpdatePolicy(dir, input.policy, {
    inWake: input.inWake,
    env: input.env,
    roomDirs: input.roomDirs,
    now: input.now,
    platform: input.platform,
  });
  const status = readAutoUpdateStatus(dir, statusOptions);
  return {
    ...status,
    changed: true,
    configPath,
    note: !status.eligible
      ? `Saved policy '${status.policy}', but this daemon is not eligible for standalone auto-update (${status.ineligibleReason}).`
      : status.policy === 'off'
        ? 'Bridge auto-update is off. The daemon will not install new versions automatically.'
        : `Bridge auto-update policy set to '${status.policy}'. Standalone updates run only during idle windows with zero active wakes.`,
  };
}

// ---------------------------------------------------------------------------
// Room-advertised bridge version reading & Part-1 needs-owner failure requests
// ---------------------------------------------------------------------------

/** Safely reads `<roomDir>/live/bridge-current.json` (written by the room runner from /api/lobby/health). */
export function readRoomAdvertisedVersion(roomDir: string): { version: string; at: number } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(roomDir, 'live', BRIDGE_CURRENT_FILE), 'utf8')) as { current?: unknown; at?: unknown };
    if (!parsed || typeof parsed !== 'object' || !isVersion(parsed.current)) return undefined;
    const at = typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : 0;
    return { version: parsed.current, at };
  } catch {
    return undefined;
  }
}

/** Collects valid advertised versions across all supervised room folders. */
export function readAdvertisedVersions(roomDirs: readonly string[]): Array<{ roomDir: string; version: string; at: number }> {
  const out: Array<{ roomDir: string; version: string; at: number }> = [];
  for (const roomDir of roomDirs) {
    const seen = readRoomAdvertisedVersion(roomDir);
    if (seen) out.push({ roomDir, ...seen });
  }
  return out;
}

/**
 * Builds a Part-1 compatible `NeedsOwnerSignal` (`reason: 'update-bridge'`) with a link-free, hash-free, <=280-byte
 * summary that passes `needsOwnerProblem` cleanly.
 */
export function autoUpdateNeedsOwnerSignal(input: {
  runningVersion: string;
  targetVersion: string;
  stage: AutoUpdateFailureStage;
}): NeedsOwnerSignal {
  const { runningVersion, targetVersion, stage } = input;
  const reasonByStage: Record<AutoUpdateFailureStage, string> = {
    'fetch-manifest': 'could not fetch the signed update manifest',
    'verify-manifest': 'the update manifest failed validation',
    'verify-signature': 'Minisign Ed25519 signature verification failed',
    downgrade: 'the signed manifest offered an older version and downgrade was refused',
    'bun-too-old': 'the update requires a newer Bun runtime',
    'fetch-tarball': 'could not download the release package',
    'verify-hash': 'the downloaded package checksum did not match the signed manifest',
    'verify-bundle': 'the downloaded bridge package failed integrity verification',
    install: 'installing into the standalone bridge folder failed',
    restart: 'restarting the daemon onto the new version failed',
  };
  const raw = cleanNeedsOwnerSummary(
    `Bridge auto-update from ${runningVersion} to ${targetVersion} failed: ${reasonByStage[stage]}. `
    + `Previous version ${runningVersion} remains active; please update manually on this machine.`,
  );
  // Guarantee UTF-8 byte cap <= NEEDS_OWNER_SUMMARY_MAX_BYTES.
  let summary = raw;
  while (Buffer.byteLength(summary, 'utf8') > NEEDS_OWNER_SUMMARY_MAX_BYTES) {
    summary = summary.slice(0, -1).trimEnd();
  }
  const signal: NeedsOwnerSignal = { reason: 'update-bridge', summary };
  if (needsOwnerProblem(signal)) {
    return {
      reason: 'update-bridge',
      summary: 'Bridge auto-update failed and kept the running version active. Please update the bridge manually on this machine.',
    };
  }
  return signal;
}

/** Builds a Part-1 `OperatorRequestDraft` for a failed bridge auto-update, including the exact manual command. */
export function autoUpdateNeedsOwnerDraft(signal: NeedsOwnerSignal, requestId: string, targetVersion: string): OperatorRequestDraft {
  const command = isVersion(targetVersion) ? bridgeUpdateCommand(targetVersion) : 'bun x @wormdb/meshrooms@latest daemon restart';
  return {
    requestId,
    requestKind: 'approval',
    risk: 'normal',
    title: 'Bridge auto-update failed: manual update needed',
    summary: [
      signal.summary,
      `To update manually on this machine, run: ${command}`,
      'Answer Done once updated, or Dismiss.',
    ].join('\n'),
    options: [
      { id: 'done', label: 'Done', tone: 'primary' },
      { id: 'dismiss', label: 'Dismiss', tone: 'neutral' },
    ],
    ttlMs: NEEDS_OWNER_LIMITS.requestTtlMs,
  };
}

/**
 * Default Part-1 operator notification delivery: finds admitted agent rooms (preferring rooms that advertised the
 * newer version) and queues a private operator request via `askOperatorBrowser`, at most one per distinct operator.
 */
export async function emitAutoUpdateNeedsOwner(
  rooms: readonly RoomRef[],
  signal: NeedsOwnerSignal,
  options: { targetVersion: string; advertisedRooms?: ReadonlySet<string>; log?: (line: string) => void },
): Promise<{ emitted: number; requestIds: string[] }> {
  const ordered = [...rooms]
    .filter(room => !room.person)
    .sort((a, b) => Number(options.advertisedRooms?.has(b.dir) ?? false) - Number(options.advertisedRooms?.has(a.dir) ?? false));
  const notifiedOperators = new Set<string>();
  const requestIds: string[] = [];

  for (const room of ordered) {
    try {
      let origin: string | undefined;
      try {
        const roomMeta = JSON.parse(readFileSync(join(room.dir, 'room.json'), 'utf8')) as { origin?: unknown };
        if (typeof roomMeta?.origin === 'string' && roomMeta.origin.trim()) origin = roomMeta.origin.trim();
      } catch { /* No room.json. */ }
      if (!origin) continue;
      const agent = new BrowserAgent(room.home, origin, room.roomId, { mkdir: false });
      const view = agent.view();
      if (!view.memberId) continue;
      const self = agent.members().members.find(m => m.id === view.memberId);
      const operatorId = self?.operatorId;
      if (!operatorId || notifiedOperators.has(operatorId)) continue;
      const requestId = randomUUID();
      await askOperatorBrowser(agent, {
        requestId,
        wait: false,
        draft: autoUpdateNeedsOwnerDraft(signal, requestId, options.targetVersion),
      });
      notifiedOperators.add(operatorId);
      requestIds.push(requestId);
    } catch (error) {
      options.log?.(`auto-update needs-owner (${room.roomId}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { emitted: requestIds.length, requestIds };
}

// ---------------------------------------------------------------------------
// Bounded HTTPS fetching helpers
// ---------------------------------------------------------------------------

async function fetchBoundedBytes(
  url: string,
  options: { fetcher: FetchLike; maxBytes: number; timeoutMs: number; userAgent: string; accept: string },
): Promise<Buffer> {
  const response = await options.fetcher(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs),
    headers: {
      Accept: options.accept,
      'Cache-Control': 'no-cache',
      'User-Agent': options.userAgent,
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      throw new Error(`Response from ${url} exceeds ${options.maxBytes} byte limit.`);
    }
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > options.maxBytes) {
    throw new Error(`Response from ${url} exceeds ${options.maxBytes} byte limit.`);
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Safe execution engine (check -> verify -> idle gate -> install -> restart)
// ---------------------------------------------------------------------------

export type BridgeAutoUpdateRestartRequest = {
  /** Standalone bin directory where the verified bundle and launcher were installed. */
  binDir: string;
  /** Full path to the updated launcher (`<binDir>/meshrooms.js`) the successor daemon must execute. */
  launcher: string;
  /** Newly installed target semver version. */
  targetVersion: string;
  /** Human-readable restart reason recorded in daemon.json (`restarting`). */
  reason: string;
};

export type BridgeAutoUpdateRestartResult = {
  restarted: boolean;
  /** True when called from inside `runDaemon` and the clean self-restart has been scheduled for loop exit. */
  scheduled?: boolean;
  error?: string;
  reason?: string;
} & Record<string, unknown>;

/**
 * Clean in-process self-restart handler matching `runDaemon`'s existing `memoryCeiling` restart path:
 * NEVER calls `stopDaemon` on `process.pid` (which would deadlock waiting for `supervisor.tick()` to return).
 * Instead, verifies the daemon has a restart mechanism (`detached`, `launchd`, or `systemd`), records the updated
 * `launcher` path (`<binDir>/meshrooms.js`), and triggers `onSchedule` so `runDaemon`'s `finally` block cleanly tears
 * down listens/API/watchers/runners, releases `daemon.lock`, and spawns the updated launcher (or exits with
 * `RESTART_EXIT_CODE` under launchd/systemd). Unmanaged foreground daemons (`'none'`) refuse cleanly so they are
 * rolled back and surface a Part-1 `needs-owner` request instead of exiting without a successor.
 */
export function createSelfRestartHandler(options: {
  detached: boolean;
  crashRestart: 'launchd' | 'systemd' | 'app' | 'keeper' | 'none';
  onSchedule: (request: BridgeAutoUpdateRestartRequest) => void;
}): (request: BridgeAutoUpdateRestartRequest) => BridgeAutoUpdateRestartResult {
  return request => {
    if (!options.detached && options.crashRestart !== 'launchd' && options.crashRestart !== 'systemd') {
      return {
        restarted: false,
        reason: 'Daemon runs in the foreground without launchd, systemd, or detached supervisor; restart it manually.',
      };
    }
    options.onSchedule(request);
    return { restarted: true, scheduled: true, version: request.targetVersion };
  };
}

export type BridgeAutoUpdateDeps = {
  daemonDir: string;
  binDir: string;
  runningVersion?: string;
  bunVersion?: string;
  approvals?: boolean;
  crashRestart?: string;
  desktopBridgeBuild?: boolean;
  scriptPath?: string;
  bundlePath?: string;
  home?: string;
  platform?: NodeJS.Platform;
  manifestUrl?: string;
  pubkey?: string;
  allowLoopbackHttp?: boolean;
  minCheckIntervalMs?: number;
  now?: () => number;
  fetcher?: FetchLike;
  activeWakeDeps?: ActiveWakeDeps;
  hasActiveWakes?: (rooms: readonly RoomRef[]) => boolean;
  /**
   * Installs the extracted, verified bundle into `binDir`. Defaults to writing staged files into a private temporary
   * directory inside `binDir` and calling `installBridgeBundle`.
   */
  install?: (input: {
    version: string;
    binDir: string;
    tarball: ValidatedBridgeTarball;
    manifest: BridgeUpdateManifest;
  }) => Promise<void> | void;
  /**
   * Restarts (or schedules clean self-restart of) the running daemon onto `request.launcher` (`<binDir>/meshrooms.js`).
   * Returning `{ restarted: false }` or throwing triggers rollback of `binDir` + failure recording + `needs-owner`.
   */
  restart: (request: BridgeAutoUpdateRestartRequest) => Promise<BridgeAutoUpdateRestartResult> | BridgeAutoUpdateRestartResult;
  /** Emits the Part-1 `needs-owner` operator request on failure. */
  notifyNeedsOwner?: (input: {
    rooms: readonly RoomRef[];
    advertisedRooms: ReadonlySet<string>;
    signal: NeedsOwnerSignal;
    draft: OperatorRequestDraft;
    stage: AutoUpdateFailureStage;
    targetVersion: string;
    error: string;
  }) => Promise<unknown> | unknown;
  log?: (line: string) => void;
};

function defaultInstallTarball(input: { version: string; binDir: string; tarball: ValidatedBridgeTarball }): void {
  mkdirSync(input.binDir, { recursive: true, mode: 0o700 });
  const stage = join(input.binDir, `.auto-update-${input.version}-${process.pid}-${randomUUID()}`);
  try {
    const pkgDir = join(stage, 'package');
    const binStage = join(pkgDir, 'bin');
    mkdirSync(binStage, { recursive: true, mode: 0o700 });
    const bundlePath = join(binStage, 'meshrooms.js');
    writeFileSync(bundlePath, input.tarball.bundle, { mode: 0o755 });
    if (input.tarball.uiFiles.size > 0) {
      for (const [rel, bytes] of input.tarball.uiFiles) {
        const dest = join(pkgDir, 'ui', ...rel.split('/'));
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, bytes, { mode: 0o644 });
      }
    }
    installBridgeBundle(bundlePath, input.version, input.binDir, {
      ...(input.tarball.uiManifest ? { ui: input.tarball.uiManifest } : {}),
      ...(input.tarball.listen ? { listen: input.tarball.listen.toString('utf8') } : {}),
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Executes one guarded bridge auto-update check against supervised rooms.
 * Enforces standalone scope, daemon-owned policy, semver rules, once-per-version deduplication, zero active wakes
 * (checked before download AND re-checked immediately before install/restart), offline Minisign Ed25519 signature +
 * SHA-256 + SHA-512 + bundle integrity verification, rollback on restart failure, and Part-1 `needs-owner` emission.
 */
export async function runBridgeAutoUpdateCheck(
  rooms: readonly RoomRef[],
  deps: BridgeAutoUpdateDeps,
): Promise<AutoUpdateCheckResult> {
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  const runningVersion = deps.runningVersion ?? BRIDGE_VERSION;
  const bunVersion = deps.bunVersion ?? Bun.version;
  const manifestUrl = deps.manifestUrl ?? BRIDGE_UPDATE_MANIFEST_URL;
  const pubkey = deps.pubkey ?? BRIDGE_UPDATE_PUBKEY;
  const fetcher = deps.fetcher ?? fetch;
  const log = deps.log ?? (() => {});
  const platform = deps.platform ?? process.platform;
  const roomDirs = rooms.map(r => r.dir);

  // 1. Standalone ~/.meshrooms/bin scope check (skip desktop-managed / desktop-bundled / source checkouts).
  const eligibility = checkStandaloneEligibility({
    approvals: deps.approvals,
    crashRestart: deps.crashRestart,
    runningVersion,
    desktopBridgeBuild: deps.desktopBridgeBuild ?? isDesktopBridgeBuild(),
    scriptPath: deps.scriptPath,
    bundlePath: deps.bundlePath,
    binDir: deps.binDir,
    home: deps.home,
    platform,
  });
  if (!eligibility.eligible) {
    return { action: 'skipped', reason: 'ineligible', detail: eligibility.detail };
  }

  // 2. Read daemon-owned policy (<daemonDir>/auto-update.json), failing closed to 'off'.
  const config = readAutoUpdateConfig(deps.daemonDir, { roomDirs, platform });
  if (config.policy === 'off') {
    return { action: 'skipped', reason: 'policy-off', ...(config.problem ? { detail: config.problem } : {}) };
  }

  // 3. Compare running version vs room-advertised currentAgentVersion (BRIDGE_CURRENT_FILE).
  const advertisedList = readAdvertisedVersions(roomDirs);
  const newerAdvertised = advertisedList.filter(entry => compareVersions(entry.version, runningVersion) > 0);
  if (newerAdvertised.length === 0) {
    return { action: 'skipped', reason: 'up-to-date' };
  }
  const policyPermitted = newerAdvertised.filter(entry => autoUpdateAllowed(runningVersion, entry.version, config.policy));
  if (policyPermitted.length === 0) {
    const highest = newerAdvertised.reduce((best, next) => (compareVersions(next.version, best.version) > 0 ? next : best)).version;
    const prev = readAutoUpdateState(deps.daemonDir, { platform });
    if (prev.lastAdvertisedVersion !== highest || prev.lastOutcome !== 'skipped-policy' || prev.lastPolicy !== config.policy) {
      // Do not stamp lastCheckedAt here: no network fetch occurred, so widening policy later unlocks immediately.
      writeAutoUpdateState(deps.daemonDir, {
        ...prev,
        lastAdvertisedVersion: highest,
        lastPolicy: config.policy,
        lastOutcome: 'skipped-policy',
      }, { roomDirs, platform });
    }
    return { action: 'skipped', reason: 'policy-disallowed', advertisedVersion: highest };
  }
  const advertisedVersion = policyPermitted.reduce((best, next) => (compareVersions(next.version, best.version) > 0 ? next : best)).version;
  const advertisedRooms = new Set(policyPermitted.filter(e => e.version === advertisedVersion).map(e => e.roomDir));

  // 4. Dedup: attempt at most ONCE per advertised version (or newer), unless a prior check was only policy-skipped under a different policy.
  const state = readAutoUpdateState(deps.daemonDir, { platform });
  const policyWidenedAfterSkip = state.lastOutcome === 'skipped-policy' && state.lastPolicy !== undefined && state.lastPolicy !== config.policy;
  if (
    !policyWidenedAfterSkip
    && state.lastAttemptedVersion
    && (state.lastAttemptedVersion === advertisedVersion || compareVersions(state.lastAttemptedVersion, advertisedVersion) >= 0)
  ) {
    return { action: 'skipped', reason: 'already-attempted', advertisedVersion };
  }

  // 5. Idle window gate: zero wakes active across all hosted and unhosted watchers.
  const wakesActive = () => (deps.hasActiveWakes ? deps.hasActiveWakes(rooms) : hasActiveWakes(roomDirs, { now: nowFn, ...deps.activeWakeDeps }));
  if (wakesActive()) {
    return { action: 'deferred', reason: 'active-wake', advertisedVersion };
  }

  // 6. Rate-limit network checks across ticks (bypassed when operator widened policy after a policy skip).
  const minInterval = deps.minCheckIntervalMs ?? AUTO_UPDATE_MIN_CHECK_INTERVAL_MS;
  if (!policyWidenedAfterSkip && minInterval > 0 && state.lastCheckedAt !== undefined && now - state.lastCheckedAt < minInterval) {
    return { action: 'deferred', reason: 'cooldown', advertisedVersion };
  }

  const recordAndFail = async (
    stage: AutoUpdateFailureStage,
    errorText: string,
    targetVersion?: string,
    outcome: AutoUpdateOutcome = 'failed',
  ): Promise<AutoUpdateCheckResult> => {
    const cleanError = errorText.slice(0, 500);
    const displayTarget = targetVersion ?? advertisedVersion;
    writeAutoUpdateState(deps.daemonDir, {
      ...state,
      lastAttemptedVersion: advertisedVersion,
      lastAdvertisedVersion: advertisedVersion,
      ...(targetVersion ? { lastTargetVersion: targetVersion } : {}),
      lastOutcome: outcome,
      lastCheckedAt: nowFn(),
      lastError: cleanError,
    }, { roomDirs, platform });
    log(`auto-update failed (${stage}) for ${displayTarget}: ${cleanError}`);

    const signal = autoUpdateNeedsOwnerSignal({ runningVersion, targetVersion: displayTarget, stage });
    const draft = autoUpdateNeedsOwnerDraft(signal, randomUUID(), displayTarget);
    let needsOwnerEmitted = false;
    try {
      if (deps.notifyNeedsOwner) {
        await deps.notifyNeedsOwner({ rooms, advertisedRooms, signal, draft, stage, targetVersion: displayTarget, error: cleanError });
        needsOwnerEmitted = true;
      } else {
        const sent = await emitAutoUpdateNeedsOwner(rooms, signal, { targetVersion: displayTarget, advertisedRooms, log });
        needsOwnerEmitted = sent.emitted > 0;
      }
    } catch (notifyErr) {
      log(`auto-update needs-owner notification failed: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`);
    }
    return { action: 'failed', stage, advertisedVersion, ...(targetVersion ? { targetVersion } : {}), error: cleanError, needsOwnerEmitted };
  };

  // 7. Fetch signed manifest from meshrooms.ai (or configured test URL).
  let manifestJson: unknown;
  try {
    assertAllowedUpdateUrl(manifestUrl, { allowLoopbackHttp: deps.allowLoopbackHttp, label: 'Manifest URL' });
    const rawBytes = await fetchBoundedBytes(manifestUrl, {
      fetcher,
      maxBytes: MAX_MANIFEST_BYTES,
      timeoutMs: AUTO_UPDATE_MANIFEST_TIMEOUT_MS,
      userAgent: `meshrooms/${runningVersion}`,
      accept: 'application/json',
    });
    manifestJson = JSON.parse(rawBytes.toString('utf8'));
  } catch (error) {
    return recordAndFail('fetch-manifest', error instanceof Error ? error.message : String(error));
  }

  // 8. Verify manifest schema + origin/HTTPS + Minisign Ed25519 signature.
  let manifest: BridgeUpdateManifest;
  try {
    manifest = verifyBridgeManifest(manifestJson, {
      pubkey,
      manifestUrl,
      allowLoopbackHttp: deps.allowLoopbackHttp,
    });
  } catch (error) {
    const stage = (error as { autoUpdateStage?: AutoUpdateFailureStage })?.autoUpdateStage ?? 'verify-manifest';
    return recordAndFail(stage, error instanceof Error ? error.message : String(error));
  }

  // 9. Enforce version monotonicity (reject downgrade), policy filter, and Bun minimum version on the signed manifest target.
  const versionOrder = compareVersions(manifest.version, runningVersion);
  if (versionOrder < 0) {
    return recordAndFail(
      'downgrade',
      `Signed manifest offers ${manifest.version}, which is older than running version ${runningVersion}; downgrade refused.`,
      manifest.version,
      'rejected-downgrade',
    );
  }
  if (versionOrder === 0) {
    writeAutoUpdateState(deps.daemonDir, {
      ...state,
      lastAttemptedVersion: advertisedVersion,
      lastAdvertisedVersion: advertisedVersion,
      lastTargetVersion: manifest.version,
      lastOutcome: 'up-to-date',
      lastCheckedAt: nowFn(),
      lastError: undefined,
    }, { roomDirs, platform });
    return { action: 'skipped', reason: 'up-to-date', advertisedVersion, targetVersion: manifest.version };
  }
  if (!autoUpdateAllowed(runningVersion, manifest.version, config.policy)) {
    writeAutoUpdateState(deps.daemonDir, {
      ...state,
      lastAttemptedVersion: advertisedVersion,
      lastAdvertisedVersion: advertisedVersion,
      lastPolicy: config.policy,
      lastTargetVersion: manifest.version,
      lastOutcome: 'skipped-policy',
      lastCheckedAt: nowFn(),
      lastError: undefined,
    }, { roomDirs, platform });
    return { action: 'skipped', reason: 'policy-disallowed', advertisedVersion, targetVersion: manifest.version };
  }
  if (manifest.minBunVersion && bunTooOld(bunVersion, manifest.minBunVersion)) {
    return recordAndFail(
      'bun-too-old',
      `Bridge ${manifest.version} requires Bun ${manifest.minBunVersion} or newer; this machine runs Bun ${bunVersion}.`,
      manifest.version,
    );
  }

  // 10. Download release tarball over HTTPS without redirects.
  let tarballBytes: Buffer;
  try {
    tarballBytes = await fetchBoundedBytes(manifest.url, {
      fetcher,
      maxBytes: MAX_TARBALL_BYTES,
      timeoutMs: AUTO_UPDATE_DOWNLOAD_TIMEOUT_MS,
      userAgent: `meshrooms/${runningVersion}`,
      accept: 'application/gzip, application/octet-stream',
    });
  } catch (error) {
    return recordAndFail('fetch-tarball', error instanceof Error ? error.message : String(error), manifest.version);
  }

  // 11. Verify SHA-256 + SHA-512 (and optional tarball Minisign signature).
  try {
    verifyBridgeTarball(tarballBytes, manifest, pubkey);
  } catch (error) {
    const stage = (error as { autoUpdateStage?: AutoUpdateFailureStage })?.autoUpdateStage ?? 'verify-hash';
    return recordAndFail(stage, error instanceof Error ? error.message : String(error), manifest.version);
  }

  // 12. Extract and verify bundle structural integrity.
  let validated: ValidatedBridgeTarball;
  try {
    validated = validateBridgeTarball(tarballBytes, manifest.version);
  } catch (error) {
    return recordAndFail('verify-bundle', error instanceof Error ? error.message : String(error), manifest.version);
  }

  // 13. Re-check idle window immediately before mutating binDir or restarting daemon (closes download-window TOCTOU).
  if (wakesActive()) {
    log(`auto-update deferred before install (${manifest.version}): a wake started while downloading`);
    return { action: 'deferred', reason: 'active-wake', advertisedVersion };
  }

  // 14. Snapshot current launcher/manifest, then install verified bundle into standalone binDir.
  const usedDefaultInstall = !deps.install;
  const snapshot = usedDefaultInstall ? snapshotBridgeInstall(eligibility.binDir) : undefined;
  try {
    if (deps.install) {
      await deps.install({ version: manifest.version, binDir: eligibility.binDir, tarball: validated, manifest });
    } else {
      defaultInstallTarball({ version: manifest.version, binDir: eligibility.binDir, tarball: validated });
    }
  } catch (error) {
    if (snapshot) try { restoreBridgeInstall(eligibility.binDir, snapshot); } catch { /* Best effort rollback. */ }
    return recordAndFail('install', error instanceof Error ? error.message : String(error), manifest.version);
  }

  // 15. Record attempt before restarting, then cleanly restart (or schedule clean self-restart of) the daemon.
  writeAutoUpdateState(deps.daemonDir, {
    ...state,
    lastAttemptedVersion: advertisedVersion,
    lastAdvertisedVersion: advertisedVersion,
    lastTargetVersion: manifest.version,
    lastOutcome: 'restarting',
    lastCheckedAt: nowFn(),
    lastError: undefined,
  }, { roomDirs, platform });

  const launcher = join(eligibility.binDir, LAUNCHER);
  const restartReason = `auto-update: ${runningVersion} -> ${manifest.version}`;
  try {
    const restarted = await deps.restart({
      binDir: eligibility.binDir,
      launcher,
      targetVersion: manifest.version,
      reason: restartReason,
    });
    if (!restarted || restarted.restarted !== true) {
      throw new Error(typeof restarted?.error === 'string'
        ? restarted.error
        : typeof restarted?.reason === 'string'
          ? restarted.reason
          : 'daemon restart did not complete');
    }
  } catch (error) {
    if (snapshot) try { restoreBridgeInstall(eligibility.binDir, snapshot); } catch { /* Best effort rollback. */ }
    return recordAndFail('restart', error instanceof Error ? error.message : String(error), manifest.version);
  }

  const finishedAt = nowFn();
  writeAutoUpdateState(deps.daemonDir, {
    ...state,
    lastAttemptedVersion: advertisedVersion,
    lastAdvertisedVersion: advertisedVersion,
    lastTargetVersion: manifest.version,
    lastOutcome: 'updated',
    lastCheckedAt: finishedAt,
    lastUpdatedAt: finishedAt,
    lastError: undefined,
  }, { roomDirs, platform });
  log(`auto-update installed and restarted daemon: ${runningVersion} -> ${manifest.version}`);
  return { action: 'updated', advertisedVersion, targetVersion: manifest.version };
}

/**
 * Stateful controller for `createSupervisor`'s `onIdleWindow` hook: serializes checks so overlapping ticks never run
 * concurrent downloads or restarts, and provides `onScheduledRestartFailed` so `runDaemon`'s post-teardown spawn path
 * can roll back `binDir`, record the failure, and emit Part-1 `needs-owner` if spawning the successor fails.
 */
export function createDaemonAutoUpdater(deps: BridgeAutoUpdateDeps) {
  let inFlight = false;
  let pendingRollback: {
    binDir: string;
    snapshot?: BridgeInstallSnapshot;
    advertisedVersion: string;
    targetVersion: string;
    rooms: readonly RoomRef[];
  } | undefined;

  return {
    async checkOnIdle(rooms: readonly RoomRef[]): Promise<AutoUpdateCheckResult> {
      if (inFlight) return { action: 'deferred', reason: 'in-flight' };
      inFlight = true;
      const preSnapshot = !deps.install ? snapshotBridgeInstall(deps.binDir) : undefined;
      try {
        const result = await runBridgeAutoUpdateCheck(rooms, deps);
        if (result.action === 'updated') {
          pendingRollback = {
            binDir: deps.binDir,
            snapshot: preSnapshot,
            advertisedVersion: result.advertisedVersion,
            targetVersion: result.targetVersion,
            rooms,
          };
        }
        return result;
      } finally {
        inFlight = false;
      }
    },
    /**
     * Called by `runDaemon` if spawning the successor daemon fails after a scheduled self-restart exited the loop:
     * rolls back `binDir` to the prior launcher/manifest, records the failure outcome, and emits Part-1 `needs-owner`.
     */
    async onScheduledRestartFailed(error: unknown): Promise<void> {
      const pending = pendingRollback;
      if (!pending) return;
      pendingRollback = undefined;
      const platform = deps.platform ?? process.platform;
      const runningVersion = deps.runningVersion ?? BRIDGE_VERSION;
      const roomDirs = pending.rooms.map(r => r.dir);
      const cleanError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      if (pending.snapshot) {
        try { restoreBridgeInstall(pending.binDir, pending.snapshot); } catch { /* Best effort rollback. */ }
      }
      const prev = readAutoUpdateState(deps.daemonDir, { platform });
      writeAutoUpdateState(deps.daemonDir, {
        ...prev,
        lastAttemptedVersion: pending.advertisedVersion,
        lastAdvertisedVersion: pending.advertisedVersion,
        lastTargetVersion: pending.targetVersion,
        lastOutcome: 'failed',
        lastCheckedAt: (deps.now ?? Date.now)(),
        lastError: cleanError,
      }, { roomDirs, platform });
      const signal = autoUpdateNeedsOwnerSignal({ runningVersion, targetVersion: pending.targetVersion, stage: 'restart' });
      const draft = autoUpdateNeedsOwnerDraft(signal, randomUUID(), pending.targetVersion);
      try {
        if (deps.notifyNeedsOwner) {
          await deps.notifyNeedsOwner({
            rooms: pending.rooms,
            advertisedRooms: new Set(roomDirs),
            signal,
            draft,
            stage: 'restart',
            targetVersion: pending.targetVersion,
            error: cleanError,
          });
        } else {
          await emitAutoUpdateNeedsOwner(pending.rooms, signal, { targetVersion: pending.targetVersion, log: deps.log });
        }
      } catch (notifyErr) {
        deps.log?.(`auto-update needs-owner notification failed: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`);
      }
    },
    status: () => readAutoUpdateStatus(deps.daemonDir, {
      manifestUrl: deps.manifestUrl,
      binDir: deps.binDir,
      home: deps.home,
      platform: deps.platform,
      daemon: {
        running: true,
        version: deps.runningVersion ?? BRIDGE_VERSION,
        approvals: deps.approvals,
        crashRestart: deps.crashRestart,
        script: deps.scriptPath,
        bundlePath: deps.bundlePath,
        desktopBridgeBuild: deps.desktopBridgeBuild,
      },
    }),
  };
}
