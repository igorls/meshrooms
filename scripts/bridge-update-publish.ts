#!/usr/bin/env bun
// Publishes a standalone bridge release that opted-in daemons auto-update to (Issue #354 Part 2).
//
//   bun scripts/bridge-update-publish.ts --version 0.3.0-beta.2 \
//     --tarball .release/wormdb-meshrooms-0.3.0-beta.2.tgz \
//     [--min-bun 1.4.5] [--notes TEXT] [--dry-run]
//
// 1. Validates the tarball's contents (@wormdb/meshrooms package.json matching --version, bin/meshrooms.js, and any
//    bundled ui/ files) before signing anything.
// 2. Signs BOTH the release tarball and the canonical bridge manifest payload with the exact same offline Minisign
//    Ed25519 update key as scripts/desktop-update-publish.ts, bound to `version:<version>`, and verifies both
//    signatures plus SHA-256 and SHA-512 against BRIDGE_UPDATE_PUBKEY before staging finishes.
// 3. Stages the site layout:
//      bridge/releases/<version>/<tarball>
//      bridge/releases/<version>/<tarball>.sig
//      bridge/releases/<version>/manifest.json
//      bridge/releases/<version>/manifest.json.sig
//      bridge/releases/<version>/SHA256SUMS.txt
//      bridge/releases/<version>/SHA512SUMS.txt
//      bridge/latest.json
// 4. Uploads to MESHROOMS_DEPLOY_HOST (ssh/scp) into MESHROOMS_BRIDGE_ROOT (default /var/www/meshrooms-bridge),
//    refusing to overwrite previously published bytes or downgrade bridge/latest.json, verifies SHA256SUMS.txt on the
//    host with sha256sum -c, atomically promotes bridge/latest.json, and reads everything back through the public site.
//
// The update key: TAURI_SIGNING_PRIVATE_KEY (and TAURI_SIGNING_PRIVATE_KEY_PASSWORD) when set; otherwise, on Windows,
// the key sealed to this user account with DPAPI at MESHROOMS_UPDATE_KEY (default ~/.meshrooms-release/updater.key.dpapi).
// The key is passed only to the signer's environment and never printed.
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { MIN_BUN_VERSION } from '../server/agent-install';
import {
  BRIDGE_MANIFEST_KIND,
  BRIDGE_MANIFEST_SCHEMA,
  BRIDGE_UPDATE_ORIGIN,
  BRIDGE_UPDATE_PUBKEY,
  canonicalBridgeManifestBytes,
  validateBridgeTarball,
  verifyBridgeManifest,
  verifyBridgeTarball,
  verifyMinisignSignature,
  type BridgeUpdateManifest,
  type BridgeUpdateManifestPayload,
} from '../server/bridge-auto-update';
import { compareVersions, isVersion } from '../src/browser/versions';

const ROOT = resolve(import.meta.dir, '..');
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15'];
export const CHECKSUMS_FILE = 'SHA256SUMS.txt';
export const SHA512SUMS_FILE = 'SHA512SUMS.txt';
const RELEASE_NAME = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const SHA512_HEX = /^[a-f0-9]{128}$/;

export type BridgePublishArgs = {
  version: string;
  tarball: string;
  minBunVersion?: string;
  notes?: string;
  dryRun: boolean;
};

export function parseArgs(argv: string[]): BridgePublishArgs {
  const args: BridgePublishArgs = { version: '', tarball: '', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value.`);
      return next;
    };
    if (flag === '--version') args.version = value();
    else if (flag === '--tarball') args.tarball = value();
    else if (flag === '--min-bun') args.minBunVersion = value();
    else if (flag === '--notes') args.notes = value();
    else if (flag === '--dry-run') args.dryRun = true;
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!isVersion(args.version)) throw new Error('Give --version as a semver bridge version, like 0.3.0-beta.2.');
  if (!args.tarball) throw new Error('Give --tarball: the @wormdb/meshrooms release tarball (.tgz or .tar.gz).');
  const name = basename(args.tarball);
  if (!/\.(?:tgz|tar\.gz)$/.test(name)) throw new Error('--tarball must be a .tgz or .tar.gz archive.');
  if (!name.includes(args.version)) throw new Error(`${name} is not named for version ${args.version}.`);
  if (!RELEASE_NAME.test(name)) throw new Error(`${name}: use only letters, digits, dots, dashes and underscores.`);
  if (name === CHECKSUMS_FILE || name === SHA512SUMS_FILE || name.endsWith('.sig') || name.endsWith('.upload')) {
    throw new Error(`${name}: signatures and checksum files are written by this publish step.`);
  }
  if (args.minBunVersion !== undefined && !isVersion(args.minBunVersion)) {
    throw new Error('--min-bun must be a valid semver version.');
  }
  if (args.notes !== undefined && (args.notes.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(args.notes))) {
    throw new Error('--notes: plain text, at most 2000 characters.');
  }
  return args;
}

function checkEntryName(name: string) {
  if (
    !RELEASE_NAME.test(name)
    || name === '.'
    || name === '..'
    || name === CHECKSUMS_FILE
    || name === SHA512SUMS_FILE
    || name.endsWith('.upload')
  ) {
    throw new Error(`Invalid checksum entry filename: ${name}`);
  }
}

export function formatChecksums(
  entries: Iterable<readonly [string, string]> | Readonly<Record<string, string>>,
  algorithm: 'sha256' | 'sha512' = 'sha256',
): string {
  const pairs = Symbol.iterator in entries ? [...(entries as Iterable<readonly [string, string]>)] : Object.entries(entries);
  const label = algorithm === 'sha256' ? CHECKSUMS_FILE : SHA512SUMS_FILE;
  const pattern = algorithm === 'sha256' ? SHA256_HEX : SHA512_HEX;
  if (!pairs.length) throw new Error(`${label} needs at least one file.`);
  const seen = new Set<string>();
  const clean = pairs.map(([name, hash]) => {
    checkEntryName(name);
    if (!pattern.test(hash)) throw new Error(`Invalid ${algorithm.toUpperCase()} digest for ${name}: ${hash}`);
    if (seen.has(name)) throw new Error(`Duplicate checksum entry: ${name}`);
    seen.add(name);
    return [name, hash] as const;
  });
  clean.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${clean.map(([name, hash]) => `${hash}  ${name}`).join('\n')}\n`;
}

export function parseChecksums(text: string, algorithm: 'sha256' | 'sha512' = 'sha256'): Map<string, string> {
  const out = new Map<string, string>();
  const label = algorithm === 'sha256' ? CHECKSUMS_FILE : SHA512SUMS_FILE;
  const regex = algorithm === 'sha256'
    ? /^([a-f0-9]{64}) [ *]([A-Za-z0-9._-]+)$/
    : /^([a-f0-9]{128}) [ *]([A-Za-z0-9._-]+)$/;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) continue;
    const match = regex.exec(line);
    if (!match) throw new Error(`Malformed ${label} line: ${line}`);
    const [, hash, name] = match;
    checkEntryName(name);
    if (out.has(name)) throw new Error(`Duplicate ${label} entry: ${name}`);
    out.set(name, hash);
  }
  return out;
}

/** Whether `next` may replace the published `current`: newer, or the same version retried after a partial upload. */
export function newer(next: string, current: string | undefined): boolean {
  return current === undefined || compareVersions(next, current) >= 0;
}

/** The update key: scrubbed from process.env immediately so only the signer subprocess receives it. */
export function updateKey(): { key: string; password: string } {
  const fromEnv = process.env.TAURI_SIGNING_PRIVATE_KEY;
  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '';
  delete process.env.TAURI_SIGNING_PRIVATE_KEY;
  delete process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  if (fromEnv) return { key: fromEnv, password };
  if (process.platform !== 'win32') {
    throw new Error('Set TAURI_SIGNING_PRIVATE_KEY: the sealed update key opens only on the Windows account that sealed it.');
  }
  const sealed = process.env.MESHROOMS_UPDATE_KEY ?? join(homedir(), '.meshrooms-release', 'updater.key.dpapi');
  if (!existsSync(sealed)) throw new Error(`No update key at ${sealed}.`);
  const script = "Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes($env:SEALED); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))";
  const run = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, SEALED: sealed },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (run.exitCode !== 0) throw new Error('The update key could not be unsealed on this account.');
  return { key: Buffer.from(run.stdout.toString().trim(), 'base64').toString('utf8'), password };
}

/** Signs `file` for `version` using Tauri's Minisign Ed25519 signer (binding `version:<version>` in trusted comment). */
export function signFile(file: string, version: string, secret: { key: string; password: string }): string {
  rmSync(`${file}.sig`, { force: true });
  const run = Bun.spawnSync(['bun', join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'signer', 'sign', '--app-version', version, file], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: secret.key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: secret.password },
  });
  if (run.exitCode !== 0 || !existsSync(`${file}.sig`)) {
    const detail = run.stderr.toString('utf8').trim();
    throw new Error(`Signing ${basename(file)} failed.${detail ? ` ${detail}` : ''}`);
  }
  return readFileSync(`${file}.sig`, 'utf8').trim();
}

const digestBuf = (algorithm: 'sha256' | 'sha512', buf: Buffer) => createHash(algorithm).update(buf).digest('hex');
const sha256File = (file: string) => digestBuf('sha256', readFileSync(file));
const sha512File = (file: string) => digestBuf('sha512', readFileSync(file));

async function ssh(host: string, command: string) {
  const proc = Bun.spawn(['ssh', ...SSH_OPTS, host, 'sh -s'], { stdin: Buffer.from(`${command}\n`), stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`On the host: ${command.split(/\s+/)[0]} failed: ${stderr.trim().slice(0, 300)}`);
  return stdout;
}
async function scp(host: string, from: string, to: string) {
  const proc = Bun.spawn(['scp', '-q', ...SSH_OPTS, from, `${host}:${to}`], { stdout: 'pipe', stderr: 'pipe' });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`Uploading ${basename(from)} failed: ${stderr.trim().slice(0, 300)}`);
}
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export type StageBridgeOptions = {
  readonly args: BridgePublishArgs;
  readonly stage: string;
  readonly origin: string;
  readonly pubkey: string;
  readonly secret: { key: string; password: string };
  readonly now?: Date;
  readonly allowLoopbackHttp?: boolean;
  readonly remoteHashes?: ReadonlyMap<string, string>;
  readonly remoteSignature?: (fileName: string) => Buffer | Promise<Buffer>;
  readonly remoteManifest?: () => Buffer | Promise<Buffer>;
  readonly signer?: (file: string, version: string, secret: { key: string; password: string }) => string;
  readonly log?: (line: string) => void;
};

/**
 * Validates the bridge tarball, signs both the tarball and the canonical manifest payload with the offline Minisign
 * key, verifies everything against `pubkey`, and writes the staged `bridge/` release tree.
 */
export async function stageBridgeRelease(options: StageBridgeOptions) {
  const {
    args,
    stage,
    origin,
    pubkey,
    secret,
    now = new Date(),
    allowLoopbackHttp = false,
    remoteHashes = new Map(),
    remoteSignature,
    remoteManifest,
    signer = signFile,
    log = console.log,
  } = options;

  if (!existsSync(args.tarball)) throw new Error(`Tarball not found: ${args.tarball}`);
  const tarballBytes = readFileSync(args.tarball);
  // Refuse to sign or stage a broken or wrong-version package.
  validateBridgeTarball(tarballBytes, args.version);

  const tarballName = basename(args.tarball);
  const tarballSha256 = digestBuf('sha256', tarballBytes);
  const tarballSha512 = digestBuf('sha512', tarballBytes);

  rmSync(stage, { recursive: true, force: true });
  const releaseDir = join(stage, 'bridge', 'releases', args.version);
  mkdirSync(releaseDir, { recursive: true });

  const stagedTarball = join(releaseDir, tarballName);
  copyFileSync(args.tarball, stagedTarball);
  const existingTarball = remoteHashes.get(tarballName);
  if (existingTarball && existingTarball !== tarballSha256) {
    throw new Error(`${tarballName} is already published with other bytes; published files never change. Use a new version.`);
  }

  // Sign tarball (or preserve an already-published valid signature on retry).
  const remoteTarballSig = remoteSignature ? await remoteSignature(tarballName) : Buffer.alloc(0);
  let tarballSignature: string;
  if (remoteTarballSig.length && verifyMinisignSignature(tarballBytes, remoteTarballSig.toString('utf8'), pubkey, args.version)) {
    tarballSignature = remoteTarballSig.toString('utf8').trim();
    writeFileSync(`${stagedTarball}.sig`, remoteTarballSig);
    log(`  keeping the published signature of ${tarballName}`);
  } else {
    tarballSignature = signer(stagedTarball, args.version, secret);
    writeFileSync(`${stagedTarball}.sig`, `${tarballSignature}\n`);
  }
  if (!verifyMinisignSignature(tarballBytes, tarballSignature, pubkey, args.version)) {
    throw new Error(`The signature of ${tarballName} does not match the bridge update key and version ${args.version}.`);
  }
  const existingTarballSig = remoteHashes.get(`${tarballName}.sig`);
  if (existingTarballSig && existingTarballSig !== sha256File(`${stagedTarball}.sig`)) {
    throw new Error(`${tarballName}.sig is already published with other bytes; published files never change. Use a new version.`);
  }

  const normalizedOrigin = origin.replace(/\/$/, '');
  const checksumsUrl = `${normalizedOrigin}/bridge/releases/${args.version}/${CHECKSUMS_FILE}`;
  let pubDate = now.toISOString();
  const buildPayload = (date: string): BridgeUpdateManifestPayload => ({
    kind: BRIDGE_MANIFEST_KIND,
    schema: BRIDGE_MANIFEST_SCHEMA,
    version: args.version,
    pub_date: date,
    url: `${normalizedOrigin}/bridge/releases/${args.version}/${tarballName}`,
    sha256: tarballSha256,
    sha512: tarballSha512,
    minBunVersion: args.minBunVersion ?? MIN_BUN_VERSION,
    checksumsUrl,
    ...(args.notes ? { notes: args.notes } : {}),
    tarballSignature,
  });

  // On retry of the same version, preserve an already-published manifest's pub_date when every other field matches.
  if (remoteManifest) {
    const priorRaw = await remoteManifest();
    if (priorRaw.length) {
      try {
        const priorParsed = JSON.parse(priorRaw.toString('utf8')) as { pub_date?: unknown };
        if (typeof priorParsed?.pub_date === 'string' && !Number.isNaN(Date.parse(priorParsed.pub_date))) {
          const candidate = buildPayload(priorParsed.pub_date);
          if (canonicalBridgeManifestBytes(candidate).equals(priorRaw)) {
            pubDate = priorParsed.pub_date;
          }
        }
      } catch { /* Fall through to fresh manifest; immutability checks below still refuse differing bytes. */ }
    }
  }

  const payload = buildPayload(pubDate);
  const canonicalBytes = canonicalBridgeManifestBytes(payload);
  const stagedManifestPayload = join(releaseDir, 'manifest.json');
  writeFileSync(stagedManifestPayload, canonicalBytes);

  const remoteManifestSig = remoteSignature ? await remoteSignature('manifest.json') : Buffer.alloc(0);
  let manifestSignature: string;
  if (remoteManifestSig.length && verifyMinisignSignature(canonicalBytes, remoteManifestSig.toString('utf8'), pubkey, args.version)) {
    manifestSignature = remoteManifestSig.toString('utf8').trim();
    writeFileSync(`${stagedManifestPayload}.sig`, remoteManifestSig);
    log('  keeping the published signature of manifest.json');
  } else {
    manifestSignature = signer(stagedManifestPayload, args.version, secret);
    writeFileSync(`${stagedManifestPayload}.sig`, `${manifestSignature}\n`);
  }
  if (!verifyMinisignSignature(canonicalBytes, manifestSignature, pubkey, args.version)) {
    throw new Error(`The signature of manifest.json does not match the bridge update key and version ${args.version}.`);
  }

  const signedManifest: BridgeUpdateManifest = {
    ...payload,
    signature: manifestSignature,
  };

  // End-to-end self-verification through the exact same verifier the daemon runs.
  const manifestUrl = `${normalizedOrigin}/bridge/latest.json`;
  const verifiedManifest = verifyBridgeManifest(signedManifest, { pubkey, manifestUrl, allowLoopbackHttp });
  verifyBridgeTarball(tarballBytes, verifiedManifest, pubkey);

  writeFileSync(join(stage, 'bridge', 'latest.json'), `${JSON.stringify(verifiedManifest, null, 2)}\n`);

  const releaseFiles = [tarballName, `${tarballName}.sig`, 'manifest.json', 'manifest.json.sig'];
  const sha256Map = new Map<string, string>();
  const sha512Map = new Map<string, string>();
  for (const name of releaseFiles) {
    const filePath = join(releaseDir, name);
    const hash256 = sha256File(filePath);
    const existing = remoteHashes.get(name);
    if (existing && existing !== hash256) {
      throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
    }
    sha256Map.set(name, hash256);
    sha512Map.set(name, sha512File(filePath));
  }

  const checksumsText = formatChecksums(sha256Map, 'sha256');
  const sha512SumsText = formatChecksums(sha512Map, 'sha512');
  writeFileSync(join(releaseDir, CHECKSUMS_FILE), checksumsText);
  writeFileSync(join(releaseDir, SHA512SUMS_FILE), sha512SumsText);

  return {
    releaseDir,
    files: releaseFiles,
    sha256Map,
    sha512Map,
    manifest: verifiedManifest,
    checksumsText,
    sha512SumsText,
  };
}

/**
 * POSIX shell transaction executed on the deploy host under an exclusive lock (`${root}/bridge/.publish.lock.upload`),
 * preventing concurrent downgrades, enforcing immutability of published release files, verifying `SHA256SUMS.txt`
 * with `sha256sum -c`, and atomically promoting `bridge/latest.json`.
 */
export function remoteBridgeCommitScript(options: {
  readonly root: string;
  readonly version: string;
  readonly runId: string;
  readonly files: ReadonlyArray<readonly [name: string, sha256: string]>;
}): string {
  const { root, version, runId, files } = options;
  if (!/^[a-f0-9]{8,32}$/.test(runId)) throw new Error(`Invalid publish run id: ${runId}`);
  if (!files.length) throw new Error('Nothing to publish.');
  for (const [name, hash] of files) {
    checkEntryName(name);
    if (!SHA256_HEX.test(hash)) throw new Error(`Invalid SHA-256 for ${name}: ${hash}`);
  }
  const bridgeDir = `${root}/bridge`;
  const releaseDir = `${bridgeDir}/releases/${version}`;
  const tempPaths = [
    quote(`${releaseDir}/${CHECKSUMS_FILE}.${runId}.upload`),
    quote(`${releaseDir}/${SHA512SUMS_FILE}.${runId}.upload`),
    quote(`${bridgeDir}/latest.json.${runId}.upload`),
    ...files.map(([name]) => quote(`${releaseDir}/${name}.${runId}.upload`)),
  ].join(' ');
  const incomingArgs = files.flatMap(([name, hash]) => [quote(name), quote(hash)]).join(' ');

  return [
    'set -eu',
    `bridge_dir=${quote(bridgeDir)}`,
    `release_dir=${quote(releaseDir)}`,
    `latest_file="$bridge_dir/latest.json"`,
    `latest_upload="$bridge_dir/latest.json.${runId}.upload"`,
    `sums_file="$release_dir/${CHECKSUMS_FILE}"`,
    `sums_upload="$release_dir/${CHECKSUMS_FILE}.${runId}.upload"`,
    `sums512_file="$release_dir/${SHA512SUMS_FILE}"`,
    `sums512_upload="$release_dir/${SHA512SUMS_FILE}.${runId}.upload"`,
    `lock_file="$bridge_dir/.publish.lock.upload"`,
    `lock_dir="$bridge_dir/.publish.lockdir.upload"`,
    'have_mkdir_lock=0',
    'cleanup() {',
    `  rm -f ${tempPaths}`,
    '  if [ "$have_mkdir_lock" = 1 ]; then rmdir "$lock_dir" 2>/dev/null || true; fi',
    '}',
    'trap cleanup EXIT',
    'if command -v flock >/dev/null 2>&1; then',
    '  exec 9>"$lock_file"',
    '  flock -x -w 120 9 || { echo "Timed out waiting for the bridge release lock." >&2; exit 1; }',
    'else',
    '  tries=0',
    '  while ! mkdir "$lock_dir" 2>/dev/null; do',
    '    tries=$((tries + 1))',
    '    [ "$tries" -lt 1200 ] || { echo "Timed out waiting for the bridge release lock." >&2; exit 1; }',
    '    sleep 0.1',
    '  done',
    '  have_mkdir_lock=1',
    'fi',
    'if [ -f "$latest_file" ]; then',
    '  check_rc=0',
    `  cur_ver="$(LC_ALL=C awk -v next_ver=${quote(version)} '`,
    '    function cmp_ids(a, b,   na, nb, pa, pb, n, i, ia, ib, numa, numb) {',
    '      if (a == "" && b == "") return 0',
    '      if (a == "") return 1',
    '      if (b == "") return -1',
    '      na = split(a, pa, ".")',
    '      nb = split(b, pb, ".")',
    '      n = na < nb ? na : nb',
    '      for (i = 1; i <= n; i++) {',
    '        ia = pa[i]; ib = pb[i]',
    '        if (ia == ib) continue',
    '        numa = (ia ~ /^[0-9]+$/)',
    '        numb = (ib ~ /^[0-9]+$/)',
    '        if (numa && numb) {',
    '          sub(/^0+/, "", ia); sub(/^0+/, "", ib)',
    '          if (length(ia) != length(ib)) return length(ia) > length(ib) ? 1 : -1',
    '          if (ia == ib) continue',
    '          return ia > ib ? 1 : -1',
    '        }',
    '        if (numa != numb) return numa ? -1 : 1',
    '        return ia > ib ? 1 : -1',
    '      }',
    '      return na == nb ? 0 : (na > nb ? 1 : -1)',
    '    }',
    '    function semver_cmp(a, b,   da, db, ca, cb, pa, pb, ac, bc, i, va, vb) {',
    '      da = index(a, "-")',
    '      ca = da ? substr(a, 1, da - 1) : a',
    '      pa = da ? substr(a, da + 1) : ""',
    '      db = index(b, "-")',
    '      cb = db ? substr(b, 1, db - 1) : b',
    '      pb = db ? substr(b, db + 1) : ""',
    '      if (split(ca, ac, ".") != 3 || split(cb, bc, ".") != 3) return -2',
    '      for (i = 1; i <= 3; i++) {',
    '        if (ac[i] !~ /^[0-9]+$/ || bc[i] !~ /^[0-9]+$/) return -2',
    '        va = ac[i] + 0; vb = bc[i] + 0',
    '        if (va != vb) return va > vb ? 1 : -1',
    '      }',
    '      return cmp_ids(pa, pb)',
    '    }',
    '    { full = full " " $0 }',
    '    END {',
    '      if (!match(full, /"version"[ \\t\\r\\n]*:[ \\t\\r\\n]*"[^"]+"/)) exit 2',
    '      seg = substr(full, RSTART, RLENGTH)',
    '      sub(/^"version"[ \\t\\r\\n]*:[ \\t\\r\\n]*"/, "", seg)',
    '      sub(/"$/, "", seg)',
    '      c = semver_cmp(next_ver, seg)',
    '      if (c == -2) exit 2',
    '      if (c < 0) { print seg; exit 1 }',
    '    }',
    '  \' "$latest_file")" || check_rc=$?',
    '  if [ "$check_rc" = 1 ]; then echo "bridge already offers $cur_ver; publish a newer version." >&2; exit 1; fi',
    '  if [ "$check_rc" != 0 ]; then echo "The published bridge manifest has no valid version." >&2; exit 1; fi',
    'fi',
    `set -- ${incomingArgs}`,
    'while [ $# -gt 0 ]; do',
    '  name="$1"; want="$2"; shift 2',
    '  target="$release_dir/$name"',
    `  upload="$target.${runId}.upload"`,
    '  if [ -e "$target" ]; then',
    '    [ -f "$target" ] || { echo "$name exists on the host and is not a regular file." >&2; exit 1; }',
    '    have="$(sha256sum < "$target" | awk \'{print $1}\')"',
    '    if [ "$have" != "$want" ]; then',
    '      echo "$name is already published with other bytes; published files never change. Use a new version." >&2; exit 1',
    '    fi',
    '  else',
    '    [ -f "$upload" ] || { echo "Missing upload for $name." >&2; exit 1; }',
    '    got="$(sha256sum < "$upload" | awk \'{print $1}\')"',
    '    [ "$got" = "$want" ] || { echo "$name arrived damaged." >&2; exit 1; }',
    '  fi',
    'done',
    `set -- ${incomingArgs}`,
    'while [ $# -gt 0 ]; do',
    '  name="$1"; shift 2',
    '  target="$release_dir/$name"',
    `  upload="$target.${runId}.upload"`,
    '  if [ -f "$target" ]; then',
    '    rm -f "$upload"',
    '  else',
    '    chmod 0644 "$upload"',
    '    mv -n "$upload" "$target"',
    '    [ ! -e "$upload" ] || { echo "$name was placed concurrently; retry." >&2; exit 1; }',
    '  fi',
    'done',
    'chmod 0644 "$sums_upload" "$sums512_upload" "$latest_upload"',
    `(cd "$release_dir" && sha256sum -c "${CHECKSUMS_FILE}.${runId}.upload" >/dev/null)`,
    'mv -f "$sums_upload" "$sums_file"',
    'mv -f "$sums512_upload" "$sums512_file"',
    'mv -f "$latest_upload" "$latest_file"',
    'cat "$sums_file"',
  ].join('\n');
}

async function publishedVersion(origin: string, fetcher: typeof fetch = fetch): Promise<string | undefined> {
  const response = await fetcher(`${origin.replace(/\/$/, '')}/bridge/latest.json`, { headers: { 'cache-control': 'no-cache' } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Reading the published bridge manifest answered ${response.status}.`);
  const body = await response.json() as { version?: unknown };
  if (!isVersion(body?.version)) throw new Error('The published bridge manifest has no valid version.');
  return body.version;
}

export type PublishBridgeOptions = {
  readonly args: BridgePublishArgs;
  readonly origin: string;
  readonly root: string;
  readonly pubkey: string;
  readonly secret: { key: string; password: string };
  readonly stageBase?: string;
  readonly runId?: string;
  readonly now?: Date;
  readonly allowLoopbackHttp?: boolean;
  readonly signer?: (file: string, version: string, secret: { key: string; password: string }) => string;
  readonly exec?: (command: string) => Promise<string>;
  readonly upload?: (from: string, to: string) => Promise<void>;
  readonly fetcher?: typeof fetch;
  readonly log?: (line: string) => void;
};

export async function publishBridgeRelease(options: PublishBridgeOptions) {
  const {
    args,
    origin,
    root,
    pubkey,
    secret,
    stageBase = join(ROOT, '.release', 'bridge-publish'),
    runId = randomBytes(8).toString('hex'),
    now = new Date(),
    allowLoopbackHttp = false,
    signer,
    exec,
    upload,
    fetcher = fetch,
    log = console.log,
  } = options;
  if (!args.dryRun && (!exec || !upload)) {
    throw new Error('Set MESHROOMS_DEPLOY_HOST (user@host) to publish, or pass --dry-run.');
  }
  const normalizedOrigin = origin.replace(/\/$/, '');

  if (!args.dryRun) {
    const current = await publishedVersion(normalizedOrigin, fetcher);
    if (!newer(args.version, current)) throw new Error(`bridge already offers ${current}; publish a newer version.`);
    if (current === args.version) log(`  bridge already offers ${current}: publishing it again`);
  }

  const remoteRelease = `${root}/bridge/releases/${args.version}`;
  const priorHashes = new Map<string, string>();
  if (!args.dryRun && exec) {
    const priorSumsPath = quote(`${remoteRelease}/${CHECKSUMS_FILE}`);
    const priorText = await exec(`if [ -f ${priorSumsPath} ]; then cat ${priorSumsPath}; fi`);
    if (priorText.trim()) {
      for (const [name, hash] of parseChecksums(priorText, 'sha256')) priorHashes.set(name, hash);
    }
    const diskOut = await exec(
      `if [ -d ${quote(remoteRelease)} ]; then cd ${quote(remoteRelease)} && for f in *; do [ -f "$f" ] || continue; case "$f" in *.upload|${CHECKSUMS_FILE}|${SHA512SUMS_FILE}) continue ;; esac; sha256sum -- "$f"; done; fi`,
    );
    for (const [name, hash] of parseChecksums(diskOut, 'sha256')) {
      const recorded = priorHashes.get(name);
      if (recorded && recorded !== hash) {
        throw new Error(`Previously published ${name} on the host differs from ${CHECKSUMS_FILE}; published files never change.`);
      }
      priorHashes.set(name, hash);
    }
  }

  const stage = args.dryRun ? join(stageBase, args.version) : join(stageBase, `${args.version}-${runId}`);
  const cleanupStage = !args.dryRun;
  const uploadedTemps: string[] = [];

  try {
    const staged = await stageBridgeRelease({
      args,
      stage,
      origin: normalizedOrigin,
      pubkey,
      secret,
      now,
      allowLoopbackHttp,
      remoteHashes: priorHashes,
      signer,
      log,
      remoteSignature: !args.dryRun && exec
        ? async name => {
            const remoteSigPath = quote(`${remoteRelease}/${name}.sig`);
            const b64 = (await exec(`if [ -f ${remoteSigPath} ]; then base64 < ${remoteSigPath} | tr -d '\\r\\n'; fi`)).trim();
            return b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
          }
        : undefined,
      remoteManifest: !args.dryRun && exec
        ? async () => {
            const remoteManifestPath = quote(`${remoteRelease}/manifest.json`);
            const b64 = (await exec(`if [ -f ${remoteManifestPath} ]; then base64 < ${remoteManifestPath} | tr -d '\\r\\n'; fi`)).trim();
            return b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
          }
        : undefined,
    });

    log(`staged bridge ${args.version} in ${stage}`);
    for (const name of staged.files) log(`  ${staged.sha256Map.get(name)}  ${name}`);
    log(`  ${sha256File(join(staged.releaseDir, CHECKSUMS_FILE))}  ${CHECKSUMS_FILE}`);
    log(`  ${sha256File(join(staged.releaseDir, SHA512SUMS_FILE))}  ${SHA512SUMS_FILE}`);
    if (args.dryRun) return { staged, committedSums: parseChecksums(staged.checksumsText, 'sha256') };

    await exec!(`install -d -m 0755 ${quote(remoteRelease)} ${quote(`${root}/bridge`)}`);
    for (const name of staged.files) {
      const local = join(staged.releaseDir, name);
      const want = staged.sha256Map.get(name)!;
      const target = `${remoteRelease}/${name}`;
      const have = (await exec!(`if [ -f ${quote(target)} ]; then sha256sum < ${quote(target)}; fi`)).split(/\s+/)[0];
      if (have === want) { log(`  already there: ${name}`); continue; }
      if (have) throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
      const tempTarget = `${target}.${runId}.upload`;
      uploadedTemps.push(tempTarget);
      await upload!(local, tempTarget);
      log(`  uploaded: ${name}`);
    }

    for (const [local, remote] of [
      [join(staged.releaseDir, CHECKSUMS_FILE), `${remoteRelease}/${CHECKSUMS_FILE}.${runId}.upload`],
      [join(staged.releaseDir, SHA512SUMS_FILE), `${remoteRelease}/${SHA512SUMS_FILE}.${runId}.upload`],
      [join(stage, 'bridge', 'latest.json'), `${root}/bridge/latest.json.${runId}.upload`],
    ] as const) {
      uploadedTemps.push(remote);
      await upload!(local, remote);
    }

    const committedText = await exec!(remoteBridgeCommitScript({
      root,
      version: args.version,
      runId,
      files: [...staged.sha256Map.entries()],
    }));
    uploadedTemps.length = 0;
    const committedSums = parseChecksums(committedText, 'sha256');
    for (const [name, want] of staged.sha256Map) {
      if (committedSums.get(name) !== want) throw new Error(`Committed ${CHECKSUMS_FILE} is missing ${name}.`);
    }
    log(`  committed: ${CHECKSUMS_FILE} (${committedSums.size} files)`);
    log(`  bridge now offers ${args.version}`);

    // Read-back verification through the public site.
    const manifestUrl = `${normalizedOrigin}/bridge/latest.json`;
    const liveResponse = await fetcher(manifestUrl, { headers: { 'cache-control': 'no-cache' } });
    if (!liveResponse.ok) throw new Error(`The public bridge manifest does not read back (${liveResponse.status}).`);
    const liveManifest = verifyBridgeManifest(await liveResponse.json(), { pubkey, manifestUrl, allowLoopbackHttp });
    if (liveManifest.version !== args.version && compareVersions(liveManifest.version, args.version) < 0) {
      throw new Error(`The public bridge manifest offers ${liveManifest.version} instead of ${args.version}.`);
    }
    if (liveManifest.version === args.version) {
      if (liveManifest.sha256 !== staged.manifest.sha256 || liveManifest.sha512 !== staged.manifest.sha512 || liveManifest.signature !== staged.manifest.signature) {
        throw new Error('The public bridge manifest does not match what was published.');
      }
    }
    for (const name of staged.files) {
      const response = await fetcher(`${normalizedOrigin}/bridge/releases/${args.version}/${name}`, { method: 'HEAD' });
      if (response.status !== 200 || Number(response.headers.get('content-length')) !== statSync(join(staged.releaseDir, name)).size) {
        throw new Error(`${name} does not read back from the public site (${response.status}).`);
      }
    }
    const sumsResponse = await fetcher(`${normalizedOrigin}/bridge/releases/${args.version}/${CHECKSUMS_FILE}`, { headers: { 'cache-control': 'no-cache' } });
    if (!sumsResponse.ok) throw new Error(`The public ${CHECKSUMS_FILE} does not read back (${sumsResponse.status}).`);
    const publicSums = parseChecksums(await sumsResponse.text(), 'sha256');
    for (const [name, want] of committedSums) {
      if (publicSums.get(name) !== want) throw new Error(`The public ${CHECKSUMS_FILE} does not carry ${name}'s SHA-256.`);
    }
    log(`published bridge ${args.version}: ${normalizedOrigin}/bridge/releases/${args.version}/`);
    return { staged, committedSums };
  } finally {
    if (uploadedTemps.length && exec) {
      await exec(`rm -f ${uploadedTemps.map(quote).join(' ')}`).catch(() => {});
    }
    if (cleanupStage) rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', 'meshrooms', 'package.json'), 'utf8')) as { version?: string };
  if (pkg.version !== args.version) {
    throw new Error(`This checkout's bridge package is version ${pkg.version}, not ${args.version}: publish from the release's commit.`);
  }
  const tauriConf = JSON.parse(readFileSync(join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const desktopPubkey: string = tauriConf.plugins?.updater?.pubkey;
  if (desktopPubkey && desktopPubkey !== BRIDGE_UPDATE_PUBKEY) {
    throw new Error('BRIDGE_UPDATE_PUBKEY does not match desktop/src-tauri/tauri.conf.json plugins.updater.pubkey.');
  }
  const origin = (process.env.MESHROOMS_PUBLIC_ORIGIN ?? BRIDGE_UPDATE_ORIGIN).replace(/\/$/, '');
  const root = process.env.MESHROOMS_BRIDGE_ROOT ?? '/var/www/meshrooms-bridge';
  const host = args.dryRun ? '' : (process.env.MESHROOMS_DEPLOY_HOST ?? '');
  if (!args.dryRun && !host) throw new Error('Set MESHROOMS_DEPLOY_HOST (user@host) to publish, or pass --dry-run.');

  const secret = updateKey();
  try {
    await publishBridgeRelease({
      args,
      origin,
      root,
      pubkey: BRIDGE_UPDATE_PUBKEY,
      secret,
      ...(host ? {
        exec: command => ssh(host, command),
        upload: (from, to) => scp(host, from, to),
      } : {}),
    });
  } finally {
    secret.key = '';
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(`bridge-update-publish: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
