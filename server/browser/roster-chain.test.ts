import { executeTestCommand } from './test-client';
import { expect, test } from 'bun:test';
import { base64, browserProtocol, deviceId as computeDeviceId, encode, ROSTER_CHAIN_MAX_STEPS, type Command, type RoomStatus, type SignedCommand } from '../../src/browser/protocol';
import { canonicalize, canonicalJson, exportRawPublicKey, generateEncKeyPair, hashRosterBody, signEncBinding, signRoster, type RosterBody, type RosterEntry, type SignedRoster } from '../../src/browser/relay-crypto';
import { catchUpToRoster } from '../../src/browser/roster-check';
import { BrowserLobby, ROSTER_CHAIN_PER_MINUTE } from './lobby';
import { listRosterChain, openAdmission, ROSTER_HISTORY_KEEP, saveRosterHistory } from './store';

const origin = 'http://127.0.0.1:4320';

async function makeDevice() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await computeDeviceId(publicKey);
  const enc = await exportRawPublicKey((await generateEncKeyPair(false)).publicKey);
  const session = crypto.randomUUID();
  const sign = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const signEnc = async (room: string) => ({ enc, encVersion: 1, encSig: await signEncBinding(sign, { room, deviceId: id, enc, encVersion: 1 }) });
  const send = async (lobby: BrowserLobby, action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
    const command: Command = { protocol: browserProtocol, origin, action, roomId, payload, id: crypto.randomUUID(), at: Date.now() };
    const signed: SignedCommand = { command, publicKey, signature: await sign(command) };
    return executeTestCommand(lobby, signed) as Promise<Record<string, unknown>>;
  };
  const status = async (lobby: BrowserLobby, roomId: string) => await send(lobby, 'status', roomId, { session }) as unknown as RoomStatus;
  const entry = async (room: string, memberId: string): Promise<RosterEntry> => ({ id, sign: publicKey, ...(await signEnc(room)), memberId, role: 'human' });
  return { id, publicKey, sign, signEnc, send, status, entry };
}

const rejects = async (p: Promise<unknown>) => { try { await p; } catch (error) { return (error as { status?: number }).status ?? -1; } return 0; };

/**
 * A room with a host and a guest and a v1 roster; `publish` adds the next version (a refresh unless given a body). With
 * `legacy`, a roster is signed as releases before roster heads signed it: the body alone, no head mark and no head.
 */
async function setup(firstLegacy = false) {
  const lobby = new BrowserLobby(':memory:', { origin, relayUrl: 'ws://127.0.0.1:4320/api/relay/v1' });
  const room = crypto.randomUUID();
  const host = await makeDevice(), guest = await makeDevice(), outsider = await makeDevice();
  await host.send(lobby, 'create', room, { title: 'Chain', name: 'Alex', label: 'Browser', ...(await host.signEnc(room)) });
  await guest.send(lobby, 'request', room, { name: 'Sam', label: 'Laptop', kind: 'person', ...(await guest.signEnc(room)) });
  await host.send(lobby, 'decide', room, { requestId: (await host.status(lobby, room)).requests![0]!.id, admit: true });
  const st = await host.status(lobby, room);
  const hostMember = st.memberId!, guestMember = st.members!.find(m => m.name === 'Sam')!.id;
  const devices = [await host.entry(room, hostMember), await guest.entry(room, guestMember)].sort((a, b) => a.id.localeCompare(b.id));
  const rosters: SignedRoster[] = [];
  const legacySigned = async (body: RosterBody): Promise<SignedRoster> => {
    const canonicalBody = canonicalize(body);
    return { body: canonicalBody, signature: await host.sign(canonicalBody) };
  };
  const publish = async (change?: Partial<RosterBody>, legacy = false) => {
    const prev = rosters.at(-1);
    const body: RosterBody = prev
      ? { ...prev.body, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1, ...change }
      : { v: 1, room, version: 1, prev: '', at: Date.now(), host: host.id, devices, removed: [], ...change };
    const roster = legacy ? await legacySigned(body) : await signRoster(body, host.sign);
    await host.send(lobby, 'roster-publish', room, { roster });
    rosters.push(roster);
    return roster;
  };
  await publish(undefined, firstLegacy);
  return { lobby, room, host, guest, outsider, rosters, publish, devices, legacySigned };
}

test('roster-chain: a member gets every kept roster after its version, refreshes compact, and they verify in order', async () => {
  const { lobby, room, host, guest, rosters, publish, devices } = await setup();
    void guest;
  try {
    await publish(); await publish();
    // A real change (the guest removed), then refreshes again.
    await publish({ devices: devices.filter(d => d.id === host.id), removed: [{ id: guest.id, at: Date.now(), revoked: true }] });
    await publish();
    const answer = await host.send(lobby, 'roster-chain', room, { since: 1 }) as { current: number; steps: Record<string, unknown>[]; complete: boolean };
    expect(answer.current).toBe(5);
    expect(answer.complete).toBe(true);
    expect(answer.steps.map(s => 'refresh' in s ? 'refresh' : 'roster')).toEqual(['refresh', 'refresh', 'roster', 'refresh']);
    const caught = await catchUpToRoster({ roomId: room, anchor: rosters[0]!, anchorHost: host.id, target: rosters[4]!, fetch: since => host.send(lobby, 'roster-chain', room, { since }) });
    expect(caught.reason).toBeUndefined();
    expect(await hashRosterBody(caught.reached!.body)).toBe(await hashRosterBody(rosters[4]!.body));
    // `include` adds the roster under `since`, whole, for a device that kept only its version and hash.
    const included = await host.send(lobby, 'roster-chain', room, { since: 2, include: true }) as { steps: { roster?: SignedRoster }[] };
    expect(await hashRosterBody(included.steps[0]!.roster!.body)).toBe(await hashRosterBody(rosters[1]!.body));
    expect(included.steps).toHaveLength(4);
    // Nothing after the current version.
    expect((await host.send(lobby, 'roster-chain', room, { since: 5 }) as { steps: unknown[] }).steps).toEqual([]);
  } finally {
    lobby.close();
  }
});

test('roster-chain: a room with rosters signed before heads upgrades in place, and the service takes no unmarked roster after a marked one', async () => {
  const { lobby, room, host, guest, rosters, publish, devices, legacySigned } = await setup(true);
  try {
    // Rosters as the release before heads published them: refreshes and a real change, none with a head.
    await publish(undefined, true);
    await publish({ devices: devices.filter(d => d.id === host.id), removed: [{ id: guest.id, at: Date.now(), revoked: true }] }, true);
    expect(rosters.every(r => r.head === undefined && r.body.hv === undefined)).toBe(true);
    // The upgraded host's renewal: the same devices, now marked and with a head.
    const marked = await publish();
    expect(marked.body.hv).toBe(1);
    expect(typeof marked.head).toBe('string');
    const answer = await host.send(lobby, 'roster-chain', room, { since: 1 }) as { steps: Record<string, unknown>[] };
    // The boundary roster differs from the one before it (the mark): it is kept whole, never as a refresh.
    expect(answer.steps.map(s => 'refresh' in s ? 'refresh' : 'roster')).toEqual(['refresh', 'roster', 'roster']);
    // A member holding the first legacy roster crosses the boundary through the chain.
    const caught = await catchUpToRoster({ roomId: room, anchor: rosters[0]!, anchorHost: host.id, target: marked, fetch: since => host.send(lobby, 'roster-chain', room, { since }) });
    expect(caught.reason).toBeUndefined();
    expect(caught.reached?.head).toBe(marked.head);
    // No way back: an unmarked roster is refused once a marked one is stored, a renewal of it or any other.
    const back = await legacySigned({ ...rosters[2]!.body, version: 5, prev: await hashRosterBody(marked.body), at: marked.body.at + 1 });
    expect(await rejects(host.send(lobby, 'roster-publish', room, { roster: back }))).toBe(400);
    const { head: _, ...stripped } = await signRoster({ ...marked.body, version: 5, prev: await hashRosterBody(marked.body), at: marked.body.at + 1 }, host.sign);
    expect(await rejects(host.send(lobby, 'roster-publish', room, { roster: stripped }))).toBe(400);
    expect((await host.send(lobby, 'roster-chain', room, { since: 4 }) as { steps: unknown[] }).steps).toEqual([]);
  } finally {
    lobby.close();
  }
});

test('roster-publish: rosters a host signed while the service was not taking them are taken one by one, in order, and never one past the next', async () => {
  const { lobby, room, host, rosters } = await setup();
  try {
    const v1 = rosters[0]!;
    const next = async (prev: SignedRoster) => signRoster({ ...prev.body, version: prev.body.version + 1, prev: await hashRosterBody(prev.body), at: prev.body.at + 1 }, host.sign);
    const v2 = await next(v1), v3 = await next(v2);
    // v3 before v2 is refused, and v2 itself again once taken.
    expect(await rejects(host.send(lobby, 'roster-publish', room, { roster: v3 }))).toBe(400);
    await host.send(lobby, 'roster-publish', room, { roster: v2 });
    expect(await rejects(host.send(lobby, 'roster-publish', room, { roster: v2 }))).toBe(400);
    await host.send(lobby, 'roster-publish', room, { roster: v3 });
    expect((await host.status(lobby, room)).roster?.signature).toBe(v3.signature);
    const chain = await host.send(lobby, 'roster-chain', room, { since: 1 }) as { current: number; steps: unknown[] };
    expect(chain.current).toBe(3);
    expect(chain.steps.length).toBe(2);
  } finally {
    lobby.close();
  }
});

test('roster-chain: only admitted devices, a version number, and a bounded number of answers a minute', async () => {
  const { lobby, room, guest, outsider } = await setup();
  try {
    expect(await rejects(outsider.send(lobby, 'roster-chain', room, { since: 0 }))).toBe(403);
    expect(await rejects(guest.send(lobby, 'roster-chain', room, { since: -1 }))).toBe(400);
    expect(await rejects(guest.send(lobby, 'roster-chain', room, { since: '1' }))).toBe(400);
    expect(await rejects(guest.send(lobby, 'roster-chain', room, { since: 0, include: 'yes' }))).toBe(400);
    for (let i = 0; i < ROSTER_CHAIN_PER_MINUTE; i++) await guest.send(lobby, 'roster-chain', room, { since: 0 });
    expect(await rejects(guest.send(lobby, 'roster-chain', room, { since: 0 }))).toBe(429);
    const noRelay = new BrowserLobby(':memory:', { origin });
    try { expect(await rejects(guest.send(noRelay, 'roster-chain', room, { since: 0 }))).toBe(404); } finally { noRelay.close(); }
  } finally {
    lobby.close();
  }
});

test('roster history: bounded answers, ROSTER_HISTORY_KEEP versions kept, the oldest kept whole', () => {
  const db = openAdmission(':memory:');
  try {
    const room = crypto.randomUUID();
    // Unsigned stand-ins: the store only keeps what the room's host signed, it verifies nothing.
    const base = { v: 1, room, host: 'h'.repeat(64), devices: [{ id: 'd' }], removed: [] as unknown[] };
    let previous: { body: Record<string, unknown> & { version: number; prev: string; at: number }; signature: string; head: string } | null = null;
    const hash = (body: unknown) => new Bun.CryptoHasher('sha256').update(canonicalJson(body)).digest('hex');
    const total = ROSTER_HISTORY_KEEP + 300;
    for (let version = 1; version <= total; version++) {
      const roster: { body: Record<string, unknown> & { version: number; prev: string; at: number }; signature: string; head: string } = { body: { ...base, version, at: version, prev: previous ? hash(previous.body) : '' }, signature: `s${version}`, head: `h${version}` };
      saveRosterHistory(db, room, roster, previous);
      previous = roster;
    }
    const oldest = total - ROSTER_HISTORY_KEEP + 1;
    const versions = (db.query('SELECT version FROM room_roster_history WHERE room_id = ? ORDER BY version').all(room) as { version: number }[]).map(r => r.version);
    expect(versions.length).toBe(ROSTER_HISTORY_KEEP);
    expect(versions[0]).toBe(oldest);
    // Below the oldest kept version there is nothing to continue from.
    const gone = listRosterChain(db, room, oldest - 2, { include: true, maxSteps: 4, maxBytes: 1 << 20 });
    expect(gone.steps[0]).toEqual({ roster: expect.anything() });
    expect((gone.steps[0] as { roster: { body: { version: number } } }).roster.body.version).toBe(oldest);
    // At most maxSteps, and the answer says it is not complete.
    const page = listRosterChain(db, room, oldest, { maxSteps: ROSTER_CHAIN_MAX_STEPS, maxBytes: 1 << 20 });
    expect(page.steps).toHaveLength(ROSTER_CHAIN_MAX_STEPS);
    expect(page.complete).toBe(false);
    // A byte bound stops early too (after at least one step).
    const small = listRosterChain(db, room, oldest - 1, { maxSteps: 256, maxBytes: 10 });
    expect(small.steps).toHaveLength(1);
    expect(small.complete).toBe(false);
    // The oldest kept row is whole; its re-signings after it are compact.
    expect(page.steps.slice(0, 2).every(s => 'refresh' in s)).toBe(true);
    const anchor = listRosterChain(db, room, oldest, { include: true, maxSteps: 1, maxBytes: 1 << 20 });
    expect((anchor.steps[0] as { roster: { signature: string } }).roster.signature).toBe(`s${oldest}`);
  } finally {
    db.close();
  }
});
