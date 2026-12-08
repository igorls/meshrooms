import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserAgent } from './browser-agent';
import { KEY_LEVEL, NewerKeysError, parseIdentity, readIdentityKeys, type IdentityKeys } from './identity-keys';
import { DEVICE_CAPABILITY_LEVEL } from '../src/browser/relay-crypto';
import { verifyDeviceCapability } from '../src/browser/roster-crypto';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'mr-keys-')); dirs.push(d); return d; };

async function legacyKeys(): Promise<IdentityKeys> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  return {
    id: createHash('sha256').update(raw).digest('hex'), publicKey: Buffer.from(raw).toString('base64'),
    privateJwk: await crypto.subtle.exportKey('jwk', keys.privateKey), encPrivateJwk: await crypto.subtle.exportKey('jwk', enc.privateKey),
  };
}
/** What a release before capability statements does with the file: it imports `privateJwk` from the top level. */
async function olderReleaseSignKey(path: string): Promise<CryptoKey | undefined> {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  try { return await crypto.subtle.importKey('jwk', raw.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']); } catch { return undefined; }
}

describe("a device's keys on disk are kept under its capability level (B1)", () => {
  test('keys an older release kept move once; the old place is empty and an older release can use nothing', async () => {
    const dir = tempDir(), path = join(dir, 'identity.json');
    const old = await legacyKeys();
    writeFileSync(path, JSON.stringify(old));
    expect(await olderReleaseSignKey(path)).toBeDefined();
    let renames = 0;
    const counted = (from: string, to: string) => { renames++; renameSync(from, to); };
    expect(readIdentityKeys(path, KEY_LEVEL, counted)).toEqual(old);
    expect(renames).toBe(1);
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    expect(stored.privateJwk).toBeUndefined();
    expect(stored.encPrivateJwk).toBeUndefined();
    expect(stored.keyLevel).toBe(KEY_LEVEL);
    // The public parts every release reads stay where they were.
    expect(stored.id).toBe(old.id);
    expect(stored.publicKey).toBe(old.publicKey);
    expect(await olderReleaseSignKey(path)).toBeUndefined();
    // Once: reading again moves nothing.
    expect(readIdentityKeys(path, KEY_LEVEL, counted)).toEqual(old);
    expect(renames).toBe(1);
    expect(readdirSync(dir)).toEqual(['identity.json']);
  });

  test('two processes opening a legacy person identity finish the same migration', async () => {
    const dir = tempDir(), path = join(dir, 'identity.json');
    const old = await legacyKeys();
    writeFileSync(path, JSON.stringify(old));
    const worker = `
      import { existsSync, renameSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { readIdentityKeys } from ${JSON.stringify(import.meta.resolve('./identity-keys.ts'))};
      const [dir, role] = process.argv.slice(1);
      const signal = name => join(dir, name);
      if (role === 'second') writeFileSync(signal('second-started'), '');
      const result = readIdentityKeys(signal('identity.json'), undefined, (from, to) => {
        writeFileSync(signal(role + '-renamed'), '');
        if (role === 'first') {
          const deadline = Date.now() + 5000;
          while (!existsSync(signal('second-started')) && Date.now() < deadline) Bun.sleepSync(10);
          Bun.sleepSync(150);
        }
        renameSync(from, to);
      });
      process.stdout.write(result.id);
    `;
    const launch = (role: string) => Bun.spawn([process.execPath, '-e', worker, dir, role], { stdout: 'pipe', stderr: 'pipe' });
    const first = launch('first');
    const deadline = Date.now() + 5000;
    while (!existsSync(join(dir, 'first-renamed')) && Date.now() < deadline) await Bun.sleep(10);
    const second = launch('second');
    const results = await Promise.all([first, second].map(async p => ({
      exit: await p.exited, id: await new Response(p.stdout).text(), error: await new Response(p.stderr).text(),
    })));
    for (const result of results) expect(result).toEqual({ exit: 0, id: old.id, error: '' });
    expect(existsSync(join(dir, 'second-renamed'))).toBe(false);
    expect(readIdentityKeys(path)).toEqual(old);
  }, 15_000);

  test('two room runners adding encryption to an old signing-only identity adopt the same key', async () => {
    const home = tempDir(), room = crypto.randomUUID();
    const first = new BrowserAgent(home, 'https://rooms.example', room);
    const second = new BrowserAgent(home, 'https://rooms.example', room);
    const { id, publicKey, privateJwk } = await legacyKeys();
    writeFileSync(join(first.dir, 'identity.json'), JSON.stringify({ id, publicKey, privateJwk }));
    const [a, b] = await Promise.all([first.encBinding(), second.encBinding()]);
    expect(a.enc).toBe(b.enc);
    expect(readIdentityKeys(join(first.dir, 'identity.json')).encPublicKey).toBe(a.enc);
  });

  test('a move cut short leaves the old file whole, and the next start moves it', async () => {
    const dir = tempDir(), path = join(dir, 'identity.json');
    const old = await legacyKeys();
    const text = JSON.stringify(old);
    writeFileSync(path, text);
    // Cut short where the new file is written and checked but not yet in place.
    expect(() => readIdentityKeys(path, KEY_LEVEL, () => { throw Object.assign(new Error('power cut'), { code: 'EIO' }); })).toThrow('power cut');
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(readdirSync(dir)).toEqual(['identity.json']);
    // A leftover from a run killed before it could clean up holds keys: the next move removes it.
    writeFileSync(join(dir, 'identity.json.0000.tmp'), text);
    expect(readIdentityKeys(path)).toEqual(old);
    expect(readdirSync(dir)).toEqual(['identity.json']);
    expect(parseIdentity(JSON.parse(readFileSync(path, 'utf8'))).level).toBe(KEY_LEVEL);
  });

  test('keys a newer release moved are refused and left as they are; a level raise moves them again', async () => {
    const dir = tempDir(), path = join(dir, 'identity.json');
    const old = await legacyKeys();
    writeFileSync(path, JSON.stringify(old));
    // A release one level up moves them out of this level's place, the same way.
    expect(readIdentityKeys(path, KEY_LEVEL + 1)).toEqual(old);
    const raised = readFileSync(path, 'utf8');
    expect(JSON.parse(raised).keys[String(KEY_LEVEL)]).toBeUndefined();
    expect(() => readIdentityKeys(path)).toThrow(NewerKeysError);
    expect(readFileSync(path, 'utf8')).toBe(raised);
  });

  test('the bridge moves its keys before it signs its first capability statement, and new keys start there', async () => {
    const home = tempDir(), roomId = crypto.randomUUID();
    const agent = new BrowserAgent(home, 'https://rooms.example', roomId);
    const path = join(agent.dir, 'identity.json');
    const old = await legacyKeys();
    writeFileSync(path, JSON.stringify(old));
    const levels: number[] = [];
    const sign = agent.sign.bind(agent);
    agent.sign = async (value: unknown) => { levels.push(parseIdentity(JSON.parse(readFileSync(path, 'utf8'))).level); return sign(value); };
    const cap = await agent.capability();
    expect(cap.level).toBe(DEVICE_CAPABILITY_LEVEL);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.every(level => level === KEY_LEVEL)).toBe(true);
    const binding = await agent.encBinding();
    expect(await verifyDeviceCapability(old.publicKey, { room: roomId, deviceId: old.id, enc: binding.enc, encVersion: binding.encVersion }, cap)).toBe(true);
    expect(await olderReleaseSignKey(path)).toBeUndefined();

    const fresh = new BrowserAgent(home, 'https://rooms.example', crypto.randomUUID());
    await fresh.capability();
    const made = join(fresh.dir, 'identity.json');
    expect(existsSync(made)).toBe(true);
    expect(await olderReleaseSignKey(made)).toBeUndefined();
    expect(parseIdentity(JSON.parse(readFileSync(made, 'utf8'))).level).toBe(KEY_LEVEL);
  });

  test("the person's key file moves the same way, and `person init` writes it under the level", async () => {
    const { initPerson, personIdentity, personIdentityFile } = await import('./person');
    const home = tempDir();
    mkdirSync(home, { recursive: true });
    const made = await initPerson(home);
    expect(made.created).toBe(true);
    expect(personIdentity(home)?.id).toBe(made.deviceId);
    expect(await olderReleaseSignKey(personIdentityFile(home))).toBeUndefined();
    expect(parseIdentity(JSON.parse(readFileSync(personIdentityFile(home), 'utf8'))).level).toBe(KEY_LEVEL);
  });
});
