import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { manifest, newer, parseArgs, publicKey, verifySignature } from './desktop-update-publish';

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
  const path = join(dir, `${name}.key`);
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
  expect(() => parseArgs(['--version', '0.1.0-alpha.10', '--windows', 'Meshrooms_0.1.0-alpha.10_x64-setup.exe', '--notes', 'bell\u0007'])).toThrow('plain text');
  expect(() => parseArgs(['--version'])).toThrow('needs a value');
});

test('a manifest is Tauri\'s single-platform format, and only a newer version (or the same, run again) replaces the published one', () => {
  const at = new Date('2026-11-29T12:00:00Z');
  expect(manifest('0.1.0-alpha.10', 'https://example.invalid/a.exe', 'c2ln\n', undefined, at))
    .toEqual({ version: '0.1.0-alpha.10', pub_date: '2026-11-29T12:00:00.000Z', url: 'https://example.invalid/a.exe', signature: 'c2ln' });
  expect(manifest('1.0.0', 'u', 's', 'Fixes', at).notes).toBe('Fixes');
  expect(newer('0.1.0-alpha.10', undefined)).toBe(true);
  expect(newer('0.1.0-alpha.10', '0.1.0-alpha.9')).toBe(true);
  expect(newer('0.1.0-alpha.9', '0.1.0-alpha.10')).toBe(false);
  expect(newer('0.1.0-alpha.10', '0.1.0-alpha.10')).toBe(true); // A run that stopped part way, run again.
  expect(newer('0.1.0', '0.1.0-alpha.10')).toBe(true);
});
