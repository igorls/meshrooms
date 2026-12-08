/**
 * What a desktop pairing and Add to desktop app get from the real room service, over its HTTP handler and this browser's
 * own client and engine, when the app has not asked yet and when this device is limited: the codes desktopLinkMiss
 * (desktop-join.ts) reads, which the screens (desktop-pairing-run.ts, desktop-room-add.ts) act on.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LINK_FAILURES, BrowserLobby } from '../../server/browser/lobby';
import { browserHandler } from '../../server/browser/http';
import { client, testOrigin as origin } from '../../server/browser/test-client';
import { BrowserApi } from './client';
import { desktopLinkMiss } from './desktop-join';
import { joinProof } from './join-proof';
import { encodeSecret, newSecret, pairBindKey, pairingProof, roomSecret } from './pairing';
import { deviceId } from './protocol';
import { BrowserSource } from './source';
import { identity, resetIdentityCache } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

installFakeIndexedDB();
const realFetch = globalThis.fetch;
const page = globalThis as { location?: unknown };
const hadLocation = 'location' in page, realLocation = page.location;
let lobby: BrowserLobby;
beforeEach(() => {
  fakeStorage.records.clear();
  resetIdentityCache();
  lobby = new BrowserLobby(':memory:', { origin });
  const handle = browserHandler(lobby, origin, mkdtempSync(join(tmpdir(), 'meshrooms-dist-')), { log: () => {} });
  page.location = { origin };
  // As the browser sends it: to this site, with its origin.
  globalThis.fetch = (async (url: string, init?: RequestInit) =>
    handle(new Request(new URL(url, origin), { ...init, headers: { ...(init?.headers as Record<string, string>), Origin: origin } }))) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (hadLocation) page.location = realLocation;
  else delete page.location;
  lobby.close();
});

/** A room Sam's browser (this test's identity) is in, and the engine the screens link through. */
async function samInRoom() {
  const host = await client(lobby), room = crypto.randomUUID();
  await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
  const source = new BrowserSource(new BrowserApi(), 15, 100, 15);
  await source.command('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
  await host.send('decide', room, { requestId: (await host.status(room)).requests!.find(r => r.name === 'Sam')!.id, admit: true });
  const sam = await identity();
  const samMember = (await host.status(room)).devices!.find(d => d.id === sam.id)!.memberId;
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, { vouch: async () => {}, ownMember: () => samMember, requestDevice: () => undefined });
  return { room, source, sam };
}

/** The app asking, as server/person.ts does: under the link secret, with its key's proof under the bind key. */
async function appAsks(room: string, secret: Uint8Array, bindKey: string, browser: string) {
  const app = await client(lobby);
  await app.send('request', room, { name: 'Companion device', label: 'Meshrooms app', kind: 'companion',
    pairing: await pairingProof(secret, room, app.publicKey, browser), proof: await joinProof(bindKey, room, app.publicKey) });
  return app;
}

test('Add to desktop app before the app asked: not asked yet, so it tries again; once the app asks, the same link goes through', async () => {
  const { room, source, sam } = await samInRoom();
  const key = newSecret(), at = String(Date.now()), secret = await roomSecret(key, room, at), bindKey = await pairBindKey(key, room);
  const link = (expectKey?: string) => source.command('link', room, { pairing: encodeSecret(secret), bindKey, ...(expectKey ? { expectKey } : {}) });
  const early = await link().catch((error: unknown) => error);
  expect(early).toMatchObject({ status: 404, code: 'pairing-not-found' });
  expect(desktopLinkMiss(early)).toBe('not-asked');
  const app = await appAsks(room, secret, bindKey, sam.id);
  expect(await link(app.publicKey)).toMatchObject({ admitted: true, linked: { id: await deviceId(app.publicKey) } });
});

test('A desktop pairing in a room the app has not asked in yet: not asked yet, so the row waits and is tried again; once it asks, linked', async () => {
  const { room, source, sam } = await samInRoom();
  const secret = newSecret(), bindKey = await pairBindKey(newSecret(), room);
  const link = () => source.command('link', room, { pairing: encodeSecret(secret), bindKey });
  const early = await link().catch((error: unknown) => error);
  expect(desktopLinkMiss(early)).toBe('not-asked');
  const app = await appAsks(room, secret, bindKey, sam.id);
  expect(await link()).toMatchObject({ admitted: true, linked: { id: await deviceId(app.publicKey), publicKey: app.publicKey } });
});

test('Past the room\'s wrong-code budget, either screen is told it is limited and backs off', async () => {
  const { room, source } = await samInRoom();
  const bindKey = await pairBindKey(newSecret(), room);
  const link = () => source.command('link', room, { pairing: encodeSecret(newSecret()), bindKey }).catch((error: unknown) => error);
  for (let i = 0; i < LINK_FAILURES; i++) expect(desktopLinkMiss(await link())).toBe('not-asked');
  const limited = await link();
  expect(limited).toMatchObject({ status: 429, code: 'too-many-link-failures' });
  expect(desktopLinkMiss(limited)).toBe('limited');
});
