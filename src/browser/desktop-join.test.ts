import { expect, test } from 'bun:test';
import { ADD_TRIES_KEY, PAIRED_FLAG, SYNC_KEY, desktopDownloads, desktopLinkMiss, desktopPlatform, desktopSync, forgetDesktopSync, joinLink, pairedHere, readAddTries, saveAddTries, saveDesktopSync } from './desktop-join';
import { ADD_AT, addLink, addMac, encodeSecret, roomSecret } from './pairing';

const ROOM = '0d8f6a52-1b7e-4c3a-9e2f-5a6b7c8d9e0f';

test('the join link names this site and the room, encoded as the app parses it', () => {
  // The same spelling desktop/src-tauri/src/links.rs tests (a_join_link_as_the_hosted_page_builds_it).
  expect(joinLink('https://meshrooms.wormdb.dev', ROOM)).toBe(`meshrooms://join?origin=https%3A%2F%2Fmeshrooms.wormdb.dev&room=${ROOM}`);
  expect(joinLink('http://127.0.0.1:4317', ROOM)).toBe(`meshrooms://join?origin=http%3A%2F%2F127.0.0.1%3A4317&room=${ROOM}`);
  const parsed = new URL(joinLink('https://rooms.example:8443', ROOM));
  expect([parsed.protocol, parsed.host, [...parsed.searchParams]]).toEqual(['meshrooms:', 'join', [['origin', 'https://rooms.example:8443'], ['room', ROOM]]]);
});

test("the join link carries the room link's secret and host pin to the app, each only in the shape every hop checks", () => {
  const key = 'A'.repeat(42) + 'w', pin = 'ab'.repeat(16);
  // The same link desktop/src-tauri/src/links.rs takes (a_join_link_keeps_the_room_links_secret_and_host_pin...).
  expect(joinLink('https://rooms.example', ROOM, { key, pin })).toBe(`meshrooms://join?origin=https%3A%2F%2Frooms.example&room=${ROOM}&k=${key}&h=${pin}`);
  expect(joinLink('https://rooms.example', ROOM, { pin })).toBe(`meshrooms://join?origin=https%3A%2F%2Frooms.example&room=${ROOM}&h=${pin}`);
  expect(joinLink('https://rooms.example', ROOM, { key })).toBe(`meshrooms://join?origin=https%3A%2F%2Frooms.example&room=${ROOM}&k=${key}`);
  // Anything else is left out, never passed on for the app to refuse: a pin cut short or in capitals, a secret that
  // carries a parameter of its own.
  for (const proof of [{ pin: pin.slice(0, 16) }, { pin: pin.toUpperCase() }, { pin: `${pin}&h=${'cd'.repeat(16)}` }, { key: key.slice(1) }, { key: `${key}&h=${pin}` }]) {
    expect(joinLink('https://rooms.example', ROOM, proof)).toBe(joinLink('https://rooms.example', ROOM));
  }
});

test('only a browser that paired is offered the app; storage that fails means not paired', () => {
  const storage = (value: string | null) => ({ getItem: (key: string) => key === PAIRED_FLAG ? value : null });
  expect(PAIRED_FLAG).toBe('meshrooms:paired');
  expect(pairedHere(storage('1'))).toBe(true);
  for (const value of [null, '', '0', 'true']) expect(pairedHere(storage(value))).toBe(false);
  expect(pairedHere({ getItem: () => { throw new Error('blocked'); } })).toBe(false);
});

test('the sync key is kept with its device, and anything else in storage reads as none', () => {
  const store = new Map<string, string>(), storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const sync = { device: 'a'.repeat(64), key: encodeSecret(new Uint8Array(32).fill(7)), app: 'app-key' };
  expect(desktopSync(storage)).toBeUndefined();
  expect(saveDesktopSync(sync, storage)).toBe(true);
  expect(desktopSync(storage)).toEqual(sync);
  for (const bad of ['{', '"x"', JSON.stringify({ ...sync, device: 'A'.repeat(64) }), JSON.stringify({ ...sync, key: sync.key.slice(1) }), JSON.stringify({ device: sync.device })]) {
    store.set(SYNC_KEY, bad);
    expect(desktopSync(storage)).toBeUndefined();
  }
  expect(desktopSync({ getItem: () => { throw new Error('blocked'); } })).toBeUndefined();
  expect(saveDesktopSync(sync, { setItem: () => { throw new Error('full'); } })).toBe(false);
});

test('the pinned app key is kept with the sync key, a pairing from before the pin reads as none, and forgetting deletes both', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  const sync = { device: 'a'.repeat(64), key: encodeSecret(new Uint8Array(32).fill(7)) };
  expect(saveDesktopSync({ ...sync, app: 'app-key' }, storage)).toBe(true);
  expect(desktopSync(storage)).toEqual({ ...sync, app: 'app-key' });
  // A newer pairing replaces both.
  const next = { device: sync.device, key: encodeSecret(new Uint8Array(32).fill(9)), app: 'other-app-key' };
  saveDesktopSync(next, storage);
  expect(desktopSync(storage)).toEqual(next);
  // As the release kept it, with no key pinned: none, so the room page offers to pair again.
  store.set(SYNC_KEY, JSON.stringify(sync));
  expect(desktopSync(storage)).toBeUndefined();
  for (const app of [1, '', null]) {
    store.set(SYNC_KEY, JSON.stringify({ ...sync, app }));
    expect(desktopSync(storage)).toBeUndefined();
  }
  forgetDesktopSync(storage);
  expect(desktopSync(storage)).toBeUndefined();
  expect(store.size).toBe(0);
  forgetDesktopSync({ removeItem: () => { throw new Error('blocked'); } });
});

test('an add link names this site, the room, the device and the time, and its MAC binds all four under the sync key', async () => {
  // The same spelling desktop/src-tauri/src/links.rs tests (an_add_link_as_the_hosted_page_builds_it).
  const key = new Uint8Array(32).map((_, i) => i), device = 'd'.repeat(64), at = '1764460800000';
  expect(ADD_AT.test(at)).toBe(true);
  const link = new URL(await addLink({ origin: 'https://rooms.example', room: ROOM, device, at, key }));
  const mac = await addMac(key, 'https://rooms.example', ROOM, device, at);
  expect([link.protocol, link.host, [...link.searchParams]]).toEqual(['meshrooms:', 'add',
    [['v', '1'], ['origin', 'https://rooms.example'], ['room', ROOM], ['device', device], ['at', at], ['mac', mac]]]);
  expect(mac).toMatch(/^[a-f0-9]{64}$/);
  for (const other of [addMac(key, 'https://rooms.example:8443', ROOM, device, at), addMac(key, 'https://rooms.example', ROOM.replace('0d', '1d'), device, at),
    addMac(key, 'https://rooms.example', ROOM, 'e'.repeat(64), at), addMac(key, 'https://rooms.example', ROOM, device, '1764460800001')])
    expect(await other).not.toBe(mac);
  // The room secret differs by room and time, and from the key itself.
  const secret = encodeSecret(await roomSecret(key, ROOM, at));
  expect(secret).not.toBe(encodeSecret(await roomSecret(key, ROOM, '1764460800001')));
  expect(secret).not.toBe(encodeSecret(key));
  for (const bad of ['', '0', '01', '1.5', '-1', '1'.repeat(17)]) expect(ADD_AT.test(bad)).toBe(false);
  // The app checks the MAC itself before running anything (desktop/src-tauri/src/add.rs pins the same vector).
  expect(await addMac(new Uint8Array(32).fill(3), 'https://rooms.example', '0000000a-0000-4000-8000-000000000001', 'd'.repeat(64), '1764460800000'))
    .toBe('b72d93fc5664742e4093976b95cc66f5c7b91d66d142894df43b09fdd834cb75');
});

test('what Add to desktop app spent per room is kept, and forgotten once the room service has forgotten it', () => {
  const store = new Map<string, string>(), storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const keep = 600_000, now = 1_000_000;
  saveAddTries({ a: { count: 3, since: now - 1_000 }, b: { count: 2, since: now - keep }, c: { count: 0, since: now - keep, host: now - 5_000 } }, storage);
  expect(store.has(ADD_TRIES_KEY)).toBe(true);
  // b's misses are older than the room service keeps them; c's count is old but its request still waits for the host.
  expect(readAddTries(storage, now, keep)).toEqual({ a: { count: 3, since: now - 1_000 }, c: { count: 0, since: now - keep, host: now - 5_000 } });
  for (const bad of ['[', '[]', '"x"', JSON.stringify({ a: { count: 'x', since: 1 } }), JSON.stringify({ a: null })]) {
    store.set(ADD_TRIES_KEY, bad);
    expect(readAddTries(storage, now, keep)).toEqual({});
  }
  expect(readAddTries({ getItem: () => { throw new Error('blocked'); } }, now, keep)).toEqual({});
  saveAddTries({}, { setItem: () => { throw new Error('full'); } });
});

test("the installers come from this room service's update manifests: the Windows installer, and the DMG beside the macOS archive", async () => {
  const origin = 'https://rooms.example';
  const manifests: Record<string, unknown> = {
    [`${origin}/desktop/windows-x86_64/latest.json`]: { version: '0.1.0-alpha.11', url: `${origin}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_x64-setup.exe` },
    [`${origin}/desktop/darwin-aarch64/latest.json`]: { version: '0.1.0-alpha.11', url: `${origin}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_aarch64.app.tar.gz` },
  };
  const fetcher = async (url: string) => ({ ok: url in manifests, json: async () => manifests[url] });
  expect(await desktopDownloads(origin, fetcher)).toEqual({
    windows: { version: '0.1.0-alpha.11', url: `${origin}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_x64-setup.exe` },
    mac: { version: '0.1.0-alpha.11', url: `${origin}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_aarch64.dmg` },
  });
  // A link elsewhere, a manifest missing or broken, or a fetch that fails, offers nothing for that system.
  manifests[`${origin}/desktop/windows-x86_64/latest.json`] = { version: '1', url: 'https://elsewhere.example/Meshrooms.exe' };
  delete manifests[`${origin}/desktop/darwin-aarch64/latest.json`];
  expect(await desktopDownloads(origin, fetcher)).toEqual({});
  expect(await desktopDownloads(origin, async () => { throw new Error('offline'); })).toEqual({});
  expect(await desktopDownloads(origin, async () => ({ ok: true, json: async () => 'nope' }))).toEqual({});
});

test('the hosted room names offer both shared installers on the origin the tester opened', async () => {
  const hosted = ['https://meshrooms.ai', 'https://meshrooms.wormdb.dev'];
  for (const origin of hosted) {
    const published = hosted.find(name => name !== origin)!;
    const root = '/desktop/releases/0.1.0-alpha.12/Meshrooms';
    const fetcher = async (path: string) => ({ ok: true, json: async () => ({
      version: '0.1.0-alpha.12',
      url: published + root + (path.endsWith('/windows-x86_64/latest.json') ? '_x64-setup.exe' : '_aarch64.app.tar.gz'),
    }) });
    expect(await desktopDownloads(origin, fetcher)).toEqual({
      windows: { version: '0.1.0-alpha.12', url: origin + root + '_x64-setup.exe' },
      mac: { version: '0.1.0-alpha.12', url: origin + root + '_aarch64.dmg' },
    });
    expect(await desktopDownloads('https://rooms.example', fetcher)).toEqual({});
    const elsewhere = async () => ({ ok: true, json: async () => ({ version: '1', url: published + '/other/setup.exe' }) });
    expect(await desktopDownloads(origin, elsewhere)).toEqual({});
  }
});

test('installer checksums and SHA256SUMS.txt links are kept only when well-formed and on the room service\'s release root', async () => {
  const winSha = '0123456789abcdef'.repeat(4), tarSha = 'a'.repeat(64), dmgSha = 'b'.repeat(64);
  for (const [origin, published] of [
    ['https://rooms.example', 'https://rooms.example'],
    ['https://meshrooms.ai', 'https://meshrooms.wormdb.dev'],
  ] as const) {
    const root = `${published}/desktop/releases/0.1.0-alpha.12`;
    const found = await desktopDownloads(origin, async url => ({
      ok: true,
      json: async () => url.endsWith('/windows-x86_64/latest.json')
        ? { version: '0.1.0-alpha.12', url: `${root}/Meshrooms_0.1.0-alpha.12_x64-setup.exe`, sha256: winSha, checksumsUrl: `${root}/SHA256SUMS.txt` }
        : { version: '0.1.0-alpha.12', url: `${root}/Meshrooms_0.1.0-alpha.12_aarch64.app.tar.gz`, sha256: tarSha, installerSha256: dmgSha, checksumsUrl: '/desktop/releases/0.1.0-alpha.12/SHA256SUMS.txt' },
    }));
    expect(found).toEqual({
      windows: {
        version: '0.1.0-alpha.12',
        url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_x64-setup.exe`,
        sha256: winSha,
        checksumsUrl: `${origin}/desktop/releases/0.1.0-alpha.12/SHA256SUMS.txt`,
      },
      mac: {
        version: '0.1.0-alpha.12',
        url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.dmg`,
        sha256: dmgSha,
        checksumsUrl: `${origin}/desktop/releases/0.1.0-alpha.12/SHA256SUMS.txt`,
      },
    });
  }

  // Archive-only new macOS manifests (installer: false, or checksum metadata without installerSha256) offer no DMG,
  // while pre-checksum old manifests keep offering the sibling DMG.
  const origin = 'https://rooms.example';
  for (const archiveOnly of [
    { version: '0.1.0-alpha.12', url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.app.tar.gz`, sha256: tarSha, installer: false, checksumsUrl: `${origin}/desktop/releases/0.1.0-alpha.12/SHA256SUMS.txt` },
    { version: '0.1.0-alpha.12', url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.app.tar.gz`, sha256: tarSha, checksumsUrl: `${origin}/desktop/releases/0.1.0-alpha.12/SHA256SUMS.txt` },
    { version: '0.1.0-alpha.12', url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.app.tar.gz`, sha256: tarSha },
    { version: '0.1.0-alpha.12', url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.app.tar.gz`, sha256: tarSha, installerSha256: 'bad' },
  ]) {
    const res = await desktopDownloads(origin, async url => ({
      ok: url.endsWith('/darwin-aarch64/latest.json'),
      json: async () => archiveOnly,
    }));
    expect(res).toEqual({});
  }
  const legacyMac = await desktopDownloads(origin, async url => ({
    ok: url.endsWith('/darwin-aarch64/latest.json'),
    json: async () => ({ version: '0.1.0-alpha.12', pub_date: '2026-12-01T00:00:00.000Z', url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.app.tar.gz`, signature: 'c2ln' }),
  }));
  expect(legacyMac).toEqual({
    mac: { version: '0.1.0-alpha.12', url: `${origin}/desktop/releases/0.1.0-alpha.12/Meshrooms_0.1.0-alpha.12_aarch64.dmg` },
  });

  // Malformed hashes and off-origin, non-release, or wrong-version checksum URLs are dropped without hiding a valid same-origin installer.
  for (const badSha of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 123, null]) {
    const res = await desktopDownloads(origin, async url => ({
      ok: url.endsWith('/windows-x86_64/latest.json'),
      json: async () => ({ version: '1.0.0', url: `${origin}/desktop/releases/1.0.0/Meshrooms_1.0.0_x64-setup.exe`, sha256: badSha }),
    }));
    expect(res).toEqual({ windows: { version: '1.0.0', url: `${origin}/desktop/releases/1.0.0/Meshrooms_1.0.0_x64-setup.exe` } });
  }
  for (const badSums of [
    'https://elsewhere.example/desktop/releases/1.0.0/SHA256SUMS.txt',
    '//elsewhere.example/desktop/releases/1.0.0/SHA256SUMS.txt',
    'https://meshrooms.wormdb.dev/desktop/releases/1.0.0/SHA256SUMS.txt', // rooms.example is not a hosted alias
    `${origin}/desktop/releases/0.9.9/SHA256SUMS.txt`, // checksum link version differs from manifest version
    '/desktop/releases/1.0.1/SHA256SUMS.txt', // relative checksum link version differs from manifest version
    `${origin}/api/rooms/1/SHA256SUMS.txt`,
    `${origin}/desktop/releases/../SHA256SUMS.txt`,
    `${origin}/desktop/releases/./SHA256SUMS.txt`,
    `${origin}/desktop/releases/1.0.0/other.txt`,
    `${origin}/desktop/releases/1.0.0/SHA256SUMS.txt?x=1`,
    `${origin}/desktop/releases/1.0.0/SHA256SUMS.txt#top`,
    'javascript:alert(1)',
    42,
  ]) {
    const res = await desktopDownloads(origin, async url => ({
      ok: url.endsWith('/windows-x86_64/latest.json'),
      json: async () => ({ version: '1.0.0', url: `${origin}/desktop/releases/1.0.0/Meshrooms_1.0.0_x64-setup.exe`, sha256: winSha, checksumsUrl: badSums }),
    }));
    expect(res).toEqual({ windows: { version: '1.0.0', url: `${origin}/desktop/releases/1.0.0/Meshrooms_1.0.0_x64-setup.exe`, sha256: winSha } });
  }
  // When the installer URL's release directory doesn't match manifest.version, checksumsUrl is also dropped.
  const mismatchedAssetDir = await desktopDownloads(origin, async url => ({
    ok: url.endsWith('/windows-x86_64/latest.json'),
    json: async () => ({
      version: '1.0.0',
      url: `${origin}/desktop/releases/1.0.1/Meshrooms_1.0.1_x64-setup.exe`,
      sha256: winSha,
      checksumsUrl: `${origin}/desktop/releases/1.0.0/SHA256SUMS.txt`,
    }),
  }));
  expect(mismatchedAssetDir).toEqual({
    windows: { version: '1.0.0', url: `${origin}/desktop/releases/1.0.1/Meshrooms_1.0.1_x64-setup.exe`, sha256: winSha },
  });
});

test("the installer offered first is the browser's own system", () => {
  expect(desktopPlatform({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe('windows');
  expect(desktopPlatform({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe('mac');
  expect(desktopPlatform({ platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' })).toBe('other');
  expect(desktopPlatform({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('other');
  expect(desktopPlatform({})).toBe('other');
});

test('a refused desktop link is read by the codes the room service sends: not asked yet, limited, or a failure', () => {
  expect(desktopLinkMiss({ code: 'pairing-not-found' })).toBe('not-asked');
  expect(desktopLinkMiss({ code: 'too-many-link-failures' })).toBe('limited');
  expect(desktopLinkMiss({ code: 'rate-limited' })).toBe('limited');
  // Codes nothing sends, and anything else: a failure, said as it is.
  for (const code of ['not_found', 'unknown', 'rate_limited', 'pairing_expired', 'room-service-rejected', 'forbidden', undefined]) expect(desktopLinkMiss({ code })).toBeUndefined();
  expect(desktopLinkMiss(undefined)).toBeUndefined();
  expect(desktopLinkMiss('pairing-not-found')).toBeUndefined();
});
