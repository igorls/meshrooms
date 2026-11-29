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
// 2. Stages the site's layout: desktop/releases/<version>/<files> and desktop/<platform>/latest.json, one manifest per
//    platform, so a Windows release never points a Mac at the wrong file.
// 3. Uploads the release files to MESHROOMS_DEPLOY_HOST (ssh), into MESHROOMS_DESKTOP_ROOT (default
//    /var/www/meshrooms-desktop). A file already there with other bytes is refused: published files never change, which
//    the Store's versioned installer URLs require. Only then does it replace each platform's manifest, one atomic move
//    each, and read everything back through the public site.
//
// The update key: TAURI_SIGNING_PRIVATE_KEY (and TAURI_SIGNING_PRIVATE_KEY_PASSWORD) when set; otherwise, on Windows,
// the key sealed to this user account with DPAPI at MESHROOMS_UPDATE_KEY (default ~/.meshrooms-release/updater.key.dpapi).
// The key is passed only to the signer's environment and never printed.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const PLATFORMS = { windows: 'windows-x86_64', mac: 'darwin-aarch64' } as const;
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15'];

type Args = { version: string; windows?: string; mac?: string; files: string[]; notes?: string; dryRun: boolean };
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
  for (const file of [args.windows, args.mac, ...args.files].filter((f): f is string => !!f)) {
    if (!basename(file).includes(`_${args.version}_`)) throw new Error(`${basename(file)} is not named for version ${args.version}.`);
    if (!/^[A-Za-z0-9._-]+$/.test(basename(file))) throw new Error(`${basename(file)}: use only letters, digits, dots, dashes and underscores.`);
  }
  if (args.notes !== undefined && (args.notes.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(args.notes))) throw new Error('--notes: plain text, at most 2000 characters.');
  return args;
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

/** The manifest one platform's apps read: Tauri's single-platform format. */
export function manifest(version: string, url: string, signature: string, notes: string | undefined, now: Date) {
  return { version, ...(notes ? { notes } : {}), pub_date: now.toISOString(), url, signature: signature.trim() };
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

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
function ssh(host: string, command: string) {
  const run = Bun.spawnSync(['ssh', ...SSH_OPTS, host, command], { stdout: 'pipe', stderr: 'pipe' });
  if (run.exitCode !== 0) throw new Error(`On the host: ${command.split(' ')[0]} failed: ${run.stderr.toString().trim().slice(0, 300)}`);
  return run.stdout.toString();
}
function scp(host: string, from: string, to: string) {
  const run = Bun.spawnSync(['scp', '-q', ...SSH_OPTS, from, `${host}:${to}`], { stdout: 'pipe', stderr: 'pipe' });
  if (run.exitCode !== 0) throw new Error(`Uploading ${basename(from)} failed: ${run.stderr.toString().trim().slice(0, 300)}`);
}
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function published(origin: string, platform: string): Promise<string | undefined> {
  const response = await fetch(`${origin}/desktop/${platform}/latest.json`, { headers: { 'cache-control': 'no-cache' } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Reading the published ${platform} manifest answered ${response.status}.`);
  const body = await response.json() as { version?: unknown };
  if (typeof body.version !== 'string') throw new Error(`The published ${platform} manifest has no version.`);
  return body.version;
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
  const host = process.env.MESHROOMS_DEPLOY_HOST ?? '';
  if (!args.dryRun && !host) throw new Error('Set MESHROOMS_DEPLOY_HOST (user@host) to publish, or pass --dry-run.');

  const platforms: Array<[string, string]> = [];
  if (args.windows) platforms.push([PLATFORMS.windows, args.windows]);
  if (args.mac) platforms.push([PLATFORMS.mac, args.mac]);
  for (const [platform] of platforms) {
    const current = await published(origin, platform);
    if (!newer(args.version, current)) throw new Error(`${platform} already offers ${current}; publish a newer version.`);
    if (current === args.version) console.log(`  ${platform} already offers ${current}: publishing it again`);
  }

  const stage = join(ROOT, '.release', 'desktop-publish', args.version);
  rmSync(stage, { recursive: true, force: true });
  const releaseDir = join(stage, 'desktop', 'releases', args.version);
  mkdirSync(releaseDir, { recursive: true });
  const secret = updateKey();
  const now = new Date();
  const manifests: Array<[string, ReturnType<typeof manifest>]> = [];
  for (const [platform, file] of platforms) {
    const staged = join(releaseDir, basename(file));
    copyFileSync(file, staged);
    // A signature already published for this file is kept if it fits these bytes and this version: published files never
    // change, and a new signature would differ (its trusted comment has the time).
    const remoteSigPath = quote(`${root}/desktop/releases/${args.version}/${basename(file)}.sig`);
    // Fetched as base64, so the bytes kept are exactly the published ones.
    const remoteSig = host ? Buffer.from(ssh(host, `if [ -f ${remoteSigPath} ]; then base64 -w0 ${remoteSigPath}; fi`).trim(), 'base64') : Buffer.alloc(0);
    let signature: string;
    if (remoteSig.length && verifySignature(readFileSync(staged), remoteSig.toString('utf8'), pubkey, args.version)) {
      signature = remoteSig.toString('utf8').trim();
      writeFileSync(`${staged}.sig`, remoteSig);
      console.log(`  keeping the published signature of ${basename(file)}`);
    } else {
      signature = sign(staged, args.version, secret);
    }
    if (!verifySignature(readFileSync(staged), signature, pubkey, args.version)) throw new Error(`The signature of ${basename(file)} doesn't match the app's update key and version ${args.version}.`);
    const body = manifest(args.version, `${origin}/desktop/releases/${args.version}/${basename(file)}`, signature, args.notes, now);
    mkdirSync(join(stage, 'desktop', platform), { recursive: true });
    writeFileSync(join(stage, 'desktop', platform, 'latest.json'), `${JSON.stringify(body, null, 2)}\n`);
    manifests.push([platform, body]);
  }
  secret.key = '';
  for (const file of args.files) copyFileSync(file, join(releaseDir, basename(file)));
  const files = [...platforms.flatMap(([, file]) => [basename(file), `${basename(file)}.sig`]), ...args.files.map(file => basename(file))];
  console.log(`staged ${args.version} in ${stage}`);
  for (const name of files) console.log(`  ${sha256(join(releaseDir, name))}  ${name}`);
  if (args.dryRun) return;

  const remoteRelease = `${root}/desktop/releases/${args.version}`;
  ssh(host, `install -d -m 0755 ${quote(remoteRelease)} ${manifests.map(([platform]) => quote(`${root}/desktop/${platform}`)).join(' ')}`);
  for (const name of files) {
    const local = join(releaseDir, name), want = sha256(local), target = `${remoteRelease}/${name}`;
    const have = ssh(host, `if [ -e ${quote(target)} ]; then sha256sum ${quote(target)}; fi`).split(/\s+/)[0];
    if (have === want) { console.log(`  already there: ${name}`); continue; }
    if (have) throw new Error(`${name} is already published with other bytes; published files never change. Use a new version.`);
    scp(host, local, `${target}.upload`);
    const got = ssh(host, `chmod 0644 ${quote(`${target}.upload`)} && sha256sum ${quote(`${target}.upload`)}`).split(/\s+/)[0];
    if (got !== want) throw new Error(`${name} arrived damaged.`);
    ssh(host, `mv -n ${quote(`${target}.upload`)} ${quote(target)} && [ ! -e ${quote(`${target}.upload`)} ]`);
    console.log(`  uploaded: ${name}`);
  }
  // Only now that every file is in place do the manifests point at them.
  for (const [platform] of manifests) {
    const local = join(stage, 'desktop', platform, 'latest.json'), target = `${root}/desktop/${platform}/latest.json`;
    scp(host, local, `${target}.upload`);
    ssh(host, `chmod 0644 ${quote(`${target}.upload`)} && mv -f ${quote(`${target}.upload`)} ${quote(target)}`);
    console.log(`  ${platform} now offers ${args.version}`);
  }
  for (const [platform, body] of manifests) {
    const response = await fetch(`${origin}/desktop/${platform}/latest.json`, { headers: { 'cache-control': 'no-cache' } });
    if (!response.ok || JSON.stringify(await response.json()) !== JSON.stringify(body)) throw new Error(`The public ${platform} manifest doesn't read back as published.`);
  }
  for (const name of files) {
    const response = await fetch(`${origin}/desktop/releases/${args.version}/${name}`, { method: 'HEAD' });
    if (response.status !== 200 || Number(response.headers.get('content-length')) !== statSync(join(releaseDir, name)).size)
      throw new Error(`${name} doesn't read back from the public site (${response.status}).`);
  }
  console.log(`published ${args.version}: ${origin}/desktop/releases/${args.version}/`);
}

if (import.meta.main) main().catch(error => { console.error(`desktop-update-publish: ${error instanceof Error ? error.message : String(error)}`); process.exit(1); });
