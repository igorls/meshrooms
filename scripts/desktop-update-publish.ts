#!/usr/bin/env bun
// Publishes a desktop release that installed apps update to (docs/desktop-updates.md).
//
//   bun scripts/desktop-update-publish.ts --version 0.1.0-alpha.10 \
//     [--windows .release/Meshrooms_0.1.0-alpha.10_x64-setup.exe] [--mac .release/Meshrooms_0.1.0-alpha.10_aarch64.app.tar.gz] \
//     [--file .release/Meshrooms_0.1.0-alpha.10_x64-store-setup.exe]... [--notes TEXT] [--dry-run]
//
// 1. Signs each update file with the update key, bound to the version (the app requires it: requireSignedVersion), and
//    checks the signature against the public key built into the app (desktop/src-tauri/tauri.conf.json), so a release
//    signed with any other key, or for another version, never goes out. A run that failed part way is run again as it
//    was: a signature already published for the same bytes and version is kept, and a manifest that already offers this
//    version is written again.
// 2. Stages the site's layout: desktop/releases/<version>/<files>, desktop/releases/<version>/SHA256SUMS.txt, and
//    desktop/<platform>/latest.json, one manifest per platform, so a Windows release never points a Mac at the wrong file.
// 3. Uploads the release files to MESHROOMS_DEPLOY_HOST (ssh), into MESHROOMS_DESKTOP_ROOT (default
//    /var/www/meshrooms-desktop). A file already there with other bytes is refused: published files never change, which
//    the Store's versioned installer URLs require. Updates SHA256SUMS.txt (preserving any platform already published for
//    this version and checking every entry with sha256sum -c on the host), then replaces each platform's manifest, one
//    atomic move each, and reads everything back through the public site.
//
// The update key: TAURI_SIGNING_PRIVATE_KEY (and TAURI_SIGNING_PRIVATE_KEY_PASSWORD) when set; otherwise, on Windows,
// the key sealed to this user account with DPAPI at MESHROOMS_UPDATE_KEY (default ~/.meshrooms-release/updater.key.dpapi).
// The key is passed only to the signer's environment and never printed.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const PLATFORMS = { windows: 'windows-x86_64', mac: 'darwin-aarch64' } as const;
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15'];
export const CHECKSUMS_FILE = 'SHA256SUMS.txt';
const RELEASE_NAME = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

export type Args = { version: string; windows?: string; mac?: string; files: string[]; notes?: string; dryRun: boolean };
export function parseArgs(argv: string[]): Args {
  const args: Args = { version: '', files: [], dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i], value = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${flag} needs a value.`); return v; };
    if (flag === '--version') args.version = value();
    else if (flag === '--windows') args.windows = value();
    else if (flag === '--mac') args.mac = value();
    else if (flag === '--file') args.files.push(value());
    else if (flag === '--notes') args.notes = value();
    else if (flag === '--dry-run') args.dryRun = true;
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(args.version)) throw new Error('Give --version as the app version, like 0.1.0-alpha.10.');
  if (!args.windows && !args.mac) throw new Error('Give --windows and/or --mac: the files installed apps update from.');
  if (args.windows && !args.windows.endsWith('.exe')) throw new Error('--windows takes the NSIS installer (.exe).');
  if (args.mac && !args.mac.endsWith('.app.tar.gz')) throw new Error('--mac takes the update archive (.app.tar.gz) from scripts/macos-release.sh.');
  const seen = new Set<string>();
  for (const file of [args.windows, args.mac, ...args.files].filter((f): f is string => !!f)) {
    const name = basename(file);
    if (!name.includes(`_${args.version}_`)) throw new Error(`${name} is not named for version ${args.version}.`);
    if (!RELEASE_NAME.test(name)) throw new Error(`${name}: use only letters, digits, dots, dashes and underscores.`);
    if (name === CHECKSUMS_FILE || name.endsWith('.sig') || name.endsWith('.upload'))
      throw new Error(`${name}: signatures and ${CHECKSUMS_FILE} are written by this publish step.`);
    if (seen.has(name)) throw new Error(`${name} was given more than once.`);
    seen.add(name);
  }
  if (args.notes !== undefined && (args.notes.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(args.notes))) throw new Error('--notes: plain text, at most 2000 characters.');
  return args;
}

function checkEntryName(name: string) {
  if (!RELEASE_NAME.test(name) || name === '.' || name === '..' || name === CHECKSUMS_FILE || name.endsWith('.upload'))
    throw new Error(`Invalid checksum entry filename: ${name}`);
}

/**
 * Standard `SHA256SUMS.txt` lines (`<64-hex>  <filename>\n`, sorted in ASCII filename order, LF endings), checked by
 * `sha256sum -c`, `shasum -a 256 -c`, and PowerShell `Get-FileHash`.
 */
export function formatChecksums(entries: Iterable<readonly [string, string]> | Readonly<Record<string, string>>): string {
  const pairs = Symbol.iterator in entries ? [...(entries as Iterable<readonly [string, string]>)] : Object.entries(entries);
  if (!pairs.length) throw new Error(`${CHECKSUMS_FILE} needs at least one file.`);
  const seen = new Set<string>();
  const clean = pairs.map(([name, hash]) => {
    checkEntryName(name);
    if (!SHA256_HEX.test(hash)) throw new Error(`Invalid SHA-256 digest for ${name}: ${hash}`);
    if (seen.has(name)) throw new Error(`Duplicate checksum entry: ${name}`);
    seen.add(name);
    return [name, hash] as const;
  });
  clean.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${clean.map(([name, hash]) => `${hash}  ${name}`).join('\n')}\n`;
}

/**
 * Parses a `SHA256SUMS.txt` body (`<64-hex>  <filename>` or `<64-hex> *<filename>`) into `filename -> sha256`, refusing
 * path separators, `.` / `..`, duplicate filenames, or malformed lines.
 */
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) continue;
    const match = /^([a-f0-9]{64}) [ *]([A-Za-z0-9._-]+)$/.exec(line);
    if (!match) throw new Error(`Malformed ${CHECKSUMS_FILE} line: ${line}`);
    const [, hash, name] = match;
    checkEntryName(name);
    if (out.has(name)) throw new Error(`Duplicate ${CHECKSUMS_FILE} entry: ${name}`);
    out.set(name, hash);
  }
  return out;
}

/** The minisign public key inside the app's updater config (base64 of the key file Tauri's signer writes). */
export function publicKey(pubkeyB64: string) {
  const text = Buffer.from(pubkeyB64, 'base64').toString('utf8').split('\n').map(line => line.trim()).filter(Boolean);
  const raw = Buffer.from(text.find(line => !line.startsWith('untrusted comment:')) ?? '', 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error('The updater public key is not a minisign Ed25519 key.');
  return { keyId: raw.subarray(2, 10), key: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw.subarray(10)]), format: 'der', type: 'spki' }) };
}

/**
 * Checks a Tauri updater signature (base64 of a minisign signature) over `data` with the app's key, as the updater does:
 * the key id, the signature over the file's BLAKE2b-512 hash, and the global signature over it and its trusted comment.
 * With `version`, the trusted comment must also name that version, as an app with requireSignedVersion requires.
 */
export function verifySignature(data: Buffer, signatureB64: string, pubkeyB64: string, version?: string): boolean {
  const { keyId, key } = publicKey(pubkeyB64);
  const lines = Buffer.from(signatureB64.trim(), 'base64').toString('utf8').split('\n').map(line => line.replace(/\r$/, ''));
  const sigLine = lines.find((line, i) => i > 0 && !line.startsWith('trusted comment:') && !line.startsWith('untrusted comment:') && line.trim());
  const trusted = lines.find(line => line.startsWith('trusted comment: '));
  const globalLine = trusted ? lines[lines.indexOf(trusted) + 1] : undefined;
  if (!sigLine || !trusted || !globalLine) return false;
  const sig = Buffer.from(sigLine, 'base64');
  if (sig.length !== 74 || !sig.subarray(2, 10).equals(keyId)) return false;
  const algorithm = sig.subarray(0, 2).toString('latin1');
  const signed = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : algorithm === 'Ed' ? data : undefined;
  if (!signed || !verify(null, signed, key, sig.subarray(10))) return false;
  const text = trusted.slice('trusted comment: '.length);
  if (version !== undefined && !text.split('\t').includes(`version:${version}`)) return false;
  return verify(null, Buffer.concat([sig.subarray(10), Buffer.from(text, 'utf8')]), key, Buffer.from(globalLine, 'base64'));
}

export type ManifestChecksums = {
  readonly sha256: string;
  readonly checksumsUrl: string;
  readonly installerSha256?: string;
  /** `false` on archive-only macOS manifests when no sibling `.dmg` installer is published for this version. */
  readonly installer?: boolean;
};

/**
 * The manifest one platform's apps and the hosted download dialog read: Tauri's single-platform updater fields plus
 * `sha256` (of `url`), `installerSha256` (on macOS, of the sibling `.dmg` installer when published, or `installer: false`
 * when archive-only), and `checksumsUrl` (`desktop/releases/<version>/SHA256SUMS.txt`).
 */
export function manifest(
  version: string,
  url: string,
  signature: string,
  notes: string | undefined,
  now: Date,
  checksums?: ManifestChecksums,
) {
  if (checksums) {
    if (!SHA256_HEX.test(checksums.sha256)) throw new Error('Manifest sha256 must be 64 lowercase hex digits.');
    if (checksums.installerSha256 !== undefined && !SHA256_HEX.test(checksums.installerSha256))
      throw new Error('Manifest installerSha256 must be 64 lowercase hex digits.');
    if (checksums.installer === false && checksums.installerSha256 !== undefined)
      throw new Error('Manifest cannot mark installer: false when installerSha256 is set.');
    if (!checksums.checksumsUrl || /\s/.test(checksums.checksumsUrl)) throw new Error('Manifest checksumsUrl must be a URL.');
  }
  return {
    version,
    ...(notes ? { notes } : {}),
    pub_date: now.toISOString(),
    url,
    signature: signature.trim(),
    ...(checksums ? {
      sha256: checksums.sha256,
      ...(checksums.installerSha256 ? { installerSha256: checksums.installerSha256 } : {}),
      ...(checksums.installer === false ? { installer: false } : {}),
      checksumsUrl: checksums.checksumsUrl,
    } : {}),
  };
}

/**
 * Validates the previously published `SHA256SUMS.txt` (`priorText`, if any) against `diskHashes` and `incomingHashes`,
 * allowing `incomingHashes` to restore missing prior files whose bytes match their recorded digest while refusing any
 * missing or altered prior file, and returns the merged `SHA256SUMS.txt`.
 */
export function mergePublishedChecksums(options: {
  readonly priorText?: string;
  readonly diskHashes: ReadonlyMap<string, string>;
  readonly incomingHashes: ReadonlyMap<string, string>;
}): { readonly sums: Map<string, string>; readonly text: string } {
  const prior = options.priorText !== undefined ? parseChecksums(options.priorText) : new Map<string, string>();
  for (const [name, want] of options.incomingHashes) {
    const recorded = prior.get(name);
    if (recorded !== undefined && recorded !== want)
      throw new Error(`${name} is already published in ${CHECKSUMS_FILE} with other bytes; published files never change. Use a new version.`);
    const onDisk = options.diskHashes.get(name);
    if (onDisk !== undefined && onDisk !== want)
      throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
  }
  const afterUpload = new Map<string, string>(options.diskHashes);
  for (const [name, want] of options.incomingHashes) afterUpload.set(name, want);
  for (const [name, recorded] of prior) {
    const current = afterUpload.get(name);
    if (current === undefined)
      throw new Error(`Previously published ${name} in ${CHECKSUMS_FILE} is missing on the host.`);
    if (current !== recorded)
      throw new Error(`Previously published ${name} on the host differs from ${CHECKSUMS_FILE}; published files never change.`);
  }
  const merged = new Map<string, string>([...prior, ...afterUpload]);
  return { sums: merged, text: formatChecksums(merged) };
}

/**
 * Whether `next` may replace the published `current`: only a newer version, so installed apps never go back, or the same
 * one again, for a run that stopped part way.
 */
export function newer(next: string, current: string | undefined) {
  return current === undefined || Bun.semver.order(next, current) >= 0;
}

/** The update key. It is taken out of this process's environment, so only the signer ever gets it. */
export function updateKey(): { key: string; password: string } {
  const fromEnv = process.env.TAURI_SIGNING_PRIVATE_KEY, password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '';
  delete process.env.TAURI_SIGNING_PRIVATE_KEY; delete process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  if (fromEnv) return { key: fromEnv, password };
  if (process.platform !== 'win32') throw new Error('Set TAURI_SIGNING_PRIVATE_KEY: the sealed update key opens only on the Windows account that sealed it.');
  const sealed = process.env.MESHROOMS_UPDATE_KEY ?? join(homedir(), '.meshrooms-release', 'updater.key.dpapi');
  if (!existsSync(sealed)) throw new Error(`No update key at ${sealed}.`);
  const script = "Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes($env:SEALED); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))";
  const run = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, SEALED: sealed }, stdout: 'pipe', stderr: 'pipe' });
  if (run.exitCode !== 0) throw new Error('The update key could not be unsealed on this account.');
  return { key: Buffer.from(run.stdout.toString().trim(), 'base64').toString('utf8'), password };
}

/** Signs `file` for `version`: the version goes into the signature's trusted comment. */
export function sign(file: string, version: string, secret: { key: string; password: string }) {
  rmSync(`${file}.sig`, { force: true });
  const run = Bun.spawnSync(['bun', join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'signer', 'sign', '--app-version', version, file], {
    cwd: ROOT, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: secret.key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: secret.password },
  });
  if (run.exitCode !== 0 || !existsSync(`${file}.sig`)) throw new Error(`Signing ${basename(file)} failed.`);
  return readFileSync(`${file}.sig`, 'utf8').trim();
}

const sha256Buffer = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const sha256 = (file: string) => sha256Buffer(readFileSync(file));
async function ssh(host: string, command: string) {
  // Pass the transaction on stdin so long commands survive Windows command-line limits.
  const proc = Bun.spawn(['ssh', ...SSH_OPTS, host, 'sh -s'], { stdin: Buffer.from(command + '\n'), stdout: 'pipe', stderr: 'pipe' });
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

export type StageOptions = {
  readonly args: Args;
  readonly stage: string;
  readonly origin: string;
  readonly pubkey: string;
  readonly secret: { key: string; password: string };
  readonly now?: Date;
  readonly remoteHashes?: ReadonlyMap<string, string>;
  readonly remoteSignature?: (fileName: string) => Buffer | Promise<Buffer>;
  readonly log?: (line: string) => void;
};

/**
 * Stages `desktop/releases/<version>/` (files, `.sig` files, and `SHA256SUMS.txt`) and `desktop/<platform>/latest.json`.
 * Preserves any platform files already published in `remoteHashes` for `<version>`, while refusing any byte mismatch.
 */
export async function stageRelease(options: StageOptions) {
  const { args, stage, origin, pubkey, secret, now = new Date(), remoteHashes = new Map(), remoteSignature, log = console.log } = options;
  const platforms: Array<[string, string]> = [];
  if (args.windows) platforms.push([PLATFORMS.windows, args.windows]);
  if (args.mac) platforms.push([PLATFORMS.mac, args.mac]);

  rmSync(stage, { recursive: true, force: true });
  const releaseDir = join(stage, 'desktop', 'releases', args.version);
  mkdirSync(releaseDir, { recursive: true });

  for (const file of args.files) {
    const name = basename(file), staged = join(releaseDir, name);
    copyFileSync(file, staged);
    const existing = remoteHashes.get(name);
    if (existing && existing !== sha256(staged))
      throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
  }

  const checksumsUrl = `${origin}/desktop/releases/${args.version}/${CHECKSUMS_FILE}`;
  const manifests: Array<[string, ReturnType<typeof manifest>]> = [];
  for (const [platform, file] of platforms) {
    const name = basename(file), staged = join(releaseDir, name);
    copyFileSync(file, staged);
    const fileHash = sha256(staged);
    const existing = remoteHashes.get(name);
    if (existing && existing !== fileHash)
      throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
    // A signature already published for this file is kept if it fits these bytes and this version: published files never
    // change, and a new signature would differ (its trusted comment has the time).
    const remoteSig = remoteSignature ? await remoteSignature(name) : Buffer.alloc(0);
    let signature: string;
    if (remoteSig.length && verifySignature(readFileSync(staged), remoteSig.toString('utf8'), pubkey, args.version)) {
      signature = remoteSig.toString('utf8').trim();
      writeFileSync(`${staged}.sig`, remoteSig);
      log(`  keeping the published signature of ${name}`);
    } else {
      signature = sign(staged, args.version, secret);
    }
    if (!verifySignature(readFileSync(staged), signature, pubkey, args.version))
      throw new Error(`The signature of ${name} doesn't match the app's update key and version ${args.version}.`);
    const existingSig = remoteHashes.get(`${name}.sig`);
    if (existingSig && existingSig !== sha256(`${staged}.sig`))
      throw new Error(`${name}.sig is already published with other bytes; published files never change. Use a new version.`);

    let installerSha256: string | undefined;
    let hasInstaller = true;
    if (platform === PLATFORMS.mac) {
      const dmgName = name.replace(/\.app\.tar\.gz$/, '.dmg');
      const localDmg = join(releaseDir, dmgName);
      installerSha256 = existsSync(localDmg) ? sha256(localDmg) : remoteHashes.get(dmgName);
      hasInstaller = installerSha256 !== undefined;
      if (!hasInstaller) log(`  note: ${dmgName} was not passed with --file; ${platform}/latest.json marks installer: false`);
    }
    const body = manifest(
      args.version,
      `${origin}/desktop/releases/${args.version}/${name}`,
      signature,
      args.notes,
      now,
      {
        sha256: fileHash,
        ...(installerSha256 ? { installerSha256 } : {}),
        ...(!hasInstaller ? { installer: false } : {}),
        checksumsUrl,
      },
    );
    mkdirSync(join(stage, 'desktop', platform), { recursive: true });
    writeFileSync(join(stage, 'desktop', platform, 'latest.json'), `${JSON.stringify(body, null, 2)}\n`);
    manifests.push([platform, body]);
  }

  const files = [...platforms.flatMap(([, file]) => [basename(file), `${basename(file)}.sig`]), ...args.files.map(file => basename(file))];
  const localHashes = new Map<string, string>();
  for (const name of files) localHashes.set(name, sha256(join(releaseDir, name)));
  const allHashes = new Map<string, string>([...remoteHashes, ...localHashes]);
  const checksumsText = formatChecksums(allHashes);
  writeFileSync(join(releaseDir, CHECKSUMS_FILE), checksumsText);
  return { releaseDir, files, localHashes, manifests, checksumsText };
}

/**
 * POSIX shell transaction run on the deploy host under a desktop-wide exclusive lock (`${root}/desktop/.publish.lock.upload`,
 * `flock` with atomic `mkdir` fallback):
 * 1. Rechecks each target platform's live `latest.json` version inside the lock so an older release finishing last can
 *    never downgrade a newer release.
 * 2. Validates any prior `SHA256SUMS.txt` for `<version>` (allowing retries to restore missing files whose bytes match
 *    their recorded digest while refusing missing or altered prior files), places `*.<runId>.upload` files, and merges
 *    and verifies `SHA256SUMS.txt` with `sha256sum -c`.
 * 3. Derives macOS DMG availability (`installerSha256` vs `installer: false`) from the validated, merged `SHA256SUMS.txt`
 *    at promotion time, then atomically switches each platform's `latest.json`.
 */
export function remoteCommitScript(options: {
  readonly root: string;
  readonly version: string;
  readonly runId: string;
  readonly files: ReadonlyArray<readonly [name: string, sha256: string]>;
  readonly platforms: ReadonlyArray<string>;
  readonly macDmgName?: string;
}): string {
  const { root, version, runId, files, platforms, macDmgName } = options;
  if (!/^[a-f0-9]{8,32}$/.test(runId)) throw new Error(`Invalid publish run id: ${runId}`);
  if (!files.length) throw new Error('Nothing to publish.');
  for (const [name, hash] of files) {
    checkEntryName(name);
    if (!SHA256_HEX.test(hash)) throw new Error(`Invalid SHA-256 for ${name}: ${hash}`);
  }
  if (macDmgName !== undefined) checkEntryName(macDmgName);
  const desktopDir = `${root}/desktop`;
  const releaseDir = `${desktopDir}/releases/${version}`;
  const tempPaths = [
    quote(`${releaseDir}/${CHECKSUMS_FILE}.${runId}.upload`),
    quote(`${releaseDir}/.merged.${runId}.upload`),
    ...files.map(([name]) => quote(`${releaseDir}/${name}.${runId}.upload`)),
    ...platforms.flatMap(platform => [
      quote(`${desktopDir}/${platform}/latest.json.${runId}.upload`),
      quote(`${desktopDir}/${platform}/latest.json.${runId}.promoted.upload`),
    ]),
  ].join(' ');
  const incomingArgs = files.flatMap(([name, hash]) => [quote(name), quote(hash)]).join(' ');
  const platformVersionChecks = platforms
    .map(platform => {
      const target = `${desktopDir}/${platform}/latest.json`;
      return [
        `if [ -f ${quote(target)} ]; then`,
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
        `  ' ${quote(target)})" || check_rc=$?`,
        `  if [ "$check_rc" = 1 ]; then echo "${platform} already offers $cur_ver; publish a newer version." >&2; exit 1; fi`,
        `  if [ "$check_rc" != 0 ]; then echo "The published ${platform} manifest has no valid version." >&2; exit 1; fi`,
        'fi',
      ].join('\n');
    })
    .join('\n');

  const manifestMoves = platforms
    .map(platform => {
      const target = `${desktopDir}/${platform}/latest.json`;
      const upload = `${target}.${runId}.upload`;
      if (platform === PLATFORMS.mac && macDmgName) {
        const promoted = `${target}.${runId}.promoted.upload`;
        return [
          `dmg_sha="$(LC_ALL=C awk -v n=${quote(macDmgName)} '{ sub(/\\r$/, "") } NF && substr($0, 67) == n { print substr($0, 1, 64) }' "$sums_file")"`,
          `LC_ALL=C awk -v dmg="$dmg_sha" '`,
          '  /^  "installerSha256": / || /^  "installer": / {',
          '    if (!done) {',
          '      if (dmg != "") printf "  \\"installerSha256\\": \\"%s\\",\\n", dmg',
          '      else print "  \\"installer\\": false,"',
          '      done = 1',
          '    }',
          '    next',
          '  }',
          '  { print }',
          `' ${quote(upload)} > ${quote(promoted)}`,
          `chmod 0644 ${quote(promoted)} && mv -f ${quote(promoted)} ${quote(target)} && rm -f ${quote(upload)}`,
        ].join('\n');
      }
      return `chmod 0644 ${quote(upload)} && mv -f ${quote(upload)} ${quote(target)}`;
    })
    .join('\n');

  return [
    'set -eu',
    `desktop_dir=${quote(desktopDir)}`,
    `release_dir=${quote(releaseDir)}`,
    `sums_file="$release_dir/${CHECKSUMS_FILE}"`,
    `sums_tmp="$release_dir/${CHECKSUMS_FILE}.${runId}.upload"`,
    `merged_raw="$release_dir/.merged.${runId}.upload"`,
    `lock_file="$desktop_dir/.publish.lock.upload"`,
    `lock_dir="$desktop_dir/.publish.lockdir.upload"`,
    'have_mkdir_lock=0',
    'cleanup() {',
    `  rm -f ${tempPaths}`,
    '  if [ "$have_mkdir_lock" = 1 ]; then rmdir "$lock_dir" 2>/dev/null || true; fi',
    '}',
    'trap cleanup EXIT',
    'if command -v flock >/dev/null 2>&1; then',
    '  exec 9>"$lock_file"',
    '  flock -x -w 120 9 || { echo "Timed out waiting for the release lock." >&2; exit 1; }',
    'else',
    '  tries=0',
    '  while ! mkdir "$lock_dir" 2>/dev/null; do',
    '    tries=$((tries + 1))',
    '    [ "$tries" -lt 1200 ] || { echo "Timed out waiting for the release lock." >&2; exit 1; }',
    '    sleep 0.1',
    '  done',
    '  have_mkdir_lock=1',
    'fi',
    platformVersionChecks,
    'if [ -f "$sums_file" ]; then',
    `  LC_ALL=C awk '`,
    '    { sub(/\\r$/, "") }',
    '    NF == 0 { next }',
    '    {',
    '      sep = substr($0, 65, 2)',
    '      hash = substr($0, 1, 64)',
    '      name = substr($0, 67)',
    '      if ((sep != "  " && sep != " *") || length(hash) != 64 || hash ~ /[^a-f0-9]/) exit 11',
    `      if (length(name) == 0 || name ~ /[^A-Za-z0-9._-]/ || name == "." || name == ".." || name == "${CHECKSUMS_FILE}" || name ~ /\\.upload$/) exit 12`,
    '      if (name in seen) exit 13',
    '      seen[name] = hash',
    '    }',
    `  ' "$sums_file" || { echo "Published ${CHECKSUMS_FILE} is malformed." >&2; exit 1; }`,
    'fi',
    `set -- ${incomingArgs}`,
    'while [ $# -gt 0 ]; do',
    '  name="$1"; want="$2"; shift 2',
    '  target="$release_dir/$name"',
    `  upload="$target.${runId}.upload"`,
    '  if [ -f "$sums_file" ]; then',
    `    prior="$(LC_ALL=C awk -v n="$name" '{ sub(/\\r$/, "") } NF && substr($0, 67) == n { print substr($0, 1, 64) }' "$sums_file")"`,
    '    if [ -n "$prior" ] && [ "$prior" != "$want" ]; then',
    `      echo "$name is already published in ${CHECKSUMS_FILE} with other bytes; published files never change. Use a new version." >&2; exit 1`,
    '    fi',
    '  fi',
    '  if [ -e "$target" ]; then',
    '    [ -f "$target" ] || { echo "$name exists on the host and is not a regular file." >&2; exit 1; }',
    `    have="$(sha256sum < "$target" | awk '{print $1}')"`,
    '    if [ "$have" != "$want" ]; then',
    '      echo "$name is already published with other bytes; published files never change. Use a new version." >&2; exit 1',
    '    fi',
    '  else',
    '    [ -f "$upload" ] || { echo "Missing upload for $name." >&2; exit 1; }',
    `    got="$(sha256sum < "$upload" | awk '{print $1}')"`,
    '    [ "$got" = "$want" ] || { echo "$name arrived damaged." >&2; exit 1; }',
    '  fi',
    'done',
    'if [ -f "$sums_file" ]; then',
    '  while IFS= read -r line; do',
    '    line="${line%$(printf \'\\r\')}"',
    '    [ -n "$line" ] || continue',
    '    p_hash="$(printf \'%s\' "$line" | cut -c1-64)"',
    '    p_name="$(printf \'%s\' "$line" | cut -c67-)"',
    '    is_incoming=0',
    `    set -- ${incomingArgs}`,
    '    while [ $# -gt 0 ]; do',
    '      if [ "$1" = "$p_name" ]; then is_incoming=1; break; fi',
    '      shift 2',
    '    done',
    '    if [ "$is_incoming" = 0 ]; then',
    `      [ -f "$release_dir/$p_name" ] || { echo "Previously published $p_name in ${CHECKSUMS_FILE} is missing on the host." >&2; exit 1; }`,
    `      d_hash="$(sha256sum < "$release_dir/$p_name" | awk '{print $1}')"`,
    `      [ "$d_hash" = "$p_hash" ] || { echo "Previously published $p_name on the host differs from ${CHECKSUMS_FILE}; published files never change." >&2; exit 1; }`,
    '    fi',
    '  done < "$sums_file"',
    'fi',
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
    'if [ -f "$sums_file" ]; then',
    `  (cd "$release_dir" && sha256sum -c "${CHECKSUMS_FILE}" >/dev/null)`,
    'fi',
    ': > "$merged_raw"',
    'if [ -f "$sums_file" ]; then cat "$sums_file" >> "$merged_raw"; printf \'\\n\' >> "$merged_raw"; fi',
    '(',
    '  cd "$release_dir"',
    '  for f in *; do',
    '    [ -f "$f" ] || continue',
    `    case "$f" in "${CHECKSUMS_FILE}"|*.upload) continue ;; esac`,
    '    sha256sum -- "$f"',
    '  done',
    ') >> "$merged_raw"',
    `LC_ALL=C awk '`,
    '  { sub(/\\r$/, "") }',
    '  NF == 0 { next }',
    '  {',
    '    hash = substr($0, 1, 64)',
    '    name = substr($0, 67)',
    '    if ((name in seen) && seen[name] != hash) {',
    '      printf "%s has conflicting SHA-256 digests.\\n", name > "/dev/stderr"',
    '      exit 1',
    '    }',
    '    seen[name] = hash',
    '  }',
    '  END {',
    '    for (name in seen) printf "%s  %s\\n", seen[name], name',
    '  }',
    `' "$merged_raw" | LC_ALL=C sort -k2,2 > "$sums_tmp"`,
    `[ -s "$sums_tmp" ] || { echo "${CHECKSUMS_FILE} would be empty." >&2; exit 1; }`,
    'chmod 0644 "$sums_tmp"',
    `(cd "$release_dir" && sha256sum -c "${CHECKSUMS_FILE}.${runId}.upload" >/dev/null)`,
    'mv -f "$sums_tmp" "$sums_file"',
    manifestMoves,
    'cat "$sums_file"',
  ].filter(Boolean).join('\n');
}

async function published(origin: string, platform: string, fetcher: typeof fetch = fetch): Promise<string | undefined> {
  const response = await fetcher(`${origin}/desktop/${platform}/latest.json`, { headers: { 'cache-control': 'no-cache' } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Reading the published ${platform} manifest answered ${response.status}.`);
  const body = await response.json() as { version?: unknown };
  if (typeof body.version !== 'string') throw new Error(`The published ${platform} manifest has no version.`);
  return body.version;
}

export type PublishReleaseOptions = {
  readonly args: Args;
  readonly origin: string;
  readonly root: string;
  readonly pubkey: string;
  readonly secret: { key: string; password: string };
  readonly stageBase?: string;
  readonly runId?: string;
  readonly now?: Date;
  readonly exec?: (command: string) => Promise<string>;
  readonly upload?: (from: string, to: string) => Promise<void>;
  readonly fetcher?: typeof fetch;
  readonly log?: (line: string) => void;
};

export async function publishRelease(options: PublishReleaseOptions) {
  const {
    args,
    origin,
    root,
    pubkey,
    secret,
    stageBase = join(ROOT, '.release', 'desktop-publish'),
    runId = randomBytes(8).toString('hex'),
    now = new Date(),
    exec,
    upload,
    fetcher = fetch,
    log = console.log,
  } = options;
  if (!args.dryRun && (!exec || !upload)) throw new Error('Set MESHROOMS_DEPLOY_HOST (user@host) to publish, or pass --dry-run.');

  const platforms: Array<[string, string]> = [];
  if (args.windows) platforms.push([PLATFORMS.windows, args.windows]);
  if (args.mac) platforms.push([PLATFORMS.mac, args.mac]);
  for (const [platform] of platforms) {
    const current = await published(origin, platform, fetcher);
    if (!newer(args.version, current)) throw new Error(`${platform} already offers ${current}; publish a newer version.`);
    if (current === args.version) log(`  ${platform} already offers ${current}: publishing it again`);
  }

  const remoteRelease = `${root}/desktop/releases/${args.version}`;
  const priorHashes = new Map<string, string>();
  if (!args.dryRun && exec) {
    const priorSumsPath = quote(`${remoteRelease}/${CHECKSUMS_FILE}`);
    const priorText = await exec(`if [ -f ${priorSumsPath} ]; then cat ${priorSumsPath}; fi`);
    if (priorText.trim()) {
      for (const [name, hash] of parseChecksums(priorText)) priorHashes.set(name, hash);
    }
    const diskOut = await exec(`if [ -d ${quote(remoteRelease)} ]; then cd ${quote(remoteRelease)} && for f in *; do [ -f "$f" ] || continue; case "$f" in *.upload|${CHECKSUMS_FILE}) continue ;; esac; sha256sum -- "$f"; done; fi`);
    for (const [name, hash] of parseChecksums(diskOut)) {
      const recorded = priorHashes.get(name);
      if (recorded && recorded !== hash)
        throw new Error(`Previously published ${name} on the host differs from ${CHECKSUMS_FILE}; published files never change.`);
      priorHashes.set(name, hash);
    }
  }

  const stage = args.dryRun ? join(stageBase, args.version) : join(stageBase, `${args.version}-${runId}`);
  const cleanupStage = !args.dryRun;
  const uploadedTemps: string[] = [];
  try {
    const staged = await stageRelease({
      args,
      stage,
      origin,
      pubkey,
      secret,
      now,
      remoteHashes: priorHashes,
      log,
      remoteSignature: !args.dryRun && exec
        ? async name => {
          const remoteSigPath = quote(`${remoteRelease}/${name}.sig`);
          const b64 = (await exec(`if [ -f ${remoteSigPath} ]; then base64 < ${remoteSigPath} | tr -d '\\r\\n'; fi`)).trim();
          if (b64) return Buffer.from(b64, 'base64');
          // If the .sig file went missing during an interrupted state after latest.json was written, recover the exact
          // recorded signature bytes when they match SHA256SUMS.txt.
          const platform = platforms.find(([, f]) => basename(f) === name)?.[0];
          if (!platform) return Buffer.alloc(0);
          const manifestPath = quote(`${root}/desktop/${platform}/latest.json`);
          const manifestText = (await exec(`if [ -f ${manifestPath} ]; then cat ${manifestPath}; fi`)).trim();
          if (!manifestText) return Buffer.alloc(0);
          try {
            const parsed = JSON.parse(manifestText) as { version?: unknown; signature?: unknown };
            if (parsed.version !== args.version || typeof parsed.signature !== 'string') return Buffer.alloc(0);
            const expectedSigHash = priorHashes.get(`${name}.sig`);
            for (const candidate of [Buffer.from(parsed.signature, 'utf8'), Buffer.from(`${parsed.signature}\n`, 'utf8')]) {
              if (!expectedSigHash || sha256Buffer(candidate) === expectedSigHash) return candidate;
            }
          } catch { /* Ignore unreadable remote manifest; a fresh signature will be checked against SHA256SUMS.txt. */ }
          return Buffer.alloc(0);
        }
        : undefined,
    });

    const { releaseDir, files, localHashes, manifests } = staged;
    log(`staged ${args.version} in ${stage}`);
    for (const name of files) log(`  ${localHashes.get(name)}  ${name}`);
    log(`  ${sha256(join(releaseDir, CHECKSUMS_FILE))}  ${CHECKSUMS_FILE}`);
    if (args.dryRun) return { staged, committedSums: parseChecksums(staged.checksumsText) };

    await exec!(`install -d -m 0755 ${quote(remoteRelease)} ${manifests.map(([platform]) => quote(`${root}/desktop/${platform}`)).join(' ')}`);
    for (const name of files) {
      const local = join(releaseDir, name), want = localHashes.get(name)!, target = `${remoteRelease}/${name}`;
      const have = (await exec!(`if [ -f ${quote(target)} ]; then sha256sum < ${quote(target)}; fi`)).split(/\s+/)[0];
      if (have === want) { log(`  already there: ${name}`); continue; }
      if (have) throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
      const tempTarget = `${target}.${runId}.upload`;
      uploadedTemps.push(tempTarget);
      await upload!(local, tempTarget);
      log(`  uploaded: ${name}`);
    }
    for (const [platform] of manifests) {
      const local = join(stage, 'desktop', platform, 'latest.json');
      const tempTarget = `${root}/desktop/${platform}/latest.json.${runId}.upload`;
      uploadedTemps.push(tempTarget);
      await upload!(local, tempTarget);
    }

    const macDmgName = args.mac ? basename(args.mac).replace(/\.app\.tar\.gz$/, '.dmg') : undefined;
    const committedText = await exec!(remoteCommitScript({
      root,
      version: args.version,
      runId,
      files: [...localHashes.entries()],
      platforms: manifests.map(([platform]) => platform),
      macDmgName,
    }));
    uploadedTemps.length = 0;
    const committedSums = parseChecksums(committedText);
    for (const [name, want] of localHashes) {
      if (committedSums.get(name) !== want) throw new Error(`Committed ${CHECKSUMS_FILE} is missing ${name}.`);
    }
    log(`  committed: ${CHECKSUMS_FILE} (${committedSums.size} files)`);
    for (const [platform] of manifests) log(`  ${platform} now offers ${args.version}`);

    const liveManifests: Array<[string, Record<string, unknown>]> = [];
    for (const [platform] of manifests) {
      const response = await fetcher(`${origin}/desktop/${platform}/latest.json`, { headers: { 'cache-control': 'no-cache' } });
      if (!response.ok) throw new Error(`The public ${platform} manifest doesn't read back (${response.status}).`);
      const live = await response.json();
      if (!live || typeof live !== 'object' || Array.isArray(live))
        throw new Error(`The public ${platform} manifest doesn't read back as an object.`);
      liveManifests.push([platform, live as Record<string, unknown>]);
    }
    for (const name of files) {
      const response = await fetcher(`${origin}/desktop/releases/${args.version}/${name}`, { method: 'HEAD' });
      if (response.status !== 200 || Number(response.headers.get('content-length')) !== statSync(join(releaseDir, name)).size)
        throw new Error(`${name} doesn't read back from the public site (${response.status}).`);
    }
    const checksumsResponse = await fetcher(`${origin}/desktop/releases/${args.version}/${CHECKSUMS_FILE}`, { headers: { 'cache-control': 'no-cache' } });
    if (!checksumsResponse.ok) throw new Error(`The public ${CHECKSUMS_FILE} doesn't read back (${checksumsResponse.status}).`);
    const publicSums = parseChecksums(await checksumsResponse.text());
    for (const [name, want] of committedSums) {
      if (publicSums.get(name) !== want) throw new Error(`The public ${CHECKSUMS_FILE} doesn't carry ${name}'s published SHA-256.`);
    }
    for (const [platform, body] of manifests) {
      const live = liveManifests.find(([p]) => p === platform)?.[1];
      if (!live || typeof live.version !== 'string')
        throw new Error(`The public ${platform} manifest has no version.`);
      if (live.version !== args.version) {
        if (Bun.semver.order(live.version, args.version) > 0) continue;
        throw new Error(`The public ${platform} manifest offers ${live.version} instead of ${args.version}.`);
      }
      const sameCore = live.url === body.url
        && live.signature === body.signature
        && live.sha256 === body.sha256
        && live.checksumsUrl === body.checksumsUrl
        && (live.notes ?? undefined) === body.notes
        && typeof live.pub_date === 'string'
        && live.pub_date.length > 0;
      const expectedDmgSha = platform === PLATFORMS.mac && macDmgName
        ? (publicSums.get(macDmgName) ?? committedSums.get(macDmgName))
        : undefined;
      const sameInstaller = platform === PLATFORMS.mac
        ? (expectedDmgSha
          ? live.installerSha256 === expectedDmgSha && live.installer === undefined
          : live.installer === false && live.installerSha256 === undefined)
        : live.installerSha256 === undefined && live.installer === undefined;
      if (!sameCore || !sameInstaller)
        throw new Error(`The public ${platform} manifest doesn't read back as published.`);
    }
    log(`published ${args.version}: ${origin}/desktop/releases/${args.version}/`);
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
  const config = JSON.parse(readFileSync(join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const pubkey: string = config.plugins?.updater?.pubkey;
  const appVersion: string = config.version;
  if (!pubkey) throw new Error('tauri.conf.json has no updater public key.');
  if (appVersion !== args.version) throw new Error(`This checkout's app is version ${appVersion}, not ${args.version}: publish from the release's commit.`);
  const origin = (process.env.MESHROOMS_PUBLIC_ORIGIN ?? 'https://meshrooms.wormdb.dev').replace(/\/$/, '');
  const root = process.env.MESHROOMS_DESKTOP_ROOT ?? '/var/www/meshrooms-desktop';
  const host = args.dryRun ? '' : (process.env.MESHROOMS_DEPLOY_HOST ?? '');
  if (!args.dryRun && !host) throw new Error('Set MESHROOMS_DEPLOY_HOST (user@host) to publish, or pass --dry-run.');

  const secret = updateKey();
  try {
    await publishRelease({
      args,
      origin,
      root,
      pubkey,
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

if (import.meta.main) main().catch(error => { console.error(`desktop-update-publish: ${error instanceof Error ? error.message : String(error)}`); process.exit(1); });
