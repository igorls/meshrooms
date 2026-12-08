/**
 * The room service is not trusted, and some error codes name an outcome only this device decides (a link this device
 * checked, in a room not open here; a device it could not verify; a proof it could not make). The service may send any
 * code in its error body: none of those may reach a screen as if this device had decided it.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserApi } from './client';
import { checkLinkAnswer } from './link-check';
import {
  DOMAIN_ERROR_CODES,
  LOCAL_ONLY_CODES,
  SERVICE_DOMAIN_CODES,
  linkedInClosedRoom,
  serviceErrorCode,
} from './errors';
import { joinProof, newJoinKey } from './join-proof';
import { deviceId } from './protocol';
import { BrowserSource } from './source';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import { LOCAL_API_CODES } from '../../server/local-api-codes';

installFakeIndexedDB();
const root = join(import.meta.dir, '..', '..');
const realFetch = globalThis.fetch;
const page = globalThis as { location?: unknown };
const hadLocation = 'location' in page, realLocation = page.location;
let served: { status: number; body: Record<string, unknown> } = { status: 409, body: {} };
beforeEach(() => {
  fakeStorage.records.clear();
  page.location = { origin: 'https://rooms.example' };
  globalThis.fetch = (async () => Response.json(served.body, { status: served.status })) as unknown as typeof fetch;
});
// Put back as found: the runners other files start in this process read `location` for the relay's origin (peers.ts).
afterEach(() => {
  globalThis.fetch = realFetch;
  if (hadLocation) page.location = realLocation;
  else delete page.location;
});

const clientOnly: string[] = [...DOMAIN_ERROR_CODES.filter(c => !SERVICE_DOMAIN_CODES.has(c)), ...LOCAL_ONLY_CODES];

test('the room service forging device-linked-room-closed on a link gets room-service-rejected, and no screen takes it as linked', async () => {
  served = { status: 409, body: { error: 'linked', code: 'device-linked-room-closed' } };
  let caught: unknown;
  try { await new BrowserApi().command('link', crypto.randomUUID(), { pairing: 'x'.repeat(43) }); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ status: 409, code: 'room-service-rejected' });
  expect(linkedInClosedRoom(caught)).toBe(false);
  // Through the source, as the pairing screens call it: the same.
  const source = new BrowserSource(new BrowserApi(), 15, 100, 15);
  let viaSource: unknown;
  try { await source.command('link', crypto.randomUUID(), { pairing: 'x'.repeat(43), bindKey: newJoinKey() }); } catch (error) { viaSource = error; }
  expect(viaSource).toMatchObject({ code: 'room-service-rejected' });
  expect(linkedInClosedRoom(viaSource)).toBe(false);
});

test('every code only this device produces, sent by the room service, becomes room-service-rejected; the service’s own pass on', async () => {
  expect(clientOnly).toEqual(expect.arrayContaining(['device-linked-room-closed', 'device-code-unverified', 'pairing-proof-failed', 'local-session-expired', 'storage-fenced', 'leader-stopping', 'invalid-audit-footer']));
  // The real client (client.ts) with fetch answering as a hostile room service, for every entry of LOCAL_ONLY_CODES too.
  for (const code of clientOnly) {
    served = { status: 409, body: { error: 'x', code } };
    const caught = await new BrowserApi().command('link', crypto.randomUUID(), {}).catch((error: unknown) => error);
    expect([code, (caught as { code?: string }).code]).toEqual([code, 'room-service-rejected']);
    const account = await new BrowserApi().account('account-status').catch((error: unknown) => error);
    expect([code, (account as { code?: string }).code]).toEqual([code, 'room-service-rejected']);
  }
  // And the service's codes outside the domain list that something here reads (roster-publish.ts certificateLapsed).
  for (const code of [...SERVICE_DOMAIN_CODES, 'too-many-link-failures', 'room-device-limit', 'stale-roster']) {
    served = { status: 409, body: { error: 'x', code } };
    const caught = await new BrowserApi().command('link', crypto.randomUUID(), {}).catch((error: unknown) => error);
    expect((caught as { code?: string }).code).toBe(code);
  }
  // The runner's service client refuses the local API's own codes as well.
  for (const code of LOCAL_API_CODES) expect(serviceErrorCode(code, LOCAL_API_CODES)).toBe('room-service-rejected');
  expect(serviceErrorCode('device-linked-room-closed', LOCAL_API_CODES)).toBe('room-service-rejected');
});

test('the honest case: a link this device checked, in a room not open here, is the one error a screen takes as linked by hand', async () => {
  const roomId = crypto.randomUUID(), bindKey = newJoinKey();
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
  const linked = { id: await deviceId(publicKey), publicKey, joinProof: await joinProof(bindKey, roomId, publicKey) };
  const caught = await checkLinkAnswer({ roomId, answer: { admitted: true, linked }, phoneLink: false, pairingLink: true, bindKey, expectKey: undefined,
    open: false, member: 'm', self: 's', sign: async () => 'x', attest: async () => ({}), refresh: () => {} }).catch((error: unknown) => error);
  expect(caught).toMatchObject({ code: 'device-linked-room-closed' });
  expect(linkedInClosedRoom(caught)).toBe(true);
  // The same code on any other error is not.
  expect(linkedInClosedRoom(Object.assign(new Error('linked'), { code: 'device-linked-room-closed' }))).toBe(false);
});

/** Every quoted code-like literal in the room service's sources, and the names of the code constants it imports. */
function serviceSources() {
  const codes = new Set<string>(), constants = new Set<string>();
  const dir = join(root, 'server', 'browser');
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ts') || file.includes('.test.') || file === 'test-client.ts' || file === 'fake-runner.ts') continue;
    const text = readFileSync(join(dir, file), 'utf8');
    for (const m of text.matchAll(/'([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)'/g)) codes.add(m[1]!);
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]{4,})\b/g)) constants.add(m[1]!);
  }
  return { codes, constants };
}

test('the codes the room service is known to send are exactly those its sources produce', async () => {
  const { codes, constants } = serviceSources();
  const protocol = await import('./protocol') as Record<string, unknown>;
  const deviceCode = await import('./device-code') as Record<string, unknown>;
  const viaConstants = [...constants].map(name => protocol[name] ?? deviceCode[name]).filter((v): v is string => typeof v === 'string');
  const sent = DOMAIN_ERROR_CODES.filter(c => codes.has(c) || viaConstants.includes(c));
  expect(new Set(sent)).toEqual(new Set(SERVICE_DOMAIN_CODES));
});

test('the local API codes the room service never sends are all in LOCAL_API_CODES', () => {
  const { codes: service } = serviceSources();
  const api = readFileSync(join(root, 'server', 'local-api.ts'), 'utf8');
  const produced = new Set<string>();
  for (const re of [/fail\(\d+, [^;]*?, '([a-z0-9_-]+)'\)/g, /LocalApiError\(\d+, [^;]*?, '([a-z0-9_-]+)'\)/g, /code: '([a-z0-9_-]+)'/g,
    /\[\/.*\/, '([a-z0-9-]+)'\],/g, /^\s+\d{3}: '([a-z0-9-]+)',/gm]) for (const m of api.matchAll(re)) produced.add(m[1]!);
  const missing = [...produced].filter(c => c.includes('-') && !service.has(c) && !LOCAL_API_CODES.has(c));
  expect(missing).toEqual([]);
});

test('every code this device throws outside the domain list, apart from the service\'s own, is one the service cannot send', () => {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path); continue; }
      if (!entry.name.endsWith('.ts') || /\.(test|spec)\.ts$/.test(entry.name) || entry.name.startsWith('test-')) continue;
      for (const m of readFileSync(path, 'utf8').matchAll(/Object\.assign\(new \w*Error\([^;]*?\{[^}]*\bcode: '([a-z0-9_-]+)'/g)) found.add(m[1]!);
    }
  };
  walk(join(root, 'src', 'browser'));
  walk(join(root, 'web', 'src', 'app'));
  const { codes: service } = serviceSources();
  const loose = [...found].filter(c => !(DOMAIN_ERROR_CODES as readonly string[]).includes(c) && !service.has(c) && !LOCAL_ONLY_CODES.has(c));
  expect(found.has('leader-stopping')).toBe(true);
  expect(loose).toEqual([]);
});

test("the bridge's own roster refusals, and the agent's around the host it remembers, are codes the service cannot send; the service's stale-roster is not one of them", () => {
  const bridge = readFileSync(join(root, 'server', 'browser-agent.ts'), 'utf8');
  const roster = new Set([...bridge.matchAll(/code: (?:[^;]*?\? )?'([A-Z_]*ROSTER[A-Z_]*)'/g)].map(m => m[1]!));
  for (const m of bridge.matchAll(/'(ROSTER_[A-Z_]+)'/g)) roster.add(m[1]!);
  expect([...roster].sort()).toEqual(['INVALID_ROSTER', 'NO_ROSTER', 'ROSTER_BEHIND', 'ROSTER_HOST_CHANGED', 'ROSTER_RELINK', 'ROSTER_WITHOUT_CAPABILITY', 'STALE_ROSTER']);
  for (const code of roster) {
    expect(LOCAL_ONLY_CODES.has(code)).toBe(true);
    expect(serviceErrorCode(code)).toBe('room-service-rejected');
  }
  expect(serviceErrorCode('stale-roster')).toBe('stale-roster');
  // The agent's own refusals around the host it remembers (connect, --new-host, room-hosts.json).
  const agentCli = readFileSync(join(root, 'server', 'agent-cli.ts'), 'utf8');
  const hostCodes = new Set([...agentCli.matchAll(/'(CONNECT_[A-Z_]+)'/g), ...bridge.matchAll(/'(ROOM_HOSTS_[A-Z_]+)'/g)].map(m => m[1]!));
  expect([...hostCodes].sort()).toEqual(['CONNECT_BUSY', 'CONNECT_CONFLICT', 'ROOM_HOSTS_UNREADABLE']);
  for (const code of hostCodes) expect(serviceErrorCode(code)).toBe('room-service-rejected');
});

test('a room service answering a follower tab\'s command with leader-stopping or storage-fenced gets it refused, not a "reconnecting" wait', async () => {
  const { RECONNECTING_MESSAGE } = await import('./multi-tab');
  const { identity } = await import('./storage');
  const dev = await identity();
  const roomId = crypto.randomUUID(), memberId = crypto.randomUUID();
  let refuseWith = 'leader-stopping', settingsCalls = 0;
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const action = (JSON.parse(init?.body ?? '{}') as { command?: { action?: string } }).command?.action;
    if (action === 'status') return Response.json({
      roomId, title: 'Probe', epoch: 'epoch-1', hostOnline: true, memberId, ownerId: memberId, deviceId: dev.id,
      members: [{ id: memberId, name: 'Ada', role: 'human', joinedAt: 1 }],
      devices: [{ id: dev.id, publicKey: dev.publicKey, label: 'Browser', memberId, admittedAt: 1 }], signals: [], iceServers: [],
    });
    if (action === 'settings') { settingsCalls++; return Response.json({ error: 'refused', code: refuseWith }, { status: 409 }); }
    return Response.json({});
  }) as unknown as typeof fetch;
  const networks: string[] = [];
  const events = (statuses: unknown[], onNetwork?: (problem: string) => void) => ({
    ready: () => {}, status: (s: unknown) => { statuses.push(s); }, messages: () => {}, network: (problem: string) => { onNetwork?.(problem); },
    board: () => {}, files: () => {}, activity: () => {}, decisions: () => {}, reactions: () => {}, position: () => {}, closed: () => {}, recent: () => {}, lost: () => {},
  });
  const until = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 4000;
    while (!check()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`); await Bun.sleep(5); }
  };
  const leaderStatuses: unknown[] = [], followerStatuses: unknown[] = [];
  const leader = new BrowserSource(new BrowserApi(), 20, 100, 20), follower = new BrowserSource(new BrowserApi(), 20, 100, 20);
  const h1 = leader.open(roomId, dev.id, events(leaderStatuses) as never);
  await until(() => leaderStatuses.length >= 1, 'leader ready');
  const h2 = follower.open(roomId, dev.id, events(followerStatuses, problem => networks.push(problem)) as never);
  try {
    await until(() => followerStatuses.length >= 1, 'follower synced');
    for (const code of ['leader-stopping', 'storage-fenced']) {
      refuseWith = code;
      const before = settingsCalls;
      const settled = await Promise.race([
        follower.command('settings', roomId, { title: 'x' }).then(() => 'resolved', (error: unknown) => error),
        Bun.sleep(2000).then(() => 'still waiting'),
      ]);
      expect(settingsCalls).toBeGreaterThan(before);
      expect([code, settled]).toEqual([code, expect.objectContaining({ code: 'room-service-rejected' })]);
    }
    expect(networks).not.toContain(RECONNECTING_MESSAGE);
  } finally {
    h2.dispose(); h1.dispose();
    await Promise.all([h1.done.catch(() => {}), h2.done.catch(() => {})]);
  }
});
