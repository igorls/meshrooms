import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  BRIDGE_UPDATE_PUBKEY,
  createTarGz,
  parseMinisignPublicKey,
  runBridgeAutoUpdateCheck,
  validateBridgeTarball,
  verifyBridgeManifest,
  verifyBridgeTarball,
  verifyMinisignSignature,
  writeAutoUpdatePolicy,
} from '../server/bridge-auto-update';
import { installBridgeBundle, LAUNCHER, listenClientFile } from '../server/agent-install';
import { BRIDGE_CURRENT_FILE } from '../server/browser-agent';
import {
  CHECKSUMS_FILE,
  formatChecksums,
  newer,
  parseArgs,
  parseChecksums,
  publishBridgeRelease,
  SHA512SUMS_FILE,
  stageBridgeRelease,
} from './bridge-update-publish';

const ROOT = resolve(import.meta.dir, '..');
const dir = mkdtempSync(join(tmpdir(), 'mr-bridge-publish-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Real keys from Tauri's own Minisign signer, matching desktop-update-publish.test.ts.
function tauri(args: string[], env: Record<string, string> = {}) {
  const run = Bun.spawnSync(['bun', join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), ...args], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: 'true', ...env },
  });
  if (run.exitCode !== 0) throw new Error(`tauri ${args.join(' ')}: ${run.stderr.toString()}`);
}

function keypair(name: string) {
  const folder = mkdtempSync(join(dir, `${name}-`));
  const path = join(folder, 'signing.key');
  tauri(['signer', 'generate', '--ci', '-w', path]);
  return { key: readFileSync(path, 'utf8'), pub: readFileSync(`${path}.pub`, 'utf8').trim() };
}

function makeTarballFile(folder: string, version: string, options: { fileName?: string; pkgVersion?: string; bundleBody?: string } = {}) {
  const tarBytes = createTarGz({
    'package/package.json': JSON.stringify({
      name: '@wormdb/meshrooms',
      version: options.pkgVersion ?? version,
      bin: { meshrooms: 'bin/meshrooms.js' },
    }),
    'package/bin/meshrooms.js': options.bundleBody ?? `#!/usr/bin/env bun\nexport async function main() { return ${JSON.stringify(version)}; }\n`,
    'package/bin/meshrooms.listen.js': `export async function listenThroughDaemon() { return 0; } // ${version}\n`,
    'package/ui/index.html': `<!doctype html><title>${version}</title>`,
    'package/ui/assets/app-abc123.js': `console.log(${JSON.stringify(version)});`,
    'package/THIRD_PARTY_LICENSES.txt': 'MIT\n',
  });
  const file = join(folder, options.fileName ?? `wormdb-meshrooms-${version}.tgz`);
  writeFileSync(file, tarBytes);
  return { file, tarBytes };
}

test('parseArgs validates bridge version, tarball naming, min-bun, and notes', () => {
  const ok = parseArgs([
    '--version', '0.3.0-beta.2',
    '--tarball', '.release/wormdb-meshrooms-0.3.0-beta.2.tgz',
    '--min-bun', '1.4.5',
    '--notes', 'Bridge auto-update release',
    '--dry-run',
  ]);
  expect(ok).toEqual({
    version: '0.3.0-beta.2',
    tarball: '.release/wormdb-meshrooms-0.3.0-beta.2.tgz',
    minBunVersion: '1.4.5',
    notes: 'Bridge auto-update release',
    dryRun: true,
  });
  expect(() => parseArgs(['--version', '0.3.0-beta.2'])).toThrow('--tarball');
  expect(() => parseArgs(['--version', 'latest', '--tarball', 'wormdb-meshrooms-latest.tgz'])).toThrow('--version');
  expect(() => parseArgs(['--version', '0.3.0-beta.2', '--tarball', 'wormdb-meshrooms-0.3.0-beta.2.zip'])).toThrow('.tgz or .tar.gz');
  expect(() => parseArgs(['--version', '0.3.0-beta.2', '--tarball', 'wormdb-meshrooms-0.3.0-beta.1.tgz'])).toThrow('not named for version');
  expect(() => parseArgs(['--version', '0.3.0-beta.2', '--tarball', 'wormdb meshrooms-0.3.0-beta.2.tgz'])).toThrow('letters, digits');
  expect(() => parseArgs(['--version', '0.3.0-beta.2', '--tarball', 'wormdb-meshrooms-0.3.0-beta.2.tgz', '--min-bun', 'nope'])).toThrow('--min-bun');
  expect(() => parseArgs(['--version', '0.3.0-beta.2', '--tarball', 'wormdb-meshrooms-0.3.0-beta.2.tgz', '--notes', 'bad\u0007'])).toThrow('plain text');
  expect(() => parseArgs(['--unknown'])).toThrow('Unknown argument');

  expect(newer('0.3.0-beta.2', undefined)).toBe(true);
  expect(newer('0.3.0-beta.2', '0.3.0-beta.1')).toBe(true);
  expect(newer('0.3.0-beta.2', '0.3.0-beta.2')).toBe(true);
  expect(newer('0.3.0-beta.1', '0.3.0-beta.2')).toBe(false);
  expect(newer('0.3.0', '0.3.0-beta.9')).toBe(true);
  expect(parseMinisignPublicKey(BRIDGE_UPDATE_PUBKEY).keyId.length).toBe(8);
});

test('SHA256SUMS.txt and SHA512SUMS.txt formatting and parsing round-trip cleanly and reject invalid entries', () => {
  const sha256A = 'a'.repeat(64), sha256B = 'b'.repeat(64);
  const text256 = formatChecksums([['z.tgz', sha256A], ['a.tgz', sha256B]], 'sha256');
  expect(text256).toBe(`${sha256B}  a.tgz\n${sha256A}  z.tgz\n`);
  expect([...parseChecksums(text256, 'sha256')]).toEqual([['a.tgz', sha256B], ['z.tgz', sha256A]]);

  const sha512A = 'c'.repeat(128);
  const text512 = formatChecksums([['a.tgz', sha512A]], 'sha512');
  expect([...parseChecksums(text512, 'sha512')]).toEqual([['a.tgz', sha512A]]);

  expect(() => formatChecksums([], 'sha256')).toThrow('at least one file');
  expect(() => formatChecksums([['../evil.tgz', sha256A]], 'sha256')).toThrow('Invalid checksum entry');
  expect(() => formatChecksums([['a.tgz', 'short']], 'sha256')).toThrow('Invalid SHA256');
  expect(() => parseChecksums(`${sha256A}  a.tgz\n${sha256B}  a.tgz\n`, 'sha256')).toThrow('Duplicate');
});

test('stageBridgeRelease signs manifest + tarball with real Minisign key, writes checksums, and round-trips through daemon auto-updater', async () => {
  const releaseKey = keypair('bridge-stage');
  const version = '0.3.0-beta.2';
  const origin = 'https://meshrooms.ai';
  const srcDir = mkdtempSync(join(dir, 'stage-src-'));
  const stageDir = join(dir, 'staged-bridge');
  const { file: tarballFile, tarBytes } = makeTarballFile(srcDir, version);

  const staged = await stageBridgeRelease({
    args: parseArgs(['--version', version, '--tarball', tarballFile, '--notes', 'Signed release', '--dry-run']),
    stage: stageDir,
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    now: new Date('2026-12-28T06:30:00Z'),
    log: () => {},
  });

  // Check staged layout and checksums.
  const latestPath = join(stageDir, 'bridge', 'latest.json');
  expect(existsSync(latestPath)).toBe(true);
  const latest = JSON.parse(readFileSync(latestPath, 'utf8'));
  const verifiedManifest = verifyBridgeManifest(latest, { pubkey: releaseKey.pub, manifestUrl: `${origin}/bridge/latest.json` });
  expect(verifiedManifest.version).toBe(version);
  expect(verifiedManifest.sha256).toBe(createHash('sha256').update(tarBytes).digest('hex'));
  expect(verifiedManifest.sha512).toBe(createHash('sha512').update(tarBytes).digest('hex'));
  expect(verifiedManifest.tarballSignature).toBeDefined();
  expect(verifyMinisignSignature(tarBytes, verifiedManifest.tarballSignature!, releaseKey.pub, version)).toBe(true);
  verifyBridgeTarball(tarBytes, verifiedManifest, releaseKey.pub);
  validateBridgeTarball(tarBytes, version);

  const sums256 = parseChecksums(readFileSync(join(staged.releaseDir, CHECKSUMS_FILE), 'utf8'), 'sha256');
  const sums512 = parseChecksums(readFileSync(join(staged.releaseDir, SHA512SUMS_FILE), 'utf8'), 'sha512');
  expect([...sums256.keys()]).toEqual([
    'manifest.json',
    'manifest.json.sig',
    `wormdb-meshrooms-${version}.tgz`,
    `wormdb-meshrooms-${version}.tgz.sig`,
  ]);
  expect([...sums512.keys()]).toEqual([...sums256.keys()]);
  const sha256sumBin = Bun.which('sha256sum');
  if (sha256sumBin) {
    expect(Bun.spawnSync([sha256sumBin, '-c', CHECKSUMS_FILE], { cwd: staged.releaseDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
  }

  // Full publish -> daemon auto-update round-trip!
  const envRoot = mkdtempSync(join(dir, 'rt-env-'));
  const homeDir = join(envRoot, 'home');
  const daemonDir = join(homeDir, '.meshrooms', 'daemon');
  const binDir = join(homeDir, '.meshrooms', 'bin');
  const agentHome = join(homeDir, '.meshrooms', 'agents', 'default');
  const roomDir = join(agentHome, 'browser-agents', '22222222-2222-4222-8222-222222222222');
  mkdirSync(daemonDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(roomDir, 'live'), { recursive: true });
  const initialSrc = join(envRoot, 'initial.js');
  writeFileSync(initialSrc, '#!/usr/bin/env bun\nexport async function main() { return "0.3.0-beta.1"; }\n');
  const installed = installBridgeBundle(initialSrc, '0.3.0-beta.1', binDir);
  writeAutoUpdatePolicy(daemonDir, 'beta', { roomDirs: [roomDir] });
  writeFileSync(join(roomDir, 'live', BRIDGE_CURRENT_FILE), JSON.stringify({ current: version, at: 1 }));

  const stagedFetcher = (async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const localPath = join(stageDir, ...u.pathname.split('/').filter(Boolean));
    if (!existsSync(localPath)) return new Response('not found', { status: 404 });
    return new Response(readFileSync(localPath), { status: 200 });
  }) as typeof fetch;

  let restartedTo = '';
  let restartedLauncher = '';
  const updateRes = await runBridgeAutoUpdateCheck([{ home: agentHome, roomId: '22222222-2222-4222-8222-222222222222', dir: roomDir }], {
    daemonDir,
    binDir,
    home: homeDir,
    runningVersion: '0.3.0-beta.1',
    scriptPath: installed.launcher,
    pubkey: releaseKey.pub,
    manifestUrl: `${origin}/bridge/latest.json`,
    minCheckIntervalMs: 0,
    fetcher: stagedFetcher,
    restart: async req => { restartedTo = req.targetVersion; restartedLauncher = req.launcher; return { restarted: true, scheduled: true }; },
  });
  expect(updateRes).toEqual({ action: 'updated', advertisedVersion: version, targetVersion: version });
  expect(restartedTo).toBe(version);
  expect(restartedLauncher).toBe(join(binDir, LAUNCHER));
  expect(readFileSync(join(binDir, LAUNCHER), 'utf8')).toContain(`meshrooms-${version}.js`);
  expect(readFileSync(join(binDir, LAUNCHER), 'utf8')).toContain(listenClientFile(version));
  expect(existsSync(join(binDir, listenClientFile(version)))).toBe(true);
  expect(existsSync(join(binDir, `ui-${version}`, 'index.html'))).toBe(true);

  // Refuses staging a tarball whose package.json version mismatches --version, or when remoteHashes has different bytes.
  const wrongPkg = makeTarballFile(srcDir, version, { fileName: `wormdb-meshrooms-${version}-bad.tgz`, pkgVersion: '0.3.0-beta.99' });
  await expect(stageBridgeRelease({
    args: parseArgs(['--version', version, '--tarball', wrongPkg.file, '--dry-run']),
    stage: join(dir, 'staged-bad'),
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    log: () => {},
  })).rejects.toThrow('does not match manifest version');

  await expect(stageBridgeRelease({
    args: parseArgs(['--version', version, '--tarball', tarballFile, '--dry-run']),
    stage: join(dir, 'staged-conflict'),
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    remoteHashes: new Map([[`wormdb-meshrooms-${version}.tgz`, 'f'.repeat(64)]]),
    log: () => {},
  })).rejects.toThrow('already published with other bytes');
}, 60_000);

async function runHostShell(shBin: string, command: string) {
  const proc = Bun.spawn([shBin, '-s'], { stdin: Buffer.from(`${command}\n`), stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(stderr.trim() || `remote command exited ${code}`);
  return stdout;
}

test('publishBridgeRelease uploads atomically, supports idempotent retries, advances to newer versions, and refuses downgrades under lock', async () => {
  const shBin = Bun.which('sh'), sha256sumBin = Bun.which('sha256sum');
  if (!shBin || !sha256sumBin) return;

  const releaseKey = keypair('bridge-pub');
  const origin = 'https://meshrooms.ai';
  const srcDir = mkdtempSync(join(dir, 'pub-src-'));
  const hostRoot = mkdtempSync(join(dir, 'pub-host-'));
  const stageBase = mkdtempSync(join(dir, 'pub-stage-'));
  const v2 = '0.3.0-beta.2', v3 = '0.3.0-beta.3';
  const tar2 = makeTarballFile(srcDir, v2);
  const tar3 = makeTarballFile(srcDir, v3);

  const exec = (command: string) => runHostShell(shBin, command);
  const upload = async (from: string, to: string) => {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const localPath = join(hostRoot, ...u.pathname.split('/').filter(Boolean));
    if (!existsSync(localPath) || !statSync(localPath).isFile()) return new Response('not found', { status: 404 });
    const bytes = readFileSync(localPath);
    return new Response(init?.method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: { 'content-length': String(bytes.length) },
    });
  }) as typeof fetch;

  // 1. Initial publish of v2.
  const first = await publishBridgeRelease({
    args: parseArgs(['--version', v2, '--tarball', tar2.file]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload,
    fetcher,
    log: () => {},
  });
  expect(first.staged.manifest.version).toBe(v2);
  const releaseDir2 = join(hostRoot, 'bridge', 'releases', v2);
  expect(readdirSync(releaseDir2).some(name => name.endsWith('.upload'))).toBe(false);
  expect(readdirSync(stageBase)).toEqual([]);
  expect(Bun.spawnSync([sha256sumBin, '-c', CHECKSUMS_FILE], { cwd: releaseDir2, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);

  // 2. Idempotent retry of v2 at a later timestamp preserves published signatures and manifest bytes.
  const retry = await publishBridgeRelease({
    args: parseArgs(['--version', v2, '--tarball', tar2.file]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    now: new Date('2026-12-28T07:00:00Z'),
    exec,
    upload,
    fetcher,
    log: () => {},
  });
  expect(retry.staged.manifest.signature).toBe(first.staged.manifest.signature);
  expect(retry.staged.manifest.tarballSignature).toBe(first.staged.manifest.tarballSignature);

  // 3. Publish newer v3.
  await publishBridgeRelease({
    args: parseArgs(['--version', v3, '--tarball', tar3.file]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload,
    fetcher,
    log: () => {},
  });
  const liveAfterV3 = verifyBridgeManifest(
    JSON.parse(readFileSync(join(hostRoot, 'bridge', 'latest.json'), 'utf8')),
    { pubkey: releaseKey.pub, manifestUrl: `${origin}/bridge/latest.json` },
  );
  expect(liveAfterV3.version).toBe(v3);

  // 4. Attempting to downgrade back to v2 is refused inside the host lock even when initial pre-check sees 404.
  await expect(publishBridgeRelease({
    args: parseArgs(['--version', v2, '--tarball', tar2.file]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload,
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (u.pathname.endsWith('/bridge/latest.json')) return new Response('not found', { status: 404 });
      return fetcher(input, init);
    }) as typeof fetch,
    log: () => {},
  })).rejects.toThrow(`bridge already offers ${v3}`);
  expect(JSON.parse(readFileSync(join(hostRoot, 'bridge', 'latest.json'), 'utf8')).version).toBe(v3);
}, 60_000);
