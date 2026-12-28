/**
 * Comprehensive unit and integration tests for Issue #354 Part 2:
 * opt-in policy-gated standalone bridge auto-update using offline Minisign Ed25519-signed manifests.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AUTO_UPDATE_CONFIG,
  AUTO_UPDATE_STATE,
  assertSafeAutoUpdateDir,
  autoUpdateAllowed,
  autoUpdateNeedsOwnerSignal,
  BRIDGE_MANIFEST_KIND,
  BRIDGE_MANIFEST_SCHEMA,
  BRIDGE_UPDATE_PUBKEY,
  canonicalBridgeManifestBytes,
  checkStandaloneEligibility,
  createDaemonAutoUpdater,
  createSelfRestartHandler,
  createTarGz,
  extractTarGz,
  parseMinisignPublicKey,
  readAutoUpdateConfig,
  readAutoUpdateState,
  readAutoUpdateStatus,
  runAutoUpdateCli,
  runBridgeAutoUpdateCheck,
  validateBridgeTarball,
  verifyBridgeManifest,
  verifyBridgeTarball,
  verifyMinisignSignature,
  writeAutoUpdatePolicy,
  type BridgeUpdateManifest,
  type BridgeUpdateManifestPayload,
} from './bridge-auto-update';
import { installBridgeBundle, LAUNCHER, listenClientFile, MANIFEST } from './agent-install';
import { hasActiveWakes, roomHasActiveWake, wakeReadDenies, WATCH_CONFIG, WATCH_STATE } from './agent-watch';
import { LIVE_LEASE } from './agent-live';
import { BRIDGE_CURRENT_FILE } from './browser-agent';
import { confinementPlan } from './wake-confinement';
import { needsOwnerProblem } from './wake-needs-owner';
import type { RoomRef } from './agent-daemon';

const ROOT = resolve(import.meta.dir, '..');
const scratchDirs: string[] = [];
const scratch = (prefix = 'mr-auto-update-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tauriKeyDir = mkdtempSync(join(tmpdir(), 'mr-au-tauri-'));
afterAll(() => rmSync(tauriKeyDir, { recursive: true, force: true }));

// Fast in-process Minisign Ed25519 keypair generator & signer (exact same wire format as minisign / Tauri signer).
type TestMinisignKeypair = { keyId: Buffer; privateKey: KeyObject; pubkeyB64: string };
function generateTestMinisignKeypair(): TestMinisignKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const keyId = randomBytes(8);
  const pubRaw = Buffer.concat([Buffer.from('Ed', 'latin1'), keyId, rawPub]);
  const keyIdHex = Buffer.from(keyId).reverse().toString('hex').toUpperCase();
  const pubText = `untrusted comment: minisign public key: ${keyIdHex}\n${pubRaw.toString('base64')}\n`;
  return { keyId, privateKey, pubkeyB64: Buffer.from(pubText, 'utf8').toString('base64') };
}

function signTestMinisign(
  data: Uint8Array | Buffer,
  kp: TestMinisignKeypair,
  options: { version?: string; algorithm?: 'ED' | 'Ed'; file?: string } = {},
): string {
  const alg = options.algorithm ?? 'ED';
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const toSign = alg === 'ED' ? createHash('blake2b512').update(payload).digest() : payload;
  const primarySig = cryptoSign(null, toSign, kp.privateKey);
  const sigBlock = Buffer.concat([Buffer.from(alg, 'latin1'), kp.keyId, primarySig]);
  const trustedParts = ['timestamp:1700000000', `file:${options.file ?? 'manifest.json'}`];
  if (options.version !== undefined) trustedParts.push(`version:${options.version}`);
  const trustedComment = trustedParts.join('\t');
  const globalSig = cryptoSign(null, Buffer.concat([primarySig, Buffer.from(trustedComment, 'utf8')]), kp.privateKey);
  const text = [
    'untrusted comment: signature from meshrooms test key',
    sigBlock.toString('base64'),
    `trusted comment: ${trustedComment}`,
    globalSig.toString('base64'),
    '',
  ].join('\n');
  return Buffer.from(text, 'utf8').toString('base64');
}

function buildBridgeTarball(version: string, options: { bundleText?: string; withUi?: boolean; pkgName?: string; pkgVersion?: string; listenText?: string } = {}): Buffer {
  const entries: Record<string, string> = {
    'package/package.json': JSON.stringify({
      name: options.pkgName ?? '@wormdb/meshrooms',
      version: options.pkgVersion ?? version,
      bin: { meshrooms: 'bin/meshrooms.js' },
    }),
    'package/bin/meshrooms.js': options.bundleText ?? `#!/usr/bin/env bun\nexport async function main() { return ${JSON.stringify(version)}; }\n`,
    'package/THIRD_PARTY_LICENSES.txt': 'MIT\n',
  };
  if (options.listenText !== undefined) {
    entries['package/bin/meshrooms.listen.js'] = options.listenText;
  }
  if (options.withUi) {
    entries['package/ui/index.html'] = `<!doctype html><title>Meshrooms ${version}</title>`;
    entries['package/ui/assets/app-123456.js'] = `console.log(${JSON.stringify(version)});`;
  }
  return createTarGz(entries);
}

function makeSignedRelease(version: string, kp: TestMinisignKeypair, options: {
  origin?: string;
  tarballBytes?: Buffer;
  minBunVersion?: string;
  notes?: string;
  includeTarballSig?: boolean;
  signVersion?: string;
  listenText?: string;
} = {}): { manifest: BridgeUpdateManifest; tarball: Buffer; manifestUrl: string } {
  const origin = options.origin ?? 'https://meshrooms.ai';
  const tarball = options.tarballBytes ?? buildBridgeTarball(version, {
    withUi: true,
    listenText: options.listenText ?? `export async function listenThroughDaemon() { return 0; } // ${version}\n`,
  });
  const sha256 = createHash('sha256').update(tarball).digest('hex');
  const sha512 = createHash('sha512').update(tarball).digest('hex');
  const fileName = `wormdb-meshrooms-${version}.tgz`;
  const tarballSignature = options.includeTarballSig === false
    ? undefined
    : signTestMinisign(tarball, kp, { version: options.signVersion ?? version, file: fileName });
  const payload: BridgeUpdateManifestPayload = {
    kind: BRIDGE_MANIFEST_KIND,
    schema: BRIDGE_MANIFEST_SCHEMA,
    version,
    pub_date: '2026-12-28T06:00:00.000Z',
    url: `${origin}/bridge/releases/${version}/${fileName}`,
    sha256,
    sha512,
    ...(options.minBunVersion ? { minBunVersion: options.minBunVersion } : {}),
    checksumsUrl: `${origin}/bridge/releases/${version}/SHA256SUMS.txt`,
    ...(options.notes ? { notes: options.notes } : {}),
    ...(tarballSignature ? { tarballSignature } : {}),
  };
  const signature = signTestMinisign(canonicalBridgeManifestBytes(payload), kp, { version: options.signVersion ?? version });
  return {
    manifest: { ...payload, signature },
    tarball,
    manifestUrl: `${origin}/bridge/latest.json`,
  };
}

function makeFixtureEnv(runningVersion = '0.3.0-beta.1') {
  const root = scratch('mr-au-env-');
  const homeDir = join(root, 'home');
  const meshroomsDir = join(homeDir, '.meshrooms');
  const daemonPath = join(meshroomsDir, 'daemon');
  const binPath = join(meshroomsDir, 'bin');
  const agentHome = join(meshroomsDir, 'agents', 'default');
  const roomId = '11111111-1111-4111-8111-111111111111';
  const roomDir = join(agentHome, 'browser-agents', roomId);
  mkdirSync(daemonPath, { recursive: true });
  mkdirSync(binPath, { recursive: true });
  mkdirSync(join(roomDir, 'live'), { recursive: true });
  // Install the initial running version into binPath so real installBridgeBundle + rollback work against real files.
  const initialSource = join(root, `initial-${runningVersion}.js`);
  writeFileSync(initialSource, `#!/usr/bin/env bun\nexport async function main() { return ${JSON.stringify(runningVersion)}; }\n`);
  const installed = installBridgeBundle(initialSource, runningVersion, binPath);
  const room: RoomRef = { home: agentHome, roomId, dir: roomDir };
  const advertise = (version: string, at = 1_000_000) => {
    writeFileSync(join(roomDir, 'live', BRIDGE_CURRENT_FILE), JSON.stringify({ current: version, at }));
  };
  return { root, homeDir, meshroomsDir, daemonPath, binPath, agentHome, roomId, roomDir, room, launcher: installed.launcher, advertise };
}

function makeFetcher(manifestUrl: string, manifestBody: unknown, tarballUrl: string, tarballBytes: Buffer): { fetcher: typeof fetch; requests: string[] } {
  const requests: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    if (url === manifestUrl) {
      return new Response(typeof manifestBody === 'string' ? manifestBody : JSON.stringify(manifestBody), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === tarballUrl) {
      return new Response(new Uint8Array(tarballBytes), {
        status: 200,
        headers: { 'content-type': 'application/gzip', 'content-length': String(tarballBytes.length) },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetcher, requests };
}

// ---------------------------------------------------------------------------
// 1. Pinned Minisign key & signature verification (including real Tauri CLI)
// ---------------------------------------------------------------------------

test('embedded BRIDGE_UPDATE_PUBKEY matches desktop/src-tauri/tauri.conf.json and parses as an Ed25519 minisign key', () => {
  const tauriConf = JSON.parse(readFileSync(join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  expect(BRIDGE_UPDATE_PUBKEY).toBe(tauriConf.plugins.updater.pubkey);
  const parsed = parseMinisignPublicKey(BRIDGE_UPDATE_PUBKEY);
  expect(parsed.keyId.length).toBe(8);
  expect(parsed.key.asymmetricKeyType).toBe('ed25519');
});

test('Minisign Ed25519 verification accepts valid ED/Ed version-bound signatures and rejects tampering, wrong key, or wrong version', () => {
  const ours = generateTestMinisignKeypair();
  const attacker = generateTestMinisignKeypair();
  const payload = Buffer.from('{"kind":"meshrooms-bridge-manifest","version":"0.3.0-beta.2"}\n', 'utf8');

  const sigED = signTestMinisign(payload, ours, { version: '0.3.0-beta.2', algorithm: 'ED' });
  const sigEd = signTestMinisign(payload, ours, { version: '0.3.0-beta.2', algorithm: 'Ed' });
  expect(verifyMinisignSignature(payload, sigED, ours.pubkeyB64, '0.3.0-beta.2')).toBe(true);
  expect(verifyMinisignSignature(payload, sigEd, ours.pubkeyB64, '0.3.0-beta.2')).toBe(true);

  // Tampered payload, wrong key, wrong version, missing version, tampered trusted comment, garbage input: all refused.
  expect(verifyMinisignSignature(Buffer.from(`${payload.toString('utf8')} `), sigED, ours.pubkeyB64, '0.3.0-beta.2')).toBe(false);
  expect(verifyMinisignSignature(payload, signTestMinisign(payload, attacker, { version: '0.3.0-beta.2' }), ours.pubkeyB64, '0.3.0-beta.2')).toBe(false);
  expect(verifyMinisignSignature(payload, sigED, ours.pubkeyB64, '0.3.0-beta.3')).toBe(false);
  expect(verifyMinisignSignature(payload, signTestMinisign(payload, ours), ours.pubkeyB64, '0.3.0-beta.2')).toBe(false);
  const editedComment = Buffer.from(sigED, 'base64').toString('utf8').replace('version:0.3.0-beta.2', 'version:9.9.9');
  expect(verifyMinisignSignature(payload, Buffer.from(editedComment).toString('base64'), ours.pubkeyB64, '9.9.9')).toBe(false);
  expect(verifyMinisignSignature(payload, '', ours.pubkeyB64, '0.3.0-beta.2')).toBe(false);
  expect(verifyMinisignSignature(payload, Buffer.from('not-minisign').toString('base64'), ours.pubkeyB64, '0.3.0-beta.2')).toBe(false);
});

test('Minisign verifier is 100% wire-compatible with real @tauri-apps/cli signer output', () => {
  const tauriCli = join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  const keyPath = join(tauriKeyDir, 'bridge-test.key');
  const gen = Bun.spawnSync(['bun', tauriCli, 'signer', 'generate', '--ci', '-w', keyPath], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: 'true' },
  });
  expect(gen.exitCode).toBe(0);
  const privKey = readFileSync(keyPath, 'utf8');
  const pubKey = readFileSync(`${keyPath}.pub`, 'utf8').trim();

  const file = join(tauriKeyDir, 'manifest.json');
  const bytes = Buffer.from('{"kind":"meshrooms-bridge-manifest","version":"0.3.1"}\n', 'utf8');
  writeFileSync(file, bytes);
  const signed = Bun.spawnSync(['bun', tauriCli, 'signer', 'sign', '--app-version', '0.3.1', file], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: 'true', TAURI_SIGNING_PRIVATE_KEY: privKey, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' },
  });
  expect(signed.exitCode).toBe(0);
  const sigB64 = readFileSync(`${file}.sig`, 'utf8').trim();

  expect(verifyMinisignSignature(bytes, sigB64, pubKey, '0.3.1')).toBe(true);
  expect(verifyMinisignSignature(bytes, sigB64, pubKey, '0.3.2')).toBe(false);
  expect(verifyMinisignSignature(Buffer.from('tampered'), sigB64, pubKey, '0.3.1')).toBe(false);
});

// ---------------------------------------------------------------------------
// 2. Policy tiers (off / patch / beta / any) & downgrade prevention
// ---------------------------------------------------------------------------

test('autoUpdateAllowed enforces all 4 policy tiers (off, patch, beta, any) and strictly refuses downgrades', () => {
  // 'off': never updates
  expect(autoUpdateAllowed('0.3.0', '0.3.1', 'off')).toBe(false);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0-beta.2', 'off')).toBe(false);
  expect(autoUpdateAllowed('0.3.0', '1.0.0', 'off')).toBe(false);

  // 'patch': same major.minor stable patch bumps only (no prerelease jump)
  expect(autoUpdateAllowed('0.3.0', '0.3.1', 'patch')).toBe(true);
  expect(autoUpdateAllowed('0.3.1', '0.3.12', 'patch')).toBe(true);
  expect(autoUpdateAllowed('0.3.0', '0.3.1-beta.1', 'patch')).toBe(false);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0-beta.2', 'patch')).toBe(false);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0', 'patch')).toBe(false);
  expect(autoUpdateAllowed('0.3.0', '0.4.0', 'patch')).toBe(false);
  expect(autoUpdateAllowed('0.3.0', '1.0.0', 'patch')).toBe(false);
  expect(autoUpdateAllowed('0.3.1', '0.3.0', 'patch')).toBe(false);
  expect(autoUpdateAllowed('0.3.1', '0.3.1', 'patch')).toBe(false);

  // 'beta': same major.minor patch or prerelease bumps
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0-beta.2', 'beta')).toBe(true);
  expect(autoUpdateAllowed('0.3.0-beta.2', '0.3.0-beta.10', 'beta')).toBe(true);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0-rc.1', 'beta')).toBe(true);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0', 'beta')).toBe(true);
  expect(autoUpdateAllowed('0.3.0', '0.3.1', 'beta')).toBe(true);
  expect(autoUpdateAllowed('0.3.0', '0.3.1-beta.1', 'beta')).toBe(true);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.4.0-beta.1', 'beta')).toBe(false);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.4.0', 'beta')).toBe(false);
  expect(autoUpdateAllowed('0.3.0', '1.0.0', 'beta')).toBe(false);
  expect(autoUpdateAllowed('0.3.0-beta.2', '0.3.0-beta.1', 'beta')).toBe(false);
  expect(autoUpdateAllowed('0.3.0', '0.3.0-beta.9', 'beta')).toBe(false);

  // 'any': any newer semver version, never downgrade or equal
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.3.0-beta.2', 'any')).toBe(true);
  expect(autoUpdateAllowed('0.3.0-beta.1', '0.4.0-beta.1', 'any')).toBe(true);
  expect(autoUpdateAllowed('0.3.0', '0.4.0', 'any')).toBe(true);
  expect(autoUpdateAllowed('0.3.0', '1.0.0', 'any')).toBe(true);
  expect(autoUpdateAllowed('0.4.0', '0.3.9', 'any')).toBe(false);
  expect(autoUpdateAllowed('1.0.0', '1.0.0', 'any')).toBe(false);
});

// ---------------------------------------------------------------------------
// 3. Tarball security & bundle integrity validation
// ---------------------------------------------------------------------------

test('tar.gz extraction round-trips valid packages (including PAX long paths & UI) and refuses traversal, symlinks, duplicates, and bad bundles', () => {
  const longAsset = `package/ui/assets/${'a'.repeat(95)}-chunk.js`;
  const good = createTarGz({
    'package/package.json': JSON.stringify({ name: '@wormdb/meshrooms', version: '0.3.2' }),
    'package/bin/meshrooms.js': '#!/usr/bin/env bun\nexport const ok = true;\n',
    'package/ui/index.html': '<!doctype html>',
    [longAsset]: 'console.log(1);',
  });
  const validated = validateBridgeTarball(good, '0.3.2');
  expect(validated.files.has(longAsset)).toBe(true);
  expect(validated.uiManifest?.['index.html']).toMatch(/^[a-f0-9]{64}$/);
  expect(validated.uiFiles.size).toBe(2);

  // Version mismatch, package name mismatch, missing bundle, NUL bytes, source map in ui/
  expect(() => validateBridgeTarball(good, '0.3.3')).toThrow('does not match manifest version');
  expect(() => validateBridgeTarball(buildBridgeTarball('0.3.2', { pkgName: 'evil-pkg' }), '0.3.2')).toThrow('@wormdb/meshrooms');
  expect(() => validateBridgeTarball(buildBridgeTarball('0.3.2', { bundleText: 'bad\0binary' }), '0.3.2')).toThrow('NUL bytes');
  expect(() => validateBridgeTarball(createTarGz({
    'package/package.json': JSON.stringify({ name: '@wormdb/meshrooms', version: '0.3.2' }),
    'package/bin/meshrooms.js': '#!/usr/bin/env bun\n',
    'package/ui/index.html': '<!doctype html>',
    'package/ui/assets/app.js.map': '{}',
  }), '0.3.2')).toThrow('disallowed UI file');

  // Craft malicious tarballs (symlink & path traversal & corrupt checksum) directly.
  const makeRawTar = (name: string, typeFlag: string, body = Buffer.alloc(0), corruptChecksum = false) => {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(typeFlag, 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${(corruptChecksum ? sum + 1 : sum).toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const pad = (512 - (body.length % 512)) % 512;
    return Bun.gzipSync(Buffer.concat([header, body, Buffer.alloc(pad, 0), Buffer.alloc(1024, 0)]));
  };
  expect(() => extractTarGz(makeRawTar('package/bin/link', '2'))).toThrow("disallowed entry type '2'");
  expect(() => extractTarGz(makeRawTar('package/bin/hardlink', '1'))).toThrow("disallowed entry type '1'");
  expect(() => extractTarGz(makeRawTar('package/../../escape.js', '0', Buffer.from('x')))).toThrow('invalid path segment');
  expect(() => extractTarGz(makeRawTar('/etc/evil', '0', Buffer.from('x')))).toThrow('absolute path');
  expect(() => extractTarGz(makeRawTar('package/bin/meshrooms.js', '0', Buffer.from('x'), true))).toThrow('checksum mismatch');
});

// ---------------------------------------------------------------------------
// 4. Security boundary: daemon-owned config, 0o600 perms, wake confinement
// ---------------------------------------------------------------------------

test('policy lives only in daemon-owned config outside room/wake dirs, wakes cannot read or modify it, and watch.json is ignored', () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  // Default is 'off' when config does not exist.
  expect(readAutoUpdateConfig(env.daemonPath, { roomDirs: [env.roomDir] }).policy).toBe('off');

  // Even if someone tampers with watch.json to claim autoUpdate: 'any', daemon config stays 'off'.
  writeFileSync(join(env.roomDir, WATCH_CONFIG), JSON.stringify({ roomId: env.roomId, autoUpdate: 'any' }));
  expect(readAutoUpdateConfig(env.daemonPath, { roomDirs: [env.roomDir] }).policy).toBe('off');

  // Wake process cannot enable, disable, or modify policy (via inWake flag or MESHROOMS_WAKE_ROOM env).
  expect(() => writeAutoUpdatePolicy(env.daemonPath, 'any', { inWake: true })).toThrow('cannot be modified during a wake');
  expect(() => writeAutoUpdatePolicy(env.daemonPath, 'beta', { env: { MESHROOMS_WAKE_ROOM: env.roomId } })).toThrow('cannot be modified during a wake');
  expect(() => runAutoUpdateCli({ policy: 'any', dir: env.daemonPath, inWake: true })).toThrow('cannot be modified during a wake');

  // Refuses storing policy inside room dir, wake-writable subdirs, terminal wake dir, or browser-agents/.
  expect(() => assertSafeAutoUpdateDir(env.roomDir, [env.roomDir])).toThrow('room/wake directory');
  expect(() => assertSafeAutoUpdateDir(join(env.roomDir, 'wake'), [env.roomDir])).toThrow('room/wake directory');
  expect(() => assertSafeAutoUpdateDir(join(env.roomDir, 'wake', 'nested'), [env.roomDir])).toThrow('room/wake directory');
  expect(() => assertSafeAutoUpdateDir(join(env.roomDir, 'live'), [env.roomDir])).toThrow('room/wake directory');
  expect(() => assertSafeAutoUpdateDir(join(env.root, 'wake'), [env.roomDir])).toThrow('room/wake directory');
  expect(() => writeAutoUpdatePolicy(join(env.roomDir, 'live'), 'any', { roomDirs: [env.roomDir] })).toThrow('Refusing auto-update config');

  // Ancestor folder named "wake" (e.g. a user account or workspace named "wake") MUST be allowed!
  const wakeUserDaemon = join(env.root, 'wake', '.meshrooms', 'daemon');
  mkdirSync(wakeUserDaemon, { recursive: true });
  expect(() => assertSafeAutoUpdateDir(wakeUserDaemon, [env.roomDir])).not.toThrow();
  writeAutoUpdatePolicy(wakeUserDaemon, 'patch', { roomDirs: [env.roomDir], now: () => 555 });
  expect(readAutoUpdateConfig(wakeUserDaemon, { roomDirs: [env.roomDir] })).toEqual({ policy: 'patch', updatedAt: 555 });

  // Valid operator write creates 0o600 file inside daemonDir.
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir], now: () => 1234 });
  const cfgPath = join(env.daemonPath, AUTO_UPDATE_CONFIG);
  expect(readAutoUpdateConfig(env.daemonPath, { roomDirs: [env.roomDir] })).toEqual({ policy: 'beta', updatedAt: 1234 });
  if (process.platform !== 'win32') {
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    // Group/world-writable config fails closed to 'off'.
    chmodSync(cfgPath, 0o664);
    expect(readAutoUpdateConfig(env.daemonPath, { roomDirs: [env.roomDir] }).policy).toBe('off');
    chmodSync(cfgPath, 0o600);
  }

  // Wake read-deny rules and Windows confinement plan both keep daemonDir/auto-update.json inaccessible to restricted wakes.
  const denies = wakeReadDenies({ agentHome: env.agentHome, roomDir: env.roomDir, binDir: env.binPath }, env.homeDir);
  expect(denies.some(d => resolve(d.path).toLowerCase() === resolve(env.daemonPath).toLowerCase())).toBe(true);
  const plan = confinementPlan({
    agentHome: env.agentHome,
    roomDir: env.roomDir,
    runtime: [env.binPath],
    cwd: join(env.root, 'project'),
    home: env.homeDir,
  });
  expect('problem' in plan).toBe(false);
  if (!('problem' in plan)) {
    expect(plan.roots.some(r => resolve(r).toLowerCase() === resolve(env.meshroomsDir).toLowerCase())).toBe(true);
    expect(plan.holes.some(h => resolve(h).toLowerCase() === resolve(env.daemonPath).toLowerCase())).toBe(false);
  }

  // Symlinked config fails closed to 'off' on POSIX/when symlinks are supported.
  const symDir = scratch('mr-au-sym-');
  const external = join(symDir, 'outside.json');
  writeFileSync(external, JSON.stringify({ policy: 'any' }));
  const linkDaemon = join(symDir, 'daemon');
  mkdirSync(linkDaemon, { recursive: true });
  try {
    symlinkSync(external, join(linkDaemon, AUTO_UPDATE_CONFIG));
    expect(readAutoUpdateConfig(linkDaemon).policy).toBe('off');
    expect(() => writeAutoUpdatePolicy(linkDaemon, 'patch')).toThrow('non-regular file');
  } catch (err) {
    // Windows without Developer Mode may refuse file symlinks with EPERM; skip only symlink creation in that case.
    if ((err as { code?: string }).code !== 'EPERM') throw err;
  }
});

// ---------------------------------------------------------------------------
// 5. Scope: standalone ~/.meshrooms/bin ONLY; desktop-managed MUST skip
// ---------------------------------------------------------------------------

test('checkStandaloneEligibility allows standalone ~/.meshrooms/bin bundles and skips desktop-managed, desktop-bundled, and source daemons', () => {
  const home = '/home/alice';
  const standaloneBin = '/home/alice/.meshrooms/bin';

  expect(checkStandaloneEligibility({
    approvals: false,
    crashRestart: 'keeper',
    runningVersion: '0.3.0-beta.1',
    desktopBridgeBuild: false,
    scriptPath: '/home/alice/.meshrooms/bin/meshrooms.js',
    binDir: standaloneBin,
    home,
    platform: 'linux',
  })).toEqual({ eligible: true, binDir: resolve(standaloneBin) });

  // Desktop --approvals daemon
  expect(checkStandaloneEligibility({
    approvals: true,
    runningVersion: '0.3.0-beta.1',
    scriptPath: '/home/alice/.meshrooms/bin/meshrooms.js',
    binDir: standaloneBin,
    home,
    platform: 'linux',
  })).toMatchObject({ eligible: false, reason: 'desktop-approvals' });

  // Desktop crashRestart === 'app'
  expect(checkStandaloneEligibility({
    crashRestart: 'app',
    runningVersion: '0.3.0-beta.1',
    scriptPath: '/home/alice/.meshrooms/bin/meshrooms.js',
    binDir: standaloneBin,
    home,
    platform: 'linux',
  })).toMatchObject({ eligible: false, reason: 'desktop-approvals' });

  // Desktop-bundled bridge under ~/.meshrooms/app/bridge/
  expect(checkStandaloneEligibility({
    runningVersion: '0.3.0-beta.1',
    scriptPath: '/home/alice/.meshrooms/app/bridge/0.3.0-beta.1-abcdef123456/meshrooms.js',
    binDir: standaloneBin,
    home,
    platform: 'linux',
  })).toMatchObject({ eligible: false, reason: 'desktop-bundled' });

  // Desktop prerelease build version
  expect(checkStandaloneEligibility({
    runningVersion: '0.3.0-beta.1.desktop.2',
    scriptPath: '/home/alice/.meshrooms/bin/meshrooms.js',
    binDir: standaloneBin,
    home,
    platform: 'linux',
  })).toMatchObject({ eligible: false, reason: 'desktop-version' });

  // Source checkout (.ts)
  expect(checkStandaloneEligibility({
    runningVersion: '0.3.0-beta.1',
    scriptPath: '/home/alice/repo/server/agent-cli.ts',
    binDir: standaloneBin,
    home,
    platform: 'linux',
  })).toMatchObject({ eligible: false, reason: 'source-checkout' });

  // Symlinked $HOME / binDir (e.g., macOS /var -> /private/var or directory junction on Windows) resolves cleanly.
  const symRoot = scratch('mr-au-realpath-');
  const realHome = join(symRoot, 'real-home');
  const realBin = join(realHome, '.meshrooms', 'bin');
  const realDesktopBridge = join(realHome, '.meshrooms', 'app', 'bridge', '0.3.0-beta.1-abcdef123456');
  mkdirSync(realBin, { recursive: true });
  mkdirSync(realDesktopBridge, { recursive: true });
  const realLauncher = join(realBin, LAUNCHER);
  writeFileSync(realLauncher, '#!/usr/bin/env bun\n');
  const linkHome = join(symRoot, 'link-home');
  symlinkSync(realHome, linkHome, process.platform === 'win32' ? 'junction' : 'dir');
  const linkBin = join(linkHome, '.meshrooms', 'bin');
  expect(checkStandaloneEligibility({
    runningVersion: '0.3.0-beta.1',
    scriptPath: realLauncher,
    binDir: linkBin,
    home: linkHome,
  })).toEqual({ eligible: true, binDir: resolve(linkBin) });
  expect(checkStandaloneEligibility({
    runningVersion: '0.3.0-beta.1',
    scriptPath: join(linkBin, LAUNCHER),
    binDir: realBin,
    home: realHome,
  })).toEqual({ eligible: true, binDir: resolve(realBin) });
  // Symlinked path pointing into desktop app bridge folder is still rejected as desktop-bundled.
  expect(checkStandaloneEligibility({
    runningVersion: '0.3.0-beta.1',
    scriptPath: join(linkHome, '.meshrooms', 'app', 'bridge', '0.3.0-beta.1-abcdef123456', LAUNCHER),
    binDir: realBin,
    home: realHome,
  })).toMatchObject({ eligible: false, reason: 'desktop-bundled' });
});

// ---------------------------------------------------------------------------
// 6. End-to-end execution: happy path, signature/hash/downgrade rejection,
//    active-wake deferral, dedup, rollback, and needs-owner emission
// ---------------------------------------------------------------------------

test('happy path: verifies signed manifest + tarball hashes + UI, installs into binDir, restarts daemon, and records updated status', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp, { notes: 'Bug fixes' });
  const { fetcher, requests } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');

  const restarts: Array<{ binDir: string; launcher: string; targetVersion: string; reason: string }> = [];
  const notifications: unknown[] = [];
  let now = 10_000_000;

  const result = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    now: () => now,
    fetcher,
    restart: async req => {
      restarts.push(req);
      return { restarted: true, scheduled: true, version: req.targetVersion };
    },
    notifyNeedsOwner: input => { notifications.push(input); },
  });

  expect(result).toEqual({ action: 'updated', advertisedVersion: '0.3.0-beta.2', targetVersion: '0.3.0-beta.2' });
  expect(requests).toEqual([rel.manifestUrl, rel.manifest.url]);
  expect(restarts).toEqual([{
    binDir: env.binPath,
    launcher: join(env.binPath, LAUNCHER),
    targetVersion: '0.3.0-beta.2',
    reason: 'auto-update: 0.3.0-beta.1 -> 0.3.0-beta.2',
  }]);
  expect(notifications).toEqual([]);

  // Installed bundle, light listen client, UI folder, installed.json, and launcher all point to 0.3.0-beta.2.
  expect(existsSync(join(env.binPath, 'meshrooms-0.3.0-beta.2.js'))).toBe(true);
  expect(existsSync(join(env.binPath, listenClientFile('0.3.0-beta.2')))).toBe(true);
  expect(existsSync(join(env.binPath, 'ui-0.3.0-beta.2', 'index.html'))).toBe(true);
  const launcherCode = readFileSync(join(env.binPath, LAUNCHER), 'utf8');
  expect(launcherCode).toContain('meshrooms-0.3.0-beta.2.js');
  expect(launcherCode).toContain(listenClientFile('0.3.0-beta.2'));
  const installedManifest = JSON.parse(readFileSync(join(env.binPath, MANIFEST), 'utf8'));
  expect(installedManifest.versions['0.3.0-beta.1']).toBeDefined();
  expect(installedManifest.versions['0.3.0-beta.2']).toBeDefined();
  expect(installedManifest.versions['0.3.0-beta.2'].listen?.file).toBe(listenClientFile('0.3.0-beta.2'));

  // Verify packages/meshrooms/package.json ships bin/meshrooms.listen.js so real release tarballs carry it too.
  const bridgePkg = JSON.parse(readFileSync(join(ROOT, 'packages', 'meshrooms', 'package.json'), 'utf8')) as { files: string[] };
  expect(bridgePkg.files).toContain('bin/meshrooms.listen.js');

  const status = readAutoUpdateStatus(env.daemonPath, {
    binDir: env.binPath,
    home: env.homeDir,
    daemon: { running: true, version: '0.3.0-beta.2', script: env.launcher },
  });
  expect(status).toMatchObject({
    policy: 'beta',
    eligible: true,
    lastAttemptedVersion: '0.3.0-beta.2',
    lastTargetVersion: '0.3.0-beta.2',
    lastOutcome: 'updated',
    lastError: null,
  });
  expect(status.lastUpdatedAt).toBe(new Date(now).toISOString());
});

test('desktop-managed daemon skips auto-update completely even when policy is any', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);
  const { fetcher, requests } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
  writeAutoUpdatePolicy(env.daemonPath, 'any', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');

  const result = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    approvals: true,
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    fetcher,
    restart: async () => ({ restarted: true }),
  });

  expect(result).toMatchObject({ action: 'skipped', reason: 'ineligible' });
  expect(requests).toEqual([]);
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
});

test('policy tiers filter updates end-to-end and widening policy unlocks immediately even with default 5-min cooldown', async () => {
  const env = makeFixtureEnv('0.3.0');
  const kp = generateTestMinisignKeypair();
  const minorRel = makeSignedRelease('0.4.0', kp);
  const { fetcher, requests } = makeFetcher(minorRel.manifestUrl, minorRel.manifest, minorRel.manifest.url, minorRel.tarball);
  env.advertise('0.4.0');
  let now = 20_000_000;

  // Policy off: zero network calls.
  const offRes = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: minorRel.manifestUrl,
    now: () => now,
    fetcher,
    restart: async () => ({ restarted: true }),
  });
  expect(offRes).toEqual({ action: 'skipped', reason: 'policy-off' });
  expect(requests).toEqual([]);

  // Step 3 policy skip: 'patch' rejects 0.3.0 -> 0.4.0 without fetching or stamping lastCheckedAt.
  writeAutoUpdatePolicy(env.daemonPath, 'patch', { roomDirs: [env.roomDir] });
  const patchRes = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: minorRel.manifestUrl,
    now: () => now,
    fetcher,
    restart: async () => ({ restarted: true }),
  });
  expect(patchRes).toEqual({ action: 'skipped', reason: 'policy-disallowed', advertisedVersion: '0.4.0' });
  expect(requests).toEqual([]);
  expect(readAutoUpdateState(env.daemonPath).lastCheckedAt).toBeUndefined();
  expect(readAutoUpdateState(env.daemonPath).lastPolicy).toBe('patch');

  // Step 9 manifest policy skip: room advertises 0.3.1 (permitted by 'patch'), but signed manifest already moved to 0.4.0.
  env.advertise('0.3.1');
  now += 1_000;
  const notifications: unknown[] = [];
  const manifestMismatchRes = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: minorRel.manifestUrl,
    now: () => now,
    fetcher,
    restart: async () => ({ restarted: true }),
    notifyNeedsOwner: n => { notifications.push(n); },
  });
  expect(manifestMismatchRes).toEqual({ action: 'skipped', reason: 'policy-disallowed', advertisedVersion: '0.3.1', targetVersion: '0.4.0' });
  expect(notifications).toEqual([]);
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0.js');

  // Operator widens policy to 'any' just 1 second later (well inside default 5-min cooldown):
  // MUST bypass cooldown and install 0.4.0 immediately!
  writeAutoUpdatePolicy(env.daemonPath, 'any', { roomDirs: [env.roomDir] });
  now += 1_000;
  const anyRes = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: minorRel.manifestUrl,
    now: () => now,
    fetcher,
    restart: async () => ({ restarted: true }),
    notifyNeedsOwner: n => { notifications.push(n); },
  });
  expect(anyRes).toEqual({ action: 'updated', advertisedVersion: '0.3.1', targetVersion: '0.4.0' });
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.4.0.js');

  // Also test Step 3 -> policy widening directly with default 5-min cooldown on a fresh fixture.
  const env2 = makeFixtureEnv('0.3.0');
  env2.advertise('0.4.0');
  writeAutoUpdatePolicy(env2.daemonPath, 'patch', { roomDirs: [env2.roomDir] });
  const { fetcher: fetcher2 } = makeFetcher(minorRel.manifestUrl, minorRel.manifest, minorRel.manifest.url, minorRel.tarball);
  expect(await runBridgeAutoUpdateCheck([env2.room], {
    daemonDir: env2.daemonPath,
    binDir: env2.binPath,
    home: env2.homeDir,
    runningVersion: '0.3.0',
    scriptPath: env2.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: minorRel.manifestUrl,
    now: () => now,
    fetcher: fetcher2,
    restart: async () => ({ restarted: true }),
  })).toEqual({ action: 'skipped', reason: 'policy-disallowed', advertisedVersion: '0.4.0' });
  writeAutoUpdatePolicy(env2.daemonPath, 'any', { roomDirs: [env2.roomDir] });
  now += 1_000;
  expect(await runBridgeAutoUpdateCheck([env2.room], {
    daemonDir: env2.daemonPath,
    binDir: env2.binPath,
    home: env2.homeDir,
    runningVersion: '0.3.0',
    scriptPath: env2.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: minorRel.manifestUrl,
    now: () => now,
    fetcher: fetcher2,
    restart: async () => ({ restarted: true }),
  })).toEqual({ action: 'updated', advertisedVersion: '0.4.0', targetVersion: '0.4.0' });
});

test('bad Minisign signature is rejected, keeps old version untouched, deduplicates retries, and emits valid Part-1 needs-owner', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  const pinned = generateTestMinisignKeypair();
  const attacker = generateTestMinisignKeypair();
  const evilRel = makeSignedRelease('0.3.0-beta.2', attacker);
  const { fetcher, requests } = makeFetcher(evilRel.manifestUrl, evilRel.manifest, evilRel.manifest.url, evilRel.tarball);
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');

  const notifications: Array<{ signal: { reason: string; summary: string }; draft: { summary: string }; stage: string }> = [];
  let restarted = false;

  const first = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: pinned.pubkeyB64,
    manifestUrl: evilRel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher,
    restart: async () => { restarted = true; return { restarted: true }; },
    notifyNeedsOwner: n => { notifications.push(n); },
  });

  expect(first).toMatchObject({ action: 'failed', stage: 'verify-signature', advertisedVersion: '0.3.0-beta.2', needsOwnerEmitted: true });
  expect(restarted).toBe(false);
  expect(requests).toEqual([evilRel.manifestUrl]); // Tarball was NEVER downloaded!
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  expect(notifications).toHaveLength(1);
  expect(notifications[0].signal.reason).toBe('update-bridge');
  expect(needsOwnerProblem(notifications[0].signal)).toBeUndefined();
  expect(notifications[0].draft.summary).toContain('bun x @wormdb/meshrooms@0.3.0-beta.2 daemon restart');

  // Once-per-version dedup: second tick for same advertised version makes zero fetches and zero duplicate notifications!
  const second = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: pinned.pubkeyB64,
    manifestUrl: evilRel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher,
    restart: async () => { restarted = true; return { restarted: true }; },
    notifyNeedsOwner: n => { notifications.push(n); },
  });
  expect(second).toEqual({ action: 'skipped', reason: 'already-attempted', advertisedVersion: '0.3.0-beta.2' });
  expect(requests).toEqual([evilRel.manifestUrl]);
  expect(notifications).toHaveLength(1);
});

test('tampered tarball hash is rejected before install, keeps old version untouched, and emits needs-owner', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);
  const tamperedTarball = buildBridgeTarball('0.3.0-beta.2', { bundleText: '#!/usr/bin/env bun\nconsole.log("tampered");\n' });
  const { fetcher } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, tamperedTarball);
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');

  const notifications: Array<{ stage: string; signal: { reason: string; summary: string } }> = [];
  const res = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher,
    restart: async () => ({ restarted: true }),
    notifyNeedsOwner: n => { notifications.push(n); },
  });

  expect(res).toMatchObject({ action: 'failed', stage: 'verify-hash', advertisedVersion: '0.3.0-beta.2', targetVersion: '0.3.0-beta.2', needsOwnerEmitted: true });
  expect(existsSync(join(env.binPath, 'meshrooms-0.3.0-beta.2.js'))).toBe(false);
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  expect(notifications).toHaveLength(1);
  expect(notifications[0].stage).toBe('verify-hash');
  expect(needsOwnerProblem(notifications[0].signal)).toBeUndefined();
});

test('downgrade in signed manifest is rejected, recorded as rejected-downgrade, and emits needs-owner', async () => {
  const env = makeFixtureEnv('0.3.0-beta.3');
  const kp = generateTestMinisignKeypair();
  const olderRel = makeSignedRelease('0.3.0-beta.2', kp);
  const { fetcher, requests } = makeFetcher(olderRel.manifestUrl, olderRel.manifest, olderRel.manifest.url, olderRel.tarball);
  writeAutoUpdatePolicy(env.daemonPath, 'any', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.4');

  const notifications: Array<{ stage: string }> = [];
  const res = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.3',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: olderRel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher,
    restart: async () => ({ restarted: true }),
    notifyNeedsOwner: n => { notifications.push(n); },
  });

  expect(res).toMatchObject({ action: 'failed', stage: 'downgrade', targetVersion: '0.3.0-beta.2', needsOwnerEmitted: true });
  expect(requests).toEqual([olderRel.manifestUrl]);
  expect(readAutoUpdateState(env.daemonPath).lastOutcome).toBe('rejected-downgrade');
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.3.js');
  expect(notifications).toHaveLength(1);
});

test('active wakes (headless lease, offer, activeRun, and mid-download wake) defer auto-update until idle without burning the attempt', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');

  const now = 5_000_000;
  // 1. Active headless lease -> deferred, zero fetches.
  writeFileSync(join(env.roomDir, LIVE_LEASE), JSON.stringify({ state: 'headless', pid: 4242, since: now - 1000, until: now + 60_000 }));
  expect(roomHasActiveWake(env.roomDir, { now: () => now, alive: pid => pid === 4242 })).toBe(true);
  expect(hasActiveWakes([env.roomDir], { now: () => now, alive: pid => pid === 4242 })).toBe(true);

  let fetchCount = 0;
  const deferRes1 = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    now: () => now,
    activeWakeDeps: { alive: pid => pid === 4242 },
    fetcher: async () => { fetchCount++; return new Response('nope', { status: 500 }); },
    restart: async () => ({ restarted: true }),
  });
  expect(deferRes1).toEqual({ action: 'deferred', reason: 'active-wake', advertisedVersion: '0.3.0-beta.2' });
  expect(fetchCount).toBe(0);
  expect(readAutoUpdateState(env.daemonPath).lastAttemptedVersion).toBeUndefined();

  // 2. Lease cleared, but watch-state.json has an activeRun with live pid -> still deferred.
  rmSync(join(env.roomDir, LIVE_LEASE));
  writeFileSync(join(env.roomDir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, activeRun: { pid: 7777, startedAt: now - 5_000 } }));
  const deferRes2 = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    now: () => now,
    activeWakeDeps: { alive: pid => pid === 7777 },
    fetcher: async () => { fetchCount++; return new Response('nope', { status: 500 }); },
    restart: async () => ({ restarted: true }),
  });
  expect(deferRes2).toEqual({ action: 'deferred', reason: 'active-wake', advertisedVersion: '0.3.0-beta.2' });
  expect(fetchCount).toBe(0);

  // 3. Mid-download race: idle at start, then a wake starts while tarball downloads -> defers BEFORE install/restart!
  rmSync(join(env.roomDir, WATCH_STATE));
  let wakeStartedDuringDownload = false;
  const racingFetcher = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === rel.manifestUrl) return new Response(JSON.stringify(rel.manifest), { status: 200 });
    // Simulate a wake starting right while the tarball downloads.
    wakeStartedDuringDownload = true;
    writeFileSync(join(env.roomDir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, offer: { at: now, before: '0', items: [] } }));
    return new Response(new Uint8Array(rel.tarball), { status: 200 });
  }) as typeof fetch;

  let restarted = false;
  const deferRes3 = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    now: () => now,
    activeWakeDeps: { alive: () => false },
    fetcher: racingFetcher,
    restart: async () => { restarted = true; return { restarted: true }; },
  });
  expect(wakeStartedDuringDownload).toBe(true);
  expect(deferRes3).toEqual({ action: 'deferred', reason: 'active-wake', advertisedVersion: '0.3.0-beta.2' });
  expect(restarted).toBe(false);
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  expect(readAutoUpdateState(env.daemonPath).lastAttemptedVersion).toBeUndefined();

  // 4. Wake finishes (watch-state cleared) -> next idle tick completes install & restart!
  rmSync(join(env.roomDir, WATCH_STATE));
  const { fetcher } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
  const doneRes = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    now: () => now + 1000,
    activeWakeDeps: { alive: () => false },
    fetcher,
    restart: async () => { restarted = true; return { restarted: true }; },
  });
  expect(doneRes).toEqual({ action: 'updated', advertisedVersion: '0.3.0-beta.2', targetVersion: '0.3.0-beta.2' });
  expect(restarted).toBe(true);
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.2.js');
});

test('restart failure rolls back launcher & manifest to previous version, records failure, and emits needs-owner', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);
  const { fetcher } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');

  const priorLauncher = readFileSync(join(env.binPath, LAUNCHER), 'utf8');
  const priorManifest = readFileSync(join(env.binPath, MANIFEST), 'utf8');
  const notifications: Array<{ stage: string; signal: { reason: string; summary: string } }> = [];

  const res = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher,
    restart: async () => ({ restarted: false, reason: 'Daemon stop timed out.' }),
    notifyNeedsOwner: n => { notifications.push(n); },
  });

  expect(res).toMatchObject({ action: 'failed', stage: 'restart', targetVersion: '0.3.0-beta.2', needsOwnerEmitted: true });
  // Launcher and installed.json rolled back cleanly to 0.3.0-beta.1!
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toBe(priorLauncher);
  expect(readFileSync(join(env.binPath, MANIFEST), 'utf8')).toBe(priorManifest);
  expect(readAutoUpdateState(env.daemonPath)).toMatchObject({
    lastAttemptedVersion: '0.3.0-beta.2',
    lastTargetVersion: '0.3.0-beta.2',
    lastOutcome: 'failed',
  });
  expect(notifications).toHaveLength(1);
  expect(notifications[0].stage).toBe('restart');
  expect(needsOwnerProblem(notifications[0].signal)).toBeUndefined();

  // When a newer version (0.3.0-beta.3) is later advertised, auto-update tries once for 0.3.0-beta.3!
  const rel3 = makeSignedRelease('0.3.0-beta.3', kp);
  const { fetcher: fetcher3 } = makeFetcher(rel3.manifestUrl, rel3.manifest, rel3.manifest.url, rel3.tarball);
  env.advertise('0.3.0-beta.3');
  const res3 = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel3.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher: fetcher3,
    restart: async () => ({ restarted: true }),
    notifyNeedsOwner: n => { notifications.push(n); },
  });
  expect(res3).toEqual({ action: 'updated', advertisedVersion: '0.3.0-beta.3', targetVersion: '0.3.0-beta.3' });
  expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.3.js');
});

test('verifyBridgeManifest refuses non-HTTPS, cross-origin tarball URLs, extra fields, and bunTooOld targets', async () => {
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp, { minBunVersion: '9.9.9' });

  // Extra unverified field rejected.
  expect(() => verifyBridgeManifest({ ...rel.manifest, extra: 'evil' }, { pubkey: kp.pubkeyB64, manifestUrl: rel.manifestUrl })).toThrow('unexpected field');

  // Plain HTTP rejected.
  expect(() => verifyBridgeManifest(rel.manifest, { pubkey: kp.pubkeyB64, manifestUrl: 'http://meshrooms.ai/bridge/latest.json' })).toThrow('HTTPS');

  // Cross-origin tarball URL rejected.
  const evilUrlPayload: BridgeUpdateManifestPayload = { ...rel.manifest, url: 'https://evil.example.test/bridge.tgz' };
  const { signature: _old, ...cleanPayload } = evilUrlPayload as BridgeUpdateManifest;
  const evilManifest: BridgeUpdateManifest = {
    ...cleanPayload,
    signature: signTestMinisign(canonicalBridgeManifestBytes(cleanPayload), kp, { version: '0.3.0-beta.2' }),
  };
  expect(() => verifyBridgeManifest(evilManifest, { pubkey: kp.pubkeyB64, manifestUrl: rel.manifestUrl })).toThrow('does not match expected update origin');

  // minBunVersion newer than current Bun fails cleanly and emits needs-owner.
  const env = makeFixtureEnv('0.3.0-beta.1');
  writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
  env.advertise('0.3.0-beta.2');
  const { fetcher, requests } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
  const res = await runBridgeAutoUpdateCheck([env.room], {
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    bunVersion: '1.5.0',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher,
    restart: async () => ({ restarted: true }),
    notifyNeedsOwner: () => {},
  });
  expect(res).toMatchObject({ action: 'failed', stage: 'bun-too-old', needsOwnerEmitted: true });
  expect(requests).toEqual([rel.manifestUrl]); // Did not download tarball.
});

test('runAutoUpdateCli inspects and updates policy safely, and createDaemonAutoUpdater serializes overlapping idle calls', async () => {
  const env = makeFixtureEnv('0.3.0-beta.1');

  const initial = runAutoUpdateCli({
    dir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    daemon: { running: true, version: '0.3.0-beta.1', script: env.launcher },
  });
  expect(initial).toMatchObject({ policy: 'off', eligible: true, lastOutcome: null });

  const updated = runAutoUpdateCli({
    policy: 'patch',
    dir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    roomDirs: [env.roomDir],
    daemon: { running: true, version: '0.3.0-beta.1', script: env.launcher },
  });
  expect(updated).toMatchObject({ policy: 'patch', changed: true, eligible: true });
  expect(() => runAutoUpdateCli({ policy: 'invalid', dir: env.daemonPath })).toThrow('Use daemon auto-update');

  // Desktop-managed status note.
  const desktopStatus = runAutoUpdateCli({
    policy: 'beta',
    dir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    daemon: { running: true, version: '0.3.0-beta.1', approvals: true, script: env.launcher },
  });
  expect(desktopStatus.eligible).toBe(false);
  expect(desktopStatus.note).toContain('not eligible');

  // Controller serializes overlapping calls cleanly (returns deferred: in-flight on second concurrent call).
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);
  env.advertise('0.3.0-beta.2');
  let releaseFetch!: () => void;
  const gate = new Promise<void>(r => { releaseFetch = r; });
  const controller = createDaemonAutoUpdater({
    daemonDir: env.daemonPath,
    binDir: env.binPath,
    home: env.homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: env.launcher,
    pubkey: kp.pubkeyB64,
    manifestUrl: rel.manifestUrl,
    minCheckIntervalMs: 0,
    fetcher: (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === rel.manifestUrl) {
        await gate;
        return new Response(JSON.stringify(rel.manifest), { status: 200 });
      }
      return new Response(new Uint8Array(rel.tarball), { status: 200 });
    }) as typeof fetch,
    restart: async () => ({ restarted: true }),
  });

  const p1 = controller.checkOnIdle([env.room]);
  const p2 = await controller.checkOnIdle([env.room]);
  expect(p2).toEqual({ action: 'deferred', reason: 'in-flight' });
  releaseFetch();
  expect(await p1).toEqual({ action: 'updated', advertisedVersion: '0.3.0-beta.2', targetVersion: '0.3.0-beta.2' });

  // Validate autoUpdateNeedsOwnerSignal produces Part-1 compliant summaries for every failure stage.
  for (const stage of ['fetch-manifest', 'verify-manifest', 'verify-signature', 'downgrade', 'bun-too-old', 'fetch-tarball', 'verify-hash', 'verify-bundle', 'install', 'restart'] as const) {
    const sig = autoUpdateNeedsOwnerSignal({ runningVersion: '0.3.0-beta.1', targetVersion: '0.3.0-beta.2', stage });
    expect(sig.reason).toBe('update-bridge');
    expect(needsOwnerProblem(sig)).toBeUndefined();
  }
  expect(existsSync(join(env.daemonPath, AUTO_UPDATE_STATE))).toBe(true);
});

test('fetch-manifest, fetch-tarball, bad tarballSignature, and install failures all keep old version untouched and emit needs-owner', async () => {
  const kp = generateTestMinisignKeypair();
  const other = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);

  // 1. Manifest fetch 503
  {
    const env = makeFixtureEnv('0.3.0-beta.1');
    writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
    env.advertise('0.3.0-beta.2');
    const notified: string[] = [];
    const res = await runBridgeAutoUpdateCheck([env.room], {
      daemonDir: env.daemonPath,
      binDir: env.binPath,
      home: env.homeDir,
      runningVersion: '0.3.0-beta.1',
      scriptPath: env.launcher,
      pubkey: kp.pubkeyB64,
      manifestUrl: rel.manifestUrl,
      minCheckIntervalMs: 0,
      fetcher: async () => new Response('unavailable', { status: 503 }),
      restart: async () => ({ restarted: true }),
      notifyNeedsOwner: n => { notified.push(n.stage); },
    });
    expect(res).toMatchObject({ action: 'failed', stage: 'fetch-manifest', needsOwnerEmitted: true });
    expect(notified).toEqual(['fetch-manifest']);
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  }

  // 2. Tarball fetch 500
  {
    const env = makeFixtureEnv('0.3.0-beta.1');
    writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
    env.advertise('0.3.0-beta.2');
    const notified: string[] = [];
    const res = await runBridgeAutoUpdateCheck([env.room], {
      daemonDir: env.daemonPath,
      binDir: env.binPath,
      home: env.homeDir,
      runningVersion: '0.3.0-beta.1',
      scriptPath: env.launcher,
      pubkey: kp.pubkeyB64,
      manifestUrl: rel.manifestUrl,
      minCheckIntervalMs: 0,
      fetcher: async input => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === rel.manifestUrl) return new Response(JSON.stringify(rel.manifest), { status: 200 });
        return new Response('err', { status: 500 });
      },
      restart: async () => ({ restarted: true }),
      notifyNeedsOwner: n => { notified.push(n.stage); },
    });
    expect(res).toMatchObject({ action: 'failed', stage: 'fetch-tarball', needsOwnerEmitted: true });
    expect(notified).toEqual(['fetch-tarball']);
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  }

  // 3. Valid manifest signature, matching sha256/sha512, but invalid tarballSignature
  {
    const env = makeFixtureEnv('0.3.0-beta.1');
    writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
    env.advertise('0.3.0-beta.2');
    const badTarSigPayload: BridgeUpdateManifestPayload = {
      kind: BRIDGE_MANIFEST_KIND,
      schema: BRIDGE_MANIFEST_SCHEMA,
      version: '0.3.0-beta.2',
      pub_date: '2026-12-28T06:00:00.000Z',
      url: rel.manifest.url,
      sha256: rel.manifest.sha256,
      sha512: rel.manifest.sha512,
      tarballSignature: signTestMinisign(rel.tarball, other, { version: '0.3.0-beta.2' }),
    };
    const badTarSigManifest: BridgeUpdateManifest = {
      ...badTarSigPayload,
      signature: signTestMinisign(canonicalBridgeManifestBytes(badTarSigPayload), kp, { version: '0.3.0-beta.2' }),
    };
    const { fetcher } = makeFetcher(rel.manifestUrl, badTarSigManifest, rel.manifest.url, rel.tarball);
    expect(() => verifyBridgeTarball(rel.tarball, badTarSigManifest, kp.pubkeyB64)).toThrow('Tarball Minisign signature');
    const notified: string[] = [];
    const res = await runBridgeAutoUpdateCheck([env.room], {
      daemonDir: env.daemonPath,
      binDir: env.binPath,
      home: env.homeDir,
      runningVersion: '0.3.0-beta.1',
      scriptPath: env.launcher,
      pubkey: kp.pubkeyB64,
      manifestUrl: rel.manifestUrl,
      minCheckIntervalMs: 0,
      fetcher,
      restart: async () => ({ restarted: true }),
      notifyNeedsOwner: n => { notified.push(n.stage); },
    });
    expect(res).toMatchObject({ action: 'failed', stage: 'verify-signature', needsOwnerEmitted: true });
    expect(notified).toEqual(['verify-signature']);
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  }

  // 4. Installer failure keeps old version untouched and emits needs-owner
  {
    const env = makeFixtureEnv('0.3.0-beta.1');
    writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
    env.advertise('0.3.0-beta.2');
    const { fetcher } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
    const notified: string[] = [];
    const res = await runBridgeAutoUpdateCheck([env.room], {
      daemonDir: env.daemonPath,
      binDir: env.binPath,
      home: env.homeDir,
      runningVersion: '0.3.0-beta.1',
      scriptPath: env.launcher,
      pubkey: kp.pubkeyB64,
      manifestUrl: rel.manifestUrl,
      minCheckIntervalMs: 0,
      fetcher,
      install: () => { throw new Error('disk full'); },
      restart: async () => ({ restarted: true }),
      notifyNeedsOwner: n => { notified.push(n.stage); },
    });
    expect(res).toMatchObject({ action: 'failed', stage: 'install', error: 'disk full', needsOwnerEmitted: true });
    expect(notified).toEqual(['install']);
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.1.js');
  }
});

test('createSelfRestartHandler schedules clean loop exit for detached/launchd/systemd, refuses unmanaged foreground, and rolls back on spawn failure', async () => {
  const kp = generateTestMinisignKeypair();
  const rel = makeSignedRelease('0.3.0-beta.2', kp);

  // 1. Unmanaged foreground daemon ('none', detached=false) refuses self-restart cleanly -> rolls back + emits needs-owner.
  {
    const env = makeFixtureEnv('0.3.0-beta.1');
    writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
    env.advertise('0.3.0-beta.2');
    const priorLauncher = readFileSync(join(env.binPath, LAUNCHER), 'utf8');
    const { fetcher } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
    const notified: string[] = [];
    let scheduled = false;
    const res = await runBridgeAutoUpdateCheck([env.room], {
      daemonDir: env.daemonPath,
      binDir: env.binPath,
      home: env.homeDir,
      runningVersion: '0.3.0-beta.1',
      scriptPath: env.launcher,
      pubkey: kp.pubkeyB64,
      manifestUrl: rel.manifestUrl,
      minCheckIntervalMs: 0,
      fetcher,
      restart: createSelfRestartHandler({ detached: false, crashRestart: 'none', onSchedule: () => { scheduled = true; } }),
      notifyNeedsOwner: n => { notified.push(n.stage); },
    });
    expect(scheduled).toBe(false);
    expect(res).toMatchObject({ action: 'failed', stage: 'restart', needsOwnerEmitted: true });
    expect(notified).toEqual(['restart']);
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toBe(priorLauncher);
  }

  // 2. Detached daemon schedules self-restart with launcher path; if post-teardown spawn fails, onScheduledRestartFailed rolls back + notifies!
  {
    const env = makeFixtureEnv('0.3.0-beta.1');
    writeAutoUpdatePolicy(env.daemonPath, 'beta', { roomDirs: [env.roomDir] });
    env.advertise('0.3.0-beta.2');
    const priorLauncher = readFileSync(join(env.binPath, LAUNCHER), 'utf8');
    const priorManifest = readFileSync(join(env.binPath, MANIFEST), 'utf8');
    const { fetcher } = makeFetcher(rel.manifestUrl, rel.manifest, rel.manifest.url, rel.tarball);
    const notified: string[] = [];
    let scheduledReq: { launcher: string; reason: string; targetVersion: string } | undefined;
    const controller = createDaemonAutoUpdater({
      daemonDir: env.daemonPath,
      binDir: env.binPath,
      home: env.homeDir,
      runningVersion: '0.3.0-beta.1',
      scriptPath: join(env.binPath, 'meshrooms-0.3.0-beta.1.js'), // Even when started from versioned bundle, successor uses LAUNCHER!
      pubkey: kp.pubkeyB64,
      manifestUrl: rel.manifestUrl,
      minCheckIntervalMs: 0,
      fetcher,
      restart: createSelfRestartHandler({
        detached: true,
        crashRestart: 'keeper',
        onSchedule: req => { scheduledReq = req; },
      }),
      notifyNeedsOwner: n => { notified.push(n.stage); },
    });

    const res = await controller.checkOnIdle([env.room]);
    expect(res).toEqual({ action: 'updated', advertisedVersion: '0.3.0-beta.2', targetVersion: '0.3.0-beta.2' });
    expect(scheduledReq?.launcher).toBe(join(env.binPath, LAUNCHER));
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toContain('meshrooms-0.3.0-beta.2.js');

    // Simulate spawnDaemon throwing in runDaemon's post-finally restart block.
    await controller.onScheduledRestartFailed(new Error('spawn EACCES'));
    expect(readFileSync(join(env.binPath, LAUNCHER), 'utf8')).toBe(priorLauncher);
    expect(readFileSync(join(env.binPath, MANIFEST), 'utf8')).toBe(priorManifest);
    expect(readAutoUpdateState(env.daemonPath)).toMatchObject({ lastOutcome: 'failed', lastError: 'spawn EACCES' });
    expect(notified).toEqual(['restart']);
  }
});
