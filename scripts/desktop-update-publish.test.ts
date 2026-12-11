import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { desktopDownloads } from '../src/browser/desktop-join';
import { CHECKSUMS_FILE, formatChecksums, manifest, mergePublishedChecksums, newer, parseArgs, parseChecksums, publicKey, publishRelease, stageRelease, verifySignature } from './desktop-update-publish';

const ROOT = resolve(import.meta.dir, '..');
const dir = mkdtempSync(join(tmpdir(), 'mr-update-publish-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Real keys and signatures from Tauri's own signer, so the check matches what the updater verifies.
function tauri(args: string[], env: Record<string, string> = {}) {
  const run = Bun.spawnSync(['bun', join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), ...args], {
    cwd: ROOT, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, CI: 'true', ...env },
  });
  if (run.exitCode !== 0) throw new Error(`tauri ${args.join(' ')}: ${run.stderr.toString()}`);
}
function keypair(name: string) {
  const path = join(mkdtempSync(join(dir, `${name}-`)), 'signing.key');
  tauri(['signer', 'generate', '--ci', '-w', path]);
  return { key: readFileSync(path, 'utf8'), pub: readFileSync(`${path}.pub`, 'utf8').trim() };
}
function signed(name: string, data: string, key: string, version?: string) {
  const file = join(dir, name);
  writeFileSync(file, data);
  tauri(['signer', 'sign', ...(version ? ['--app-version', version] : []), file], { TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' });
  return readFileSync(`${file}.sig`, 'utf8');
}

test('a signature from the update key passes the check the updater makes, and nothing else does', () => {
  const ours = keypair('ours'), theirs = keypair('theirs');
  const data = 'Meshrooms installer bytes\n';
  const signature = signed('Meshrooms_1.0.0_x64-setup.exe', data, ours.key);
  expect(verifySignature(Buffer.from(data), signature, ours.pub)).toBe(true);
  // Other bytes, another key, or a damaged signature: refused.
  expect(verifySignature(Buffer.from(`${data}!`), signature, ours.pub)).toBe(false);
  expect(verifySignature(Buffer.from(data), signed('other.exe', data, theirs.key), ours.pub)).toBe(false);
  expect(verifySignature(Buffer.from(data), Buffer.from('not a signature').toString('base64'), ours.pub)).toBe(false);
  const text = Buffer.from(signature, 'base64').toString('utf8');
  // The trusted comment is signed (the untrusted one isn't, so editing that one still passes).
  const edited = text.replace(/^trusted comment: .*$/m, 'trusted comment: timestamp:0\tfile:evil.exe');
  expect(edited).not.toBe(text);
  expect(verifySignature(Buffer.from(data), Buffer.from(edited).toString('base64'), ours.pub)).toBe(false);
  const untrusted = text.replace(/^untrusted comment: .*$/m, 'untrusted comment: anything');
  expect(verifySignature(Buffer.from(data), Buffer.from(untrusted).toString('base64'), ours.pub)).toBe(true);
  // Bound to a version, as the app requires (requireSignedVersion): only that version passes.
  const bound = signed('Meshrooms_1.0.1_x64-setup.exe', data, ours.key, '1.0.1');
  expect(verifySignature(Buffer.from(data), bound, ours.pub, '1.0.1')).toBe(true);
  expect(verifySignature(Buffer.from(data), bound, ours.pub, '9.9.9')).toBe(false);
  expect(verifySignature(Buffer.from(data), bound, ours.pub, '1.0.10')).toBe(false);
  // One signed without a version can't pass as any version's.
  expect(verifySignature(Buffer.from(data), signature, ours.pub, '1.0.0')).toBe(false);
});

test('the app ships a valid update public key', () => {
  const config = JSON.parse(readFileSync(join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  expect(publicKey(config.plugins.updater.pubkey).keyId.length).toBe(8);
  // One manifest per platform, over HTTPS.
  expect(config.plugins.updater.endpoints).toEqual(['https://meshrooms.wormdb.dev/desktop/{{target}}-{{arch}}/latest.json']);
  expect(config.plugins.updater.dangerousInsecureTransportProtocol).toBeUndefined();
  // A tampered manifest can't pass an older release off as newer: the signed version must match the announced one.
  expect(config.plugins.updater.requireSignedVersion).toBe(true);
  expect(config.plugins.updater.allowDowngrades).toBeUndefined();
});

test('arguments name one version, and files built for it', () => {
  const args = parseArgs(['--version', '0.1.0-alpha.10', '--windows', '.release/Meshrooms_0.1.0-alpha.10_x64-setup.exe',
    '--mac', '.release/Meshrooms_0.1.0-alpha.10_aarch64.app.tar.gz', '--file', '.release/Meshrooms_0.1.0-alpha.10_x64-store-setup.exe', '--dry-run']);
  expect(args).toMatchObject({ version: '0.1.0-alpha.10', dryRun: true, files: ['.release/Meshrooms_0.1.0-alpha.10_x64-store-setup.exe'] });
  expect(() => parseArgs(['--version', '0.1.0-alpha.10'])).toThrow('--windows and/or --mac');
  expect(() => parseArgs(['--version', 'latest', '--windows', 'Meshrooms_latest_x64-setup.exe'])).toThrow('--version');
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--windows', '.release/Meshrooms_0.1.0-alpha.9_x64-setup.exe'])).toThrow('not named for version');
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--mac', 'Meshrooms_0.1.0-alpha.10_aarch64.dmg'])).toThrow('.app.tar.gz');
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--windows', 'Meshrooms_0.1.0-alpha.10_x64 setup.exe'])).toThrow('letters, digits');
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--windows', 'Meshrooms_0.1.0-alpha.10_x64-setup.exe', '--file', 'dir/Meshrooms_0.1.0-alpha.10_x64-setup.exe'])).toThrow('more than once');
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--windows', 'Meshrooms_0.1.0-alpha.10_x64-setup.exe', '--file', 'Meshrooms_0.1.0-alpha.10_x64-setup.exe.sig'])).toThrow('written by this publish step');
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--windows', 'Meshrooms_0.1.0-alpha.10_x64-setup.exe', '--notes', 'bell\u0007'])).toThrow('plain text');
  expect(() => parseArgs(['--version'])).toThrow('needs a value');
});

test('a manifest is Tauri\'s single-platform format with verified checksums, and only a newer version (or the same, run again) replaces the published one', () => {
  const at = new Date('2026-11-29T12:00:00Z');
  const sha = 'a'.repeat(64), dmgSha = 'b'.repeat(64), sums = 'https://example.invalid/desktop/releases/0.1.0-alpha.10/SHA256SUMS.txt';
  expect(manifest('0.1.0-alpha.10', 'https://example.invalid/a.exe', 'c2ln\n', undefined, at))
    .toEqual({ version: '0.1.0-alpha.10', pub_date: '2026-11-29T12:00:00.000Z', url: 'https://example.invalid/a.exe', signature: 'c2ln' });
  expect(manifest('0.1.0-alpha.10', 'https://example.invalid/a.app.tar.gz', 'c2ln\n', undefined, at, { sha256: sha, installerSha256: dmgSha, checksumsUrl: sums }))
    .toEqual({
      version: '0.1.0-alpha.10',
      pub_date: '2026-11-29T12:00:00.000Z',
      url: 'https://example.invalid/a.app.tar.gz',
      signature: 'c2ln',
      sha256: sha,
      installerSha256: dmgSha,
      checksumsUrl: sums,
    });
  expect(() => manifest('1.0.0', 'u', 's', undefined, at, { sha256: 'A'.repeat(64), checksumsUrl: sums })).toThrow('64 lowercase hex');
  expect(() => manifest('1.0.0', 'u', 's', undefined, at, { sha256: sha, installerSha256: 'short', checksumsUrl: sums })).toThrow('64 lowercase hex');
  expect(() => manifest('1.0.0', 'u', 's', undefined, at, { sha256: sha, checksumsUrl: '' })).toThrow('checksumsUrl');
  expect(manifest('1.0.0', 'u', 's', 'Fixes', at).notes).toBe('Fixes');
  expect(newer('0.1.0-alpha.10', undefined)).toBe(true);
  expect(newer('0.1.0-alpha.10', '0.1.0-alpha.9')).toBe(true);
  expect(newer('0.1.0-alpha.9', '0.1.0-alpha.10')).toBe(false);
  expect(newer('0.1.0-alpha.10', '0.1.0-alpha.10')).toBe(true); // A run that stopped part way, run again.
  expect(newer('0.1.0', '0.1.0-alpha.10')).toBe(true);
});

test('SHA256SUMS.txt formatting and parsing round-trip cleanly, check with sha256sum/shasum, and refuse bad filenames or digests', () => {
  const sumsDir = join(dir, 'sums');
  rmSync(sumsDir, { recursive: true, force: true });
  const sampleDir = mkdtempSync(join(dir, 'sums-'));
  const winName = 'Meshrooms_0.1.0-alpha.12_x64-setup.exe';
  const dmgName = 'Meshrooms_0.1.0-alpha.12_aarch64.dmg';
  writeFileSync(join(sampleDir, winName), 'windows installer payload\n');
  writeFileSync(join(sampleDir, dmgName), 'macos dmg payload\n');
  const winHash = createHash('sha256').update('windows installer payload\n').digest('hex');
  const dmgHash = createHash('sha256').update('macos dmg payload\n').digest('hex');

  const text = formatChecksums([[winName, winHash], [dmgName, dmgHash]]);
  expect(text).toBe(`${dmgHash}  ${dmgName}\n${winHash}  ${winName}\n`);
  expect([...parseChecksums(text)]).toEqual([[dmgName, dmgHash], [winName, winHash]]);
  expect([...parseChecksums(`${dmgHash} *${dmgName}\r\n${winHash}  ${winName}\r\n`)]).toEqual([[dmgName, dmgHash], [winName, winHash]]);

  writeFileSync(join(sampleDir, CHECKSUMS_FILE), text);
  for (const [bin, args] of [['sha256sum', ['-c', CHECKSUMS_FILE]], ['shasum', ['-a', '256', '-c', CHECKSUMS_FILE]]] as const) {
    const exe = Bun.which(bin);
    if (!exe) continue;
    // Strawberry Perl ships shasum as a batch wrapper around the Perl script.
    const verifier = bin === 'shasum' && /\.(bat|cmd)$/i.test(exe) ? ['perl', '-x', exe] : [exe];
    expect(Bun.spawnSync([...verifier, ...args], { cwd: sampleDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
    rmSync(join(sampleDir, dmgName));
    expect(Bun.spawnSync([...verifier, ...args.slice(0, -1), '--ignore-missing', CHECKSUMS_FILE], { cwd: sampleDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
    writeFileSync(join(sampleDir, dmgName), 'macos dmg payload\n');
  }

  expect(() => formatChecksums([])).toThrow('at least one file');
  for (const badName of ['', '.', '..', '../evil.exe', 'dir/a.exe', CHECKSUMS_FILE, 'a.exe.upload', 'bad name.exe']) {
    expect(() => formatChecksums([[badName, winHash]])).toThrow();
    expect(() => parseChecksums(`${winHash}  ${badName}\n`)).toThrow();
  }
  for (const badHash of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)]) {
    expect(() => formatChecksums([[winName, badHash]])).toThrow();
    expect(() => parseChecksums(`${badHash}  ${winName}\n`)).toThrow();
  }
  expect(() => formatChecksums([[winName, winHash], [winName, dmgHash]])).toThrow('Duplicate');
  expect(() => parseChecksums(`${winHash}  ${winName}\n${dmgHash}  ${winName}\n`)).toThrow('Duplicate');
  expect(() => parseChecksums(`${winHash} ${winName}\n`)).toThrow('Malformed');
});

test('staging writes SHA256SUMS.txt, links both platform manifests with the right installer hashes, and preserves split-platform publishes', async () => {
  const releaseKey = keypair('stage');
  const version = '0.1.0-alpha.12';
  const srcDir = mkdtempSync(join(dir, 'stage-src-'));
  const winFile = join(srcDir, `Meshrooms_${version}_x64-setup.exe`);
  const storeFile = join(srcDir, `Meshrooms_${version}_x64-store-setup.exe`);
  const macTar = join(srcDir, `Meshrooms_${version}_aarch64.app.tar.gz`);
  const macDmg = join(srcDir, `Meshrooms_${version}_aarch64.dmg`);
  writeFileSync(winFile, 'windows setup bytes');
  writeFileSync(storeFile, 'windows store setup bytes');
  writeFileSync(macTar, 'macos update archive bytes');
  writeFileSync(macDmg, 'macos disk image bytes');
  const sha = (data: string) => createHash('sha256').update(data).digest('hex');

  const origin = 'https://meshrooms.wormdb.dev';
  const stageDir = join(dir, 'staged-all');
  const staged = await stageRelease({
    args: parseArgs(['--version', version, '--windows', winFile, '--mac', macTar, '--file', macDmg, '--file', storeFile, '--dry-run']),
    stage: stageDir,
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    now: new Date('2026-12-08T12:00:00Z'),
    log: () => {},
  });

  const parsedSums = parseChecksums(readFileSync(join(staged.releaseDir, CHECKSUMS_FILE), 'utf8'));
  expect([...parsedSums.keys()]).toEqual([
    `Meshrooms_${version}_aarch64.app.tar.gz`,
    `Meshrooms_${version}_aarch64.app.tar.gz.sig`,
    `Meshrooms_${version}_aarch64.dmg`,
    `Meshrooms_${version}_x64-setup.exe`,
    `Meshrooms_${version}_x64-setup.exe.sig`,
    `Meshrooms_${version}_x64-store-setup.exe`,
  ]);
  expect(parsedSums.get(`Meshrooms_${version}_x64-setup.exe`)).toBe(sha('windows setup bytes'));
  expect(parsedSums.get(`Meshrooms_${version}_aarch64.app.tar.gz`)).toBe(sha('macos update archive bytes'));
  expect(parsedSums.get(`Meshrooms_${version}_aarch64.dmg`)).toBe(sha('macos disk image bytes'));
  const sha256sumBin = Bun.which('sha256sum');
  if (sha256sumBin) {
    expect(Bun.spawnSync([sha256sumBin, '-c', CHECKSUMS_FILE], { cwd: staged.releaseDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
  }

  const winManifest = JSON.parse(readFileSync(join(stageDir, 'desktop', 'windows-x86_64', 'latest.json'), 'utf8'));
  const macManifest = JSON.parse(readFileSync(join(stageDir, 'desktop', 'darwin-aarch64', 'latest.json'), 'utf8'));
  expect(winManifest.sha256).toBe(sha('windows setup bytes'));
  expect(winManifest.installerSha256).toBeUndefined();
  expect(winManifest.installer).toBeUndefined();
  expect(winManifest.checksumsUrl).toBe(`${origin}/desktop/releases/${version}/${CHECKSUMS_FILE}`);
  expect(macManifest.sha256).toBe(sha('macos update archive bytes'));
  expect(macManifest.installerSha256).toBe(sha('macos disk image bytes'));
  expect(macManifest.installer).toBeUndefined();
  expect(macManifest.checksumsUrl).toBe(`${origin}/desktop/releases/${version}/${CHECKSUMS_FILE}`);

  // End-to-end writer -> reader check across both shared hosted room origins.
  for (const readerOrigin of ['https://meshrooms.wormdb.dev', 'https://meshrooms.ai']) {
    const found = await desktopDownloads(readerOrigin, async url => ({
      ok: true,
      json: async () => (url.endsWith('/windows-x86_64/latest.json') ? winManifest : macManifest),
    }));
    expect(found).toEqual({
      windows: {
        version,
        url: `${readerOrigin}/desktop/releases/${version}/Meshrooms_${version}_x64-setup.exe`,
        sha256: sha('windows setup bytes'),
        checksumsUrl: `${readerOrigin}/desktop/releases/${version}/${CHECKSUMS_FILE}`,
      },
      mac: {
        version,
        url: `${readerOrigin}/desktop/releases/${version}/Meshrooms_${version}_aarch64.dmg`,
        sha256: sha('macos disk image bytes'),
        checksumsUrl: `${readerOrigin}/desktop/releases/${version}/${CHECKSUMS_FILE}`,
      },
    });
  }

  // Archive-only macOS publish (no DMG passed or on host): marks installer: false so the reader does not offer a 404 DMG.
  const archiveOnlyStage = join(dir, 'staged-archive-only');
  await stageRelease({
    args: parseArgs(['--version', version, '--mac', macTar, '--dry-run']),
    stage: archiveOnlyStage,
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    log: () => {},
  });
  const archiveOnlyMacManifest = JSON.parse(readFileSync(join(archiveOnlyStage, 'desktop', 'darwin-aarch64', 'latest.json'), 'utf8'));
  expect(archiveOnlyMacManifest.sha256).toBe(sha('macos update archive bytes'));
  expect(archiveOnlyMacManifest.installerSha256).toBeUndefined();
  expect(archiveOnlyMacManifest.installer).toBe(false);
  expect(await desktopDownloads(origin, async url => ({
    ok: true,
    json: async () => (url.endsWith('/windows-x86_64/latest.json') ? winManifest : archiveOnlyMacManifest),
  }))).toEqual({
    windows: {
      version,
      url: `${origin}/desktop/releases/${version}/Meshrooms_${version}_x64-setup.exe`,
      sha256: sha('windows setup bytes'),
      checksumsUrl: `${origin}/desktop/releases/${version}/${CHECKSUMS_FILE}`,
    },
  });

  // Split-platform publish: Windows already published on the host; macOS run preserves Windows entries and refuses altered bytes.
  const remoteHashes = new Map<string, string>([
    [`Meshrooms_${version}_x64-setup.exe`, sha('windows setup bytes')],
    [`Meshrooms_${version}_x64-setup.exe.sig`, parsedSums.get(`Meshrooms_${version}_x64-setup.exe.sig`)!],
  ]);
  const split = await stageRelease({
    args: parseArgs(['--version', version, '--mac', macTar, '--file', macDmg, '--dry-run']),
    stage: join(dir, 'staged-split'),
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    remoteHashes,
    log: () => {},
  });
  expect(parseChecksums(split.checksumsText).get(`Meshrooms_${version}_x64-setup.exe`)).toBe(sha('windows setup bytes'));
  expect(parseChecksums(split.checksumsText).get(`Meshrooms_${version}_aarch64.dmg`)).toBe(sha('macos disk image bytes'));

  await expect(stageRelease({
    args: parseArgs(['--version', version, '--windows', winFile, '--dry-run']),
    stage: join(dir, 'staged-conflict'),
    origin,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    remoteHashes: new Map([[`Meshrooms_${version}_x64-setup.exe`, 'f'.repeat(64)]]),
    log: () => {},
  })).rejects.toThrow('already published with other bytes');
});

test('prior SHA256SUMS.txt validation refuses missing or altered prior files and lets retries restore matching missing bytes', () => {
  const winName = 'Meshrooms_0.1.0_x64-setup.exe', macName = 'Meshrooms_0.1.0_aarch64.app.tar.gz';
  const winHash = 'a'.repeat(64), macHash = 'b'.repeat(64);
  const priorText = formatChecksums([[winName, winHash]]);

  // Normal later platform publish with prior file intact on disk merges both.
  const merged = mergePublishedChecksums({
    priorText,
    diskHashes: new Map([[winName, winHash]]),
    incomingHashes: new Map([[macName, macHash]]),
  });
  expect([...merged.sums]).toEqual([[winName, winHash], [macName, macHash]]);

  // Missing prior installer during another platform's publish is refused.
  expect(() => mergePublishedChecksums({
    priorText,
    diskHashes: new Map(),
    incomingHashes: new Map([[macName, macHash]]),
  })).toThrow(`Previously published ${winName} in ${CHECKSUMS_FILE} is missing`);

  // Altered prior installer on disk is refused.
  expect(() => mergePublishedChecksums({
    priorText,
    diskHashes: new Map([[winName, 'c'.repeat(64)]]),
    incomingHashes: new Map([[macName, macHash]]),
  })).toThrow(`Previously published ${winName} on the host differs`);

  // Retry restoring missing bytes that match the previously published digest succeeds.
  const restored = mergePublishedChecksums({
    priorText,
    diskHashes: new Map(),
    incomingHashes: new Map([[winName, winHash]]),
  });
  expect([...restored.sums]).toEqual([[winName, winHash]]);

  // Retry attempting to replace missing bytes with a different digest is refused.
  expect(() => mergePublishedChecksums({
    priorText,
    diskHashes: new Map(),
    incomingHashes: new Map([[winName, 'd'.repeat(64)]]),
  })).toThrow('already published in SHA256SUMS.txt with other bytes');
});

async function runHostShell(shBin: string, command: string) {
  const proc = Bun.spawn([shBin, '-s'], { stdin: Buffer.from(command + '\n'), stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(stderr.trim() || `remote command exited ${code}`);
  return stdout;
}

test('overlapping Windows and macOS publishes serialize their merge, validate prior checksums, and let retries restore missing files', async () => {
  const shBin = Bun.which('sh'), sha256sumBin = Bun.which('sha256sum');
  if (!shBin || !sha256sumBin) return;

  const releaseKey = keypair('concurrent');
  const version = '0.1.0-alpha.13';
  const origin = 'https://meshrooms.wormdb.dev';
  const srcDir = mkdtempSync(join(dir, 'pub-src-'));
  const hostRoot = mkdtempSync(join(dir, 'pub-host-'));
  const stageBase = mkdtempSync(join(dir, 'pub-stage-'));
  const winFile = join(srcDir, `Meshrooms_${version}_x64-setup.exe`);
  const storeFile = join(srcDir, `Meshrooms_${version}_x64-store-setup.exe`);
  const macTar = join(srcDir, `Meshrooms_${version}_aarch64.app.tar.gz`);
  const macDmg = join(srcDir, `Meshrooms_${version}_aarch64.dmg`);
  writeFileSync(winFile, 'concurrent windows installer payload');
  writeFileSync(storeFile, 'concurrent windows store payload');
  writeFileSync(macTar, 'concurrent macos archive payload');
  writeFileSync(macDmg, 'concurrent macos dmg payload');
  const sha = (data: string) => createHash('sha256').update(data).digest('hex');

  const exec = (command: string) => runHostShell(shBin, command);
  const upload = async (from: string, to: string) => {
    // Delay slightly mid-upload so concurrent publishers overlap in flight before contending on the release lock.
    await Bun.sleep(25);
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

  // 1. Overlapping Windows and macOS publishes of the same version preserve every digest and leave no temporary uploads.
  await Promise.all([
    publishRelease({
      args: parseArgs(['--version', version, '--windows', winFile, '--file', storeFile]),
      origin,
      root: hostRoot,
      pubkey: releaseKey.pub,
      secret: { key: releaseKey.key, password: '' },
      stageBase,
      exec,
      upload,
      fetcher,
      log: () => {},
    }),
    publishRelease({
      args: parseArgs(['--version', version, '--mac', macTar, '--file', macDmg]),
      origin,
      root: hostRoot,
      pubkey: releaseKey.pub,
      secret: { key: releaseKey.key, password: '' },
      stageBase,
      exec,
      upload,
      fetcher,
      log: () => {},
    }),
  ]);

  const hostReleaseDir = join(hostRoot, 'desktop', 'releases', version);
  const hostEntries = readdirSync(hostReleaseDir).filter(name => !name.startsWith('.'));
  expect(hostEntries.some(name => name.endsWith('.upload'))).toBe(false);
  expect(readdirSync(stageBase)).toEqual([]);

  const initialSumsText = readFileSync(join(hostReleaseDir, CHECKSUMS_FILE), 'utf8');
  const mergedSums = parseChecksums(initialSumsText);
  expect([...mergedSums.keys()]).toEqual([
    `Meshrooms_${version}_aarch64.app.tar.gz`,
    `Meshrooms_${version}_aarch64.app.tar.gz.sig`,
    `Meshrooms_${version}_aarch64.dmg`,
    `Meshrooms_${version}_x64-setup.exe`,
    `Meshrooms_${version}_x64-setup.exe.sig`,
    `Meshrooms_${version}_x64-store-setup.exe`,
  ]);
  expect(Bun.spawnSync([sha256sumBin, '-c', CHECKSUMS_FILE], { cwd: hostReleaseDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
  expect(await desktopDownloads(origin, fetcher)).toEqual({
    windows: {
      version,
      url: `${origin}/desktop/releases/${version}/Meshrooms_${version}_x64-setup.exe`,
      sha256: sha('concurrent windows installer payload'),
      checksumsUrl: `${origin}/desktop/releases/${version}/${CHECKSUMS_FILE}`,
    },
    mac: {
      version,
      url: `${origin}/desktop/releases/${version}/Meshrooms_${version}_aarch64.dmg`,
      sha256: sha('concurrent macos dmg payload'),
      checksumsUrl: `${origin}/desktop/releases/${version}/${CHECKSUMS_FILE}`,
    },
  });

  // 2. If a previously published Windows installer (and its .sig) disappears on disk, a macOS publish refuses before
  //    dropping its checksum or switching latest.json, while a Windows retry restores the missing bytes matching SHA256SUMS.txt.
  rmSync(join(hostReleaseDir, `Meshrooms_${version}_x64-setup.exe`));
  rmSync(join(hostReleaseDir, `Meshrooms_${version}_x64-setup.exe.sig`));
  await expect(publishRelease({
    args: parseArgs(['--version', version, '--mac', macTar, '--file', macDmg]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload,
    fetcher,
    log: () => {},
  })).rejects.toThrow('is missing on the host');
  expect(readFileSync(join(hostReleaseDir, CHECKSUMS_FILE), 'utf8')).toBe(initialSumsText);

  await publishRelease({
    args: parseArgs(['--version', version, '--windows', winFile]),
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
  expect(readFileSync(join(hostReleaseDir, CHECKSUMS_FILE), 'utf8')).toBe(initialSumsText);
  expect(Bun.spawnSync([sha256sumBin, '-c', CHECKSUMS_FILE], { cwd: hostReleaseDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);

  // 3. If a previously published file was altered on disk, publishing refuses rather than replacing its recorded checksum.
  writeFileSync(join(hostReleaseDir, `Meshrooms_${version}_aarch64.dmg`), 'tampered dmg payload');
  await expect(publishRelease({
    args: parseArgs(['--version', version, '--windows', winFile]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload,
    fetcher,
    log: () => {},
  })).rejects.toThrow('differs from SHA256SUMS.txt');
  expect(readFileSync(join(hostReleaseDir, CHECKSUMS_FILE), 'utf8')).toBe(initialSumsText);
}, 60_000);

test('overlapping cross-version publishes never downgrade latest.json under either completion order', async () => {
  const shBin = Bun.which('sh'), sha256sumBin = Bun.which('sha256sum');
  if (!shBin || !sha256sumBin) return;

  const releaseKey = keypair('cross-ver');
  const origin = 'https://meshrooms.wormdb.dev';
  const srcDir = mkdtempSync(join(dir, 'ver-src-'));
  const older = '0.1.0-alpha.9', newerVer = '0.1.0-alpha.10', finalVer = '0.1.0';
  const olderExe = join(srcDir, `Meshrooms_${older}_x64-setup.exe`);
  const newerExe = join(srcDir, `Meshrooms_${newerVer}_x64-setup.exe`);
  const finalExe = join(srcDir, `Meshrooms_${finalVer}_x64-setup.exe`);
  writeFileSync(olderExe, 'alpha 9 installer');
  writeFileSync(newerExe, 'alpha 10 installer');
  writeFileSync(finalExe, 'final 0.1.0 installer');
  const sha = (data: string) => createHash('sha256').update(data).digest('hex');

  const exec = (command: string) => runHostShell(shBin, command);
  const makeHost = () => {
    const hostRoot = mkdtempSync(join(dir, 'ver-host-'));
    const stageBase = mkdtempSync(join(dir, 'ver-stage-'));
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
    return { hostRoot, stageBase, fetcher };
  };

  // Both orders synchronize after both runs pass the initial `published()` check and upload their manifests.
  for (const olderCommitsFirst of [true, false]) {
    const { hostRoot, stageBase, fetcher } = makeHost();
    let resolveBothStaged!: () => void;
    const bothStaged = new Promise<void>(r => { resolveBothStaged = r; });
    let resolveFirstCommitted!: () => void;
    const firstCommitted = new Promise<void>(r => { resolveFirstCommitted = r; });
    let stagedCount = 0;

    const makeUpload = (isFirst: boolean) => async (from: string, to: string) => {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      if (to.includes('/latest.json.')) {
        if (++stagedCount === 2) resolveBothStaged();
        await bothStaged;
        if (!isFirst) await firstCommitted;
      }
    };
    const makeExec = (isFirst: boolean) => async (command: string) => {
      try {
        return await exec(command);
      } finally {
        if (isFirst && command.includes('flock ')) resolveFirstCommitted();
      }
    };

    const olderRun = publishRelease({
      args: parseArgs(['--version', older, '--windows', olderExe]),
      origin,
      root: hostRoot,
      pubkey: releaseKey.pub,
      secret: { key: releaseKey.key, password: '' },
      stageBase,
      runId: '1111111111111111',
      exec: makeExec(olderCommitsFirst),
      upload: makeUpload(olderCommitsFirst),
      fetcher,
      log: () => {},
    });
    const newerRun = publishRelease({
      args: parseArgs(['--version', newerVer, '--windows', newerExe]),
      origin,
      root: hostRoot,
      pubkey: releaseKey.pub,
      secret: { key: releaseKey.key, password: '' },
      stageBase,
      runId: '2222222222222222',
      exec: makeExec(!olderCommitsFirst),
      upload: makeUpload(!olderCommitsFirst),
      fetcher,
      log: () => {},
    });

    if (olderCommitsFirst) {
      await Promise.all([olderRun, newerRun]);
    } else {
      const [olderOutcome, newerOutcome] = await Promise.allSettled([olderRun, newerRun]);
      expect(newerOutcome.status).toBe('fulfilled');
      expect(olderOutcome.status).toBe('rejected');
      expect(String((olderOutcome as PromiseRejectedResult).reason)).toContain(`windows-x86_64 already offers ${newerVer}`);
    }

    const live = JSON.parse(readFileSync(join(hostRoot, 'desktop', 'windows-x86_64', 'latest.json'), 'utf8'));
    expect(live.version).toBe(newerVer);
    expect(live.sha256).toBe(sha('alpha 10 installer'));
    expect(readdirSync(join(hostRoot, 'desktop', 'windows-x86_64'))).toEqual(['latest.json']);
  }

  // Also check prerelease vs final SemVer precedence inside the promotion lock (0.1.0 > 0.1.0-alpha.10).
  const { hostRoot, stageBase, fetcher } = makeHost();
  await publishRelease({
    args: parseArgs(['--version', finalVer, '--windows', finalExe]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload: async (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); },
    fetcher,
    log: () => {},
  });
  await expect(publishRelease({
    args: parseArgs(['--version', newerVer, '--windows', newerExe]),
    origin,
    root: hostRoot,
    pubkey: releaseKey.pub,
    secret: { key: releaseKey.key, password: '' },
    stageBase,
    exec,
    upload: async (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); },
    // Simulate a stale initial pre-check so the lock itself must refuse the prerelease downgrade.
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (u.pathname.endsWith('/latest.json')) return new Response('not found', { status: 404 });
      return fetcher(input, init);
    }) as typeof fetch,
    log: () => {},
  })).rejects.toThrow(`windows-x86_64 already offers ${finalVer}`);
  expect(JSON.parse(readFileSync(join(hostRoot, 'desktop', 'windows-x86_64', 'latest.json'), 'utf8')).version).toBe(finalVer);
}, 60_000);

test('overlapping archive-only and DMG-adding macOS retries keep the DMG offered under both completion orders', async () => {
  const shBin = Bun.which('sh'), sha256sumBin = Bun.which('sha256sum');
  if (!shBin || !sha256sumBin) return;

  const releaseKey = keypair('mac-dmg-race');
  const version = '0.1.0-alpha.14';
  const origin = 'https://meshrooms.wormdb.dev';
  const srcDir = mkdtempSync(join(dir, 'mac-src-'));
  const macTar = join(srcDir, `Meshrooms_${version}_aarch64.app.tar.gz`);
  const macDmg = join(srcDir, `Meshrooms_${version}_aarch64.dmg`);
  writeFileSync(macTar, 'macos archive bytes v14');
  writeFileSync(macDmg, 'macos dmg bytes v14');
  const dmgSha = createHash('sha256').update('macos dmg bytes v14').digest('hex');
  const tarSha = createHash('sha256').update('macos archive bytes v14').digest('hex');

  const exec = (command: string) => runHostShell(shBin, command);

  for (const dmgCommitsFirst of [false, true]) {
    const hostRoot = mkdtempSync(join(dir, 'mac-host-'));
    const stageBase = mkdtempSync(join(dir, 'mac-stage-'));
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

    // Seed an already-published archive-only Mac release (no DMG yet; installer: false).
    await publishRelease({
      args: parseArgs(['--version', version, '--mac', macTar]),
      origin,
      root: hostRoot,
      pubkey: releaseKey.pub,
      secret: { key: releaseKey.key, password: '' },
      stageBase,
      exec,
      upload: async (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); },
      fetcher,
      log: () => {},
    });
    expect(await desktopDownloads(origin, fetcher)).toEqual({});

    // Hold both retries until BOTH have finished local staging (so archiveOnly staged `"installer": false`),
    // then force them to commit in the tested order.
    let resolveBothStaged!: () => void;
    const bothStaged = new Promise<void>(r => { resolveBothStaged = r; });
    let resolveFirstCommitted!: () => void;
    const firstCommitted = new Promise<void>(r => { resolveFirstCommitted = r; });
    let stagedCount = 0;

    const makeUpload = (isFirst: boolean) => async (from: string, to: string) => {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      if (to.includes('/latest.json.')) {
        if (++stagedCount === 2) resolveBothStaged();
        await bothStaged;
        if (!isFirst) await firstCommitted;
      }
    };
    const makeExec = (isFirst: boolean) => async (command: string) => {
      try {
        return await exec(command);
      } finally {
        if (isFirst && command.includes('flock ')) resolveFirstCommitted();
      }
    };

    await Promise.all([
      publishRelease({
        args: parseArgs(['--version', version, '--mac', macTar, '--file', macDmg]),
        origin,
        root: hostRoot,
        pubkey: releaseKey.pub,
        secret: { key: releaseKey.key, password: '' },
        stageBase,
        runId: 'aaaaaaaaaaaaaaaa',
        exec: makeExec(dmgCommitsFirst),
        upload: makeUpload(dmgCommitsFirst),
        fetcher,
        log: () => {},
      }),
      publishRelease({
        args: parseArgs(['--version', version, '--mac', macTar]),
        origin,
        root: hostRoot,
        pubkey: releaseKey.pub,
        secret: { key: releaseKey.key, password: '' },
        stageBase,
        runId: 'bbbbbbbbbbbbbbbb',
        exec: makeExec(!dmgCommitsFirst),
        upload: makeUpload(!dmgCommitsFirst),
        fetcher,
        log: () => {},
      }),
    ]);

    const liveMac = JSON.parse(readFileSync(join(hostRoot, 'desktop', 'darwin-aarch64', 'latest.json'), 'utf8'));
    expect(liveMac.sha256).toBe(tarSha);
    expect(liveMac.installerSha256).toBe(dmgSha);
    expect(liveMac.installer).toBeUndefined();
    const sums = parseChecksums(readFileSync(join(hostRoot, 'desktop', 'releases', version, CHECKSUMS_FILE), 'utf8'));
    expect(sums.get(`Meshrooms_${version}_aarch64.dmg`)).toBe(dmgSha);
    expect(await desktopDownloads(origin, fetcher)).toEqual({
      mac: {
        version,
        url: `${origin}/desktop/releases/${version}/Meshrooms_${version}_aarch64.dmg`,
        sha256: dmgSha,
        checksumsUrl: `${origin}/desktop/releases/${version}/${CHECKSUMS_FILE}`,
      },
    });
  }
}, 60_000);
