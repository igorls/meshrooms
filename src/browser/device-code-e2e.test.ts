/**
 * Typed device codes end to end: the real lobby, a companion asking as a current client does, a person's BrowserSource
 * typing its code, and the host's BrowserPeers judging the request, with a malicious-service shim between each client
 * and the lobby that swaps keys, replays lookups, strips fields and makes up requests.
 */
import { beforeEach, expect, test } from 'bun:test';
import { BrowserLobby } from '../../server/browser/lobby';
import { executeTestCommand, client } from '../../server/browser/test-client';
import type { BrowserApi } from './client';
import { joinProof } from './join-proof';
import { encodeSecret, pairBindKey, pairingProof } from './pairing';
import { BrowserPeers } from './peers';
import { browserProtocol, deviceId, type Command, type RoomStatus } from './protocol';
import { signRoster } from './relay-crypto';
import { BrowserSource } from './source';
import { companionRoster } from './test-companion-roster';
import { identity, resetIdentityCache, sign } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

installFakeIndexedDB();
beforeEach(() => { fakeStorage.records.clear(); resetIdentityCache(); });

const origin = 'http://127.0.0.1:4320';
type Tamper = { answer?: (action: string, payload: Record<string, unknown>, answer: Record<string, unknown>) => Record<string, unknown>; send?: (action: string, payload: Record<string, unknown>) => Record<string, unknown> };

/** A BrowserApi for this browser's own identity that talks to `lobby` through a shim that may change what goes either way. */
function shimmedApi(lobby: BrowserLobby, tamper: Tamper): BrowserApi {
  return {
    command: async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
      const i = await identity();
      const sent = tamper.send ? tamper.send(action, payload) : payload;
      const command: Command = { protocol: browserProtocol, origin, id: crypto.randomUUID(), at: Date.now(), action, roomId, payload: sent };
      const answer = await executeTestCommand(lobby, { command, publicKey: i.publicKey, signature: await sign(command) }) as Record<string, unknown>;
      return (tamper.answer ? tamper.answer(action, sent, answer) : answer) as unknown as RoomStatus;
    },
  } as unknown as BrowserApi;
}

async function setup() {
  const lobby = new BrowserLobby(':memory:', { origin });
  const host = await client(lobby), room = crypto.randomUUID();
  await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
  await host.send('settings', room, { hostApprovesDevices: true });
  // Sam's browser (this test's storage identity) joins as a person, through the shim.
  const tamper: Tamper = {};
  const source = new BrowserSource(shimmedApi(lobby, tamper), 15, 100, 15);
  await source.command('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
  await host.send('decide', room, { requestId: (await host.status(room)).requests!.find(r => r.name === 'Sam')!.id, admit: true });
  const sam = await identity();
  const samMember = (await host.status(room)).devices!.find(d => d.id === sam.id)!.memberId;
  const vouches: unknown[] = [];
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, { vouch: async (v: unknown) => { vouches.push(v); }, ownMember: () => samMember, requestDevice: () => undefined });
  // The host's device judges requests against a verified roster that lists Sam's browser under Sam's member.
  const hostId = await deviceId(host.publicKey);
  const hostMember = (await host.status(room)).memberId!;
  const hostEntry = (await companionRoster(room, hostMember, { id: hostId, publicKey: host.publicKey }, host.sign)).entries[0]!;
  const samEntry = (await companionRoster(room, samMember, sam, sign)).entries[0]!;
  const judge = async (status: RoomStatus, removed: string[] = []) => {
    const at = Date.now();
    const roster = await signRoster({ v: 1, room, version: 2, prev: '', host: hostId, at,
      devices: [hostEntry, samEntry], removed: removed.map(id => ({ id, at, revoked: true })) }, host.sign);
    const peers = new BrowserPeers({} as never, room, hostId, 's-host', () => {}, () => {}) as unknown as Record<string, unknown> & BrowserPeers;
    Object.assign(peers, { verifiedRoster: roster, rosterAnchor: roster, pinnedHost: hostId, verifyIncomingRoster: async () => {}, refreshTrust: async () => {}, joinKey: 'J'.repeat(43) });
    const prepared = await peers.prepareStatus(status);
    // As the room loop does next (source.ts: prepareStatus, then update): the engine holds the status it showed.
    Object.assign(peers, { status: prepared });
    return { prepared, peers };
  };
  return { lobby, host, room, source, tamper, sam, samMember, vouches, judge };
}

test('waiting for the host, the proven companion is confirmed to the host for its key only; a key the service swaps in afterwards, or a request it makes up, is not', async () => {
  const { lobby, host, room, source, samMember, vouches, judge } = await setup();
  try {
    const tablet = await client(lobby);
    await tablet.send('request', room, { name: 'Companion device', label: 'Tablet', kind: 'companion' });
    expect(await source.command('link', room, { code: tablet.codeFor(room)! })).toMatchObject({ admitted: false });
    // Not certified by Sam while it waits for the host.
    await Bun.sleep(1);
    expect(vouches).toEqual([]);
    const tabletId = await deviceId(tablet.publicKey);
    const honest = await host.status(room);
    const row = honest.requests!.find(r => r.device.id === tabletId)!;
    expect(row.linkedMemberId).toBe(samMember);
    expect(row.attestation).toBeDefined();
    // The honest status: the host's device confirms exactly this request.
    const { prepared, peers } = await judge(honest);
    expect(prepared.trust?.attestedRequests).toEqual([row.id]);
    expect(peers.requestDevice(row.id)).toMatchObject({ publicKey: tablet.publicKey, attested: true, member: { role: 'human', memberId: samMember } });

    // (A) The real link went through; the service now shows the host the same request with a key of its own.
    const planted = await client(lobby);
    const plantedId = await deviceId(planted.publicKey);
    const swapped: RoomStatus = { ...honest, requests: honest.requests!.map(r => r.id === row.id ? { ...r, device: { ...r.device, id: plantedId, publicKey: planted.publicKey } } : r) };
    const a = await judge(swapped);
    expect(a.prepared.trust?.attestedRequests).toBeUndefined();
    expect(a.peers.requestDevice(row.id)).toMatchObject({ publicKey: planted.publicKey, companion: true });
    expect(a.peers.requestDevice(row.id)).not.toHaveProperty('attested');

    // (B) No code typed at all: the service makes up a companion request linked to Sam, with the real statement copied,
    // or with none.
    const madeUp = { ...row, id: 'made-up', device: { ...row.device, id: plantedId, publicKey: planted.publicKey } };
    for (const fake of [madeUp, { ...madeUp, attestation: undefined }]) {
      const b = await judge({ ...honest, requests: [fake] });
      expect(b.prepared.trust?.attestedRequests).toBeUndefined();
      expect(b.peers.requestDevice('made-up')).not.toHaveProperty('attested');
    }
    // (C) The same device and key asking again later, under another request (say after the host removed it): the
    // statement made for the first request does not stand for it, and none stands for a device the roster removed.
    const later = await judge({ ...honest, requests: [{ ...row, id: 'later' }] });
    expect(later.prepared.trust?.attestedRequests).toBeUndefined();
    const gone = await judge(honest, [tabletId]);
    expect(gone.prepared.trust?.attestedRequests).toBeUndefined();
    expect(gone.peers.requestDevice(row.id)).not.toHaveProperty('attested');
    // The statement moved to another member, or judged in another room, confirms nothing either.
    const other = await judge({ ...honest, requests: [{ ...row, linkedMemberId: 'host-member' }] });
    expect(other.prepared.trust?.attestedRequests).toBeUndefined();

    // The host's admission: bound only for the attested key; the swapped one only by hand, for the key shown, unbound.
    const hostVouches: unknown[] = [];
    const hostSource = new BrowserSource({ command: async () => ({}) } as unknown as BrowserApi, 15, 100, 15);
    const hostOps = (peers: BrowserPeers) => ({ vouch: async (v: unknown) => { hostVouches.push(v); }, requestDevice: (id: unknown) => peers.requestDevice(id) });
    (hostSource as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, hostOps(peers));
    await hostSource.command('decide', room, { requestId: row.id, admit: true, expectKey: tablet.publicKey });
    (hostSource as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, hostOps(a.peers));
    await hostSource.command('decide', room, { requestId: row.id, admit: true });
    await hostSource.command('decide', room, { requestId: row.id, admit: true, expectKey: planted.publicKey });
    await Bun.sleep(1);
    expect(hostVouches).toHaveLength(2);
    expect(hostVouches[0]).toMatchObject({ device: { publicKey: tablet.publicKey }, decided: true, bound: true });
    expect(hostVouches[1]).toMatchObject({ device: { publicKey: planted.publicKey }, decided: true });
    expect(hostVouches[1]).not.toHaveProperty('bound');
  } finally { lobby.close(); }
});

test('a desktop app that proved its key and waits for the host is confirmed to the host for that key, and admitted bound; a swapped or unchecked one is not', async () => {
  const { lobby, host, room, source, tamper, sam, samMember, vouches, judge } = await setup();
  try {
    const sync = crypto.getRandomValues(new Uint8Array(32)), bindKey = await pairBindKey(sync, room);
    const statements: unknown[] = [];
    tamper.send = (action, payload) => { if (action === 'link' && payload.attest) statements.push(payload.attest); return payload; };
    /** The app asks as server/person.ts does: under the pairing's link secret, with its key's proof under the bind key. */
    const appAsks = async () => {
      const app = await client(lobby), secret = crypto.getRandomValues(new Uint8Array(32));
      await app.send('request', room, { name: 'Companion device', label: 'Meshrooms app', kind: 'companion',
        pairing: await pairingProof(secret, room, app.publicKey, sam.id), proof: await joinProof(bindKey, room, app.publicKey) });
      return { app, id: await deviceId(app.publicKey), link: () => source.command('link', room, { pairing: encodeSecret(secret), bindKey }) };
    };
    const rowOf = async (id: string) => (await host.status(room)).requests!.find(r => r.device.id === id)!;

    // Honest: linked, waiting for the host, with a statement from Sam's browser for exactly the app's key.
    const honest = await appAsks();
    expect(await honest.link()).toMatchObject({ admitted: false, linked: { id: honest.id } });
    expect(statements).toHaveLength(1);
    const row = await rowOf(honest.id);
    expect(row.linkedMemberId).toBe(samMember);
    expect(row.attestation).toBeDefined();
    const judged = await judge(await host.status(room));
    expect(judged.prepared.trust?.attestedRequests).toEqual([row.id]);
    expect(judged.peers.requestDevice(row.id)).toMatchObject({ publicKey: honest.app.publicKey, attested: true, member: { role: 'human', memberId: samMember } });
    // The host admits it: a bound vouch, for the key the statement names.
    const hostVouches: unknown[] = [];
    const hostSource = new BrowserSource({ command: async () => ({}) } as unknown as BrowserApi, 15, 100, 15);
    const hostOps = (peers: BrowserPeers) => ({ vouch: async (v: unknown) => { hostVouches.push(v); }, requestDevice: (id: unknown) => peers.requestDevice(id) });
    (hostSource as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, hostOps(judged.peers));
    await hostSource.command('decide', room, { requestId: row.id, admit: true, expectKey: honest.app.publicKey });
    await Bun.sleep(1);
    expect(hostVouches).toEqual([expect.objectContaining({ device: expect.objectContaining({ id: honest.id, publicKey: honest.app.publicKey }), decided: true, bound: true })]);

    // After the statement, the service shows the host that request with a key of its own: not confirmed, and admitted only
    // by hand for the key shown, unbound.
    const planted = await client(lobby), plantedId = await deviceId(planted.publicKey);
    const shownStatus = await host.status(room);
    const swapped = await judge({ ...shownStatus, requests: shownStatus.requests!.map(r => r.id === row.id ? { ...r, device: { ...r.device, id: plantedId, publicKey: planted.publicKey } } : r) });
    expect(swapped.prepared.trust?.attestedRequests).toBeUndefined();
    (hostSource as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, hostOps(swapped.peers));
    await hostSource.command('decide', room, { requestId: row.id, admit: true, expectKey: planted.publicKey });
    await Bun.sleep(1);
    expect(hostVouches).toHaveLength(2);
    expect(hostVouches[1]).not.toHaveProperty('bound');

    // Between the check and the statement: the service answers the link with another device (a key of its own with the
    // app's proof copied), or with the app's proof stripped. Refused, and no statement is made for anything.
    const swaps = [
      (linked: Record<string, unknown>) => ({ ...linked, id: plantedId, publicKey: planted.publicKey }),
      (linked: Record<string, unknown>) => Object.fromEntries(Object.entries(linked).filter(([k]) => k !== 'joinProof')),
    ];
    for (const swap of swaps) {
      const next = await appAsks();
      tamper.answer = (action, payload, answer) => action === 'link' && !payload.attest && answer.linked ? { ...answer, linked: swap(answer.linked as Record<string, unknown>) } : answer;
      await expect(next.link()).rejects.toMatchObject({ code: 'device-code-unverified' });
      tamper.answer = undefined;
      expect(statements).toHaveLength(1);
      const nextRow = await rowOf(next.id);
      expect(nextRow.attestation).toBeUndefined();
      const j = await judge(await host.status(room));
      expect(j.peers.requestDevice(nextRow.id)).not.toHaveProperty('attested');
    }
    // Sam's browser vouched for nothing while the app waits.
    await Bun.sleep(1);
    expect(vouches).toEqual([]);
  } finally { lobby.close(); }
});

test('someone else holding the sync key, with a key of their own, gets no vouch and no statement once the app\'s key is pinned, whatever the service links; the app still does', async () => {
  for (const hostApproves of [true, false]) {
    const { lobby, host, room, source, tamper, sam, vouches } = await setup();
    try {
      if (!hostApproves) await host.send('settings', room, { hostApprovesDevices: false });
      const sync = crypto.getRandomValues(new Uint8Array(32)), bindKey = await pairBindKey(sync, room);
      const statements: unknown[] = [];
      tamper.send = (action, payload) => { if (action === 'link' && payload.attest) statements.push(payload.attest); return payload; };
      /** Asks as the app does (server/person.ts): under a link secret, with its own key's proof under the bind key. */
      const asks = async () => {
        const device = await client(lobby), secret = crypto.getRandomValues(new Uint8Array(32));
        await device.send('request', room, { name: 'Companion device', label: 'Meshrooms app', kind: 'companion',
          pairing: await pairingProof(secret, room, device.publicKey, sam.id), proof: await joinProof(bindKey, room, device.publicKey) });
        return { device, id: await deviceId(device.publicKey), secret: encodeSecret(secret) };
      };
      // The app this browser paired with, its key pinned (desktop-join.ts); its request waits to be linked.
      const app = await asks(), pin = app.device.publicKey;
      // Someone else who holds the sync key: their own key, with a proof under the same bind key that checks. The service
      // links their request when this browser links (they can make the link secret from the sync key): refused for the pin.
      const holder = await asks();
      await expect(source.command('link', room, { pairing: holder.secret, bindKey, expectKey: pin })).rejects.toMatchObject({ code: 'device-code-unverified' });
      // So is any link the service answers with the holder's device, key and own proof.
      const holderProof = await joinProof(bindKey, room, holder.device.publicKey), decoy = await asks();
      tamper.answer = (action, payload, answer) => action === 'link' && !payload.attest && answer.linked
        ? { ...answer, linked: { ...(answer.linked as object), id: holder.id, publicKey: holder.device.publicKey, joinProof: holderProof } } : answer;
      await expect(source.command('link', room, { pairing: decoy.secret, bindKey, expectKey: pin })).rejects.toMatchObject({ code: 'device-code-unverified' });
      tamper.answer = undefined;
      await Bun.sleep(1);
      expect(statements).toEqual([]);
      expect(vouches).toEqual([]);
      const status = await host.status(room);
      expect(status.requests?.find(r => r.device.id === holder.id)?.attestation).toBeUndefined();
      // The app itself, under the pin: waiting with a statement for its key, or in at once with a bound vouch for it.
      expect(await source.command('link', room, { pairing: app.secret, bindKey, expectKey: pin })).toMatchObject({ admitted: !hostApproves, linked: { id: app.id } });
      await Bun.sleep(1);
      if (hostApproves) {
        expect(statements).toHaveLength(1);
        expect((statements[0] as { device: string }).device).toBe(app.id);
        expect(vouches).toEqual([]);
      } else {
        expect(statements).toEqual([]);
        expect(vouches).toEqual([{ device: { id: app.id, publicKey: pin }, decided: true, bound: true }]);
      }
    } finally { lobby.close(); }
  }
});

test('a service that swaps the linked key, replays a lookup, or strips what the code needs links nothing it can pass off as the person\'s device', async () => {
  const { lobby, room, source, tamper, vouches } = await setup();
  try {
    const planted = await client(lobby);
    await planted.send('request', room, { name: 'Companion device', label: 'Planted', kind: 'companion' });
    const newTablet = async () => {
      const tablet = await client(lobby);
      await tablet.send('request', room, { name: 'Companion device', label: 'Tablet', kind: 'companion' });
      return tablet;
    };
    // Swap: the service links the real request but answers with the planted device's key and its own proof.
    let tablet = await newTablet();
    tamper.answer = (action, payload, answer) => action === 'link' && payload.lookups
      ? { ...answer, linked: { id: (answer.linked as { id: string }).id.replace(/./, c => c === 'a' ? 'b' : 'a'), publicKey: planted.publicKey, codeProof: (answer.linked as { codeProof: string }).codeProof } } : answer;
    await expect(source.command('link', room, { code: tablet.codeFor(room)! })).rejects.toMatchObject({ code: 'device-code-unverified' });
    // Strip: the code proof is gone from the answer.
    tablet = await newTablet();
    tamper.answer = (action, payload, answer) => action === 'link' && payload.lookups ? { ...answer, linked: { ...(answer.linked as object), codeProof: undefined } } : answer;
    await expect(source.command('link', room, { code: tablet.codeFor(room)! })).rejects.toMatchObject({ code: 'device-code-unverified' });
    // Strip the waiting requests' salts: nothing to derive, the code is not found, and no lookup is sent.
    tablet = await newTablet();
    const sent: Record<string, unknown>[] = [];
    tamper.send = (action, payload) => { if (action === 'link') sent.push(payload); return payload; };
    tamper.answer = (action, payload, answer) => action === 'link' && payload.codeRequests ? { codeRequests: [] } : answer;
    await expect(source.command('link', room, { code: tablet.codeFor(room)! })).rejects.toMatchObject({ code: 'device-code-not-found' });
    expect(sent.some(p => p.lookups)).toBe(false);
    // Pad the list past the bound with fake salts: refused outright, no lookup sent.
    tamper.answer = (action, payload, answer) => action === 'link' && payload.codeRequests
      ? { codeRequests: [...(answer.codeRequests as unknown[]), ...Array.from({ length: 8 }, (_, i) => ({ deviceId: `${i}`.repeat(64), publicKey: planted.publicKey, salt: 'ab'.repeat(16), at: Date.now() }))] } : answer;
    await expect(source.command('link', room, { code: tablet.codeFor(room)! })).rejects.toMatchObject({ code: 'device-code-not-found' });
    expect(sent.some(p => p.lookups)).toBe(false);
    // Replay: the honest link, then the same lookups again (a service or a second tab): the second finds nothing.
    tamper.answer = undefined;
    let used: unknown;
    tamper.send = (action, payload) => { if (action === 'link' && payload.lookups) used = payload.lookups; return payload; };
    await source.command('link', room, { code: tablet.codeFor(room)! });
    expect(used).toBeDefined();
    tamper.send = (action, payload) => action === 'link' && payload.lookups ? { lookups: used } : payload;
    await expect(source.command('link', room, { code: tablet.codeFor(room)! })).rejects.toMatchObject({ status: 404, message: 'Device code not found or expired.' });
    // Nothing was vouched for by Sam at any point (the room waits for the host).
    await Bun.sleep(1);
    expect(vouches).toEqual([]);
  } finally { lobby.close(); }
});
