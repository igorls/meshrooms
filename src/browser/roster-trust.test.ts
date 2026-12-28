import { describe, expect, test } from 'bun:test';
import { base64, deviceId, encode } from './protocol';
import {
  canonicalize, exportRawPublicKey, generateEncKeyPair, hashRosterBody, rosterHead, signEncBinding, signRoster,
  type RosterBody, type RosterEntry, type SignFn, type SignedRoster,
} from './relay-crypto';
import { signDelegatedEntry, signDeviceCapability, verifyDelegatedRosterEntry } from './roster-crypto';
import { compareToAnchor, judgeClaim, newlyRemoved, packetSender, ROSTER_MAX_AHEAD_MS, TrustedDevices } from './roster-trust';
import { formerSigner, rosterSigner } from './roster-signer';
import { acceptDelegations, catchUpToRoster, listsDevice, proveClaim, resumeRosterAnchor, screenServiceDevices, verifyRoster } from './roster-check';

const room = 'room-trust';

type Dev = { id: string; signPub: string; sign: SignFn; memberId: string; role: 'human' | 'agent'; operatorId?: string; encPub: string };

async function makeDevice(memberId: string, role: 'human' | 'agent' = 'human', operatorId?: string): Promise<Dev> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async value => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  return { id: await deviceId(signPub), signPub, sign, memberId, role, ...(operatorId ? { operatorId } : {}), encPub: await exportRawPublicKey(enc.publicKey) };
}

async function entryOf(dev: Dev): Promise<RosterEntry> {
  return {
    id: dev.id, sign: dev.signPub, enc: dev.encPub, encVersion: 1,
    encSig: await signEncBinding(dev.sign, { room, deviceId: dev.id, enc: dev.encPub, encVersion: 1 }),
    cap: await signDeviceCapability(dev.sign, { room, deviceId: dev.id, enc: dev.encPub, encVersion: 1, at: 1 }),
    memberId: dev.memberId, role: dev.role, ...(dev.operatorId ? { operatorId: dev.operatorId } : {}),
  };
}

async function rosterOf(host: Dev, devices: Dev[], version = 1, previous?: SignedRoster, removed: RosterBody['removed'] = []): Promise<SignedRoster> {
  return signRoster({
    v: 1, room, version, prev: previous ? await hashRosterBody(previous.body) : '', at: 1_700_000_000_000 + version, host: host.id,
    devices: await Promise.all(devices.map(entryOf)), removed,
  }, host.sign);
}

async function certify(certifier: Dev, dev: Dev, roster: SignedRoster | undefined, roomId = room): Promise<RosterEntry> {
  const entry = await entryOf(dev);
  const base = roster ? { version: roster.body.version, hash: await hashRosterBody(roster.body) } : undefined;
  return { ...entry, cert: await signDelegatedEntry(certifier.sign, roomId, entry, certifier.id, base) };
}

const listed = (...devs: Dev[]) => devs.map(d => ({ id: d.id, publicKey: d.signPub }));

describe('device records from the service must name their own key', () => {
  test('a device, former device or join request whose id is not the hash of its key is dropped and reported', async () => {
    const alice = await makeDevice('alice'), bob = await makeDevice('bob'), mallory = await makeDevice('mallory');
    const cache = new Map<string, boolean>();
    const status = {
      devices: [
        { ...listed(alice)[0]!, label: '', memberId: 'alice', admittedAt: 1 },
        // Key substitution: Bob's id with the service's own key.
        { id: bob.id, publicKey: mallory.signPub, label: '', memberId: 'bob', admittedAt: 1 },
      ],
      formerDevices: [{ id: alice.id, publicKey: mallory.signPub, memberId: 'alice' }],
      requests: [{ id: 'r', name: 'x', kind: 'person' as const, state: 'pending' as const, expiresAt: 1, device: { id: bob.id, publicKey: mallory.signPub, label: '', memberId: '', admittedAt: 0 } }],
    };
    const { status: out, rejected } = await screenServiceDevices(status, cache);
    expect(out.devices!.map(d => d.id)).toEqual([alice.id]);
    expect(out.formerDevices).toEqual([]);
    expect(out.requests).toEqual([]);
    expect(rejected.map(r => r.id).sort()).toEqual([alice.id, bob.id, bob.id].sort());
    expect(JSON.stringify(rejected)).not.toContain(mallory.signPub);
    // Nothing to drop: the very same object comes back.
    const clean = { devices: status.devices.slice(0, 1) };
    expect((await screenServiceDevices(clean, cache)).status).toBe(clean);
  });
});

describe('certified devices (delegated entries)', () => {
  test('the host certifies a new person, a person their own device and agent: accepted against the roster they were made for', async () => {
    const host = await makeDevice('alice'), hostPhone = await makeDevice('alice'), bob = await makeDevice('bob');
    const carol = await makeDevice('carol'), bobLaptop = await makeDevice('bob'), bobAgent = await makeDevice('agent-b', 'agent', 'bob');
    const r1 = await rosterOf(host, [host, hostPhone, bob]);
    // Signed by the host's other device, not the roster's host device: still the host.
    const certs = [await certify(hostPhone, carol, r1), await certify(bob, bobLaptop, r1), await certify(bob, bobAgent, r1)];
    const { entries, rejected } = await acceptDelegations({ roomId: room, roster: r1, candidates: certs, devices: listed(host, hostPhone, bob, carol, bobLaptop, bobAgent) });
    expect(rejected).toEqual([]);
    expect(entries.map(e => e.id).sort()).toEqual([carol.id, bobLaptop.id, bobAgent.id].sort());
    const trusted = new TrustedDevices(r1, entries);
    expect(trusted.has(carol.id) && trusted.isDelegated(carol.id) && !trusted.isDelegated(bob.id)).toBe(true);
  });

  test('refused: signed by a device that may not certify it, or by one the roster does not list', async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob'), carol = await makeDevice('carol');
    const dave = await makeDevice('dave'), carolAgent = await makeDevice('agent-c', 'agent', 'carol');
    const ghost = await makeDevice('alice');
    const r1 = await rosterOf(host, [host, bob]);
    const cases = [
      await certify(bob, dave, r1), // Bob is not the host: he may not admit another person.
      await certify(bob, carolAgent, r1), // Nor certify an agent he does not operate.
      await certify(ghost, carol, r1), // A "host device" the roster never listed.
      await certify(carol, carol, r1), // Itself.
    ];
    const { entries, rejected } = await acceptDelegations({ roomId: room, roster: r1, candidates: cases, devices: listed(host, bob, carol, dave, carolAgent, ghost) });
    expect(entries).toEqual([]);
    expect(rejected.map(r => r.reason).join('\n')).toMatch(/another member[\s\S]*not the operator[\s\S]*not in the verified roster[\s\S]*not in the verified roster/);
  });

  test('refused: a delegated certifier certifying in turn (no chains)', async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob'), bobLaptop = await makeDevice('bob'), bobPhone = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, bob]);
    const laptop = await certify(bob, bobLaptop, r1);
    const phone = await certify(bobLaptop, bobPhone, r1);
    const { entries } = await acceptDelegations({ roomId: room, roster: r1, candidates: [laptop, phone], devices: listed(host, bob, bobLaptop, bobPhone) });
    expect(entries.map(e => e.id)).toEqual([bobLaptop.id]);
  });

  test('refused: a certificate for a revoked device, or from a removed certifier', async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob'), carol = await makeDevice('carol'), dave = await makeDevice('dave');
    const r1 = await rosterOf(host, [host, bob]);
    const r2 = await rosterOf(host, [host], 2, r1, [{ id: bob.id, at: 5, revoked: true }, { id: carol.id, at: 5, revoked: true }]);
    const forCarol = await certify(host, carol, r2);
    const fromBob = await certify(bob, await makeDevice('bob'), r2);
    expect((await verifyDelegatedRosterEntry(forCarol, r2, room)).ok).toBe(false);
    const { entries } = await acceptDelegations({ roomId: room, roster: r2, candidates: [forCarol, fromBob], devices: listed(host, bob, carol, dave) });
    expect(entries).toEqual([]);
  });

  test('refused: a certificate made for an older roster (expired), another room, or no roster at all (replayable)', async () => {
    const host = await makeDevice('alice'), carol = await makeDevice('carol');
    const r1 = await rosterOf(host, [host]);
    const r2 = await rosterOf(host, [host], 2, r1);
    const old = await certify(host, carol, r1);
    const otherRoom = await certify(host, carol, r2, 'another-room');
    const unbound = await certify(host, carol, undefined);
    const devices = listed(host, carol);
    expect((await acceptDelegations({ roomId: room, roster: r1, candidates: [old], devices })).entries.length).toBe(1);
    const { entries, rejected } = await acceptDelegations({ roomId: room, roster: r2, candidates: [old, otherRoom, unbound], devices });
    expect(entries).toEqual([]);
    expect(rejected.map(r => r.reason)).toEqual([
      'Delegated entry was made for roster version 1, not 2',
      'Invalid delegation signature',
      'Delegated entry is not bound to a roster version',
    ]);
    // A forged base: the right version, another roster's hash.
    const forged = { ...await certify(host, carol, r2), cert: { ...(await certify(host, carol, r2)).cert!, base: { version: 2, hash: await hashRosterBody(r1.body) } } };
    expect((await acceptDelegations({ roomId: room, roster: r2, candidates: [forged], devices })).entries).toEqual([]);
  });

  test('the service may withdraw a certified device but not add one: unlisted, listed under another key, or departed', async () => {
    const host = await makeDevice('alice'), carol = await makeDevice('carol'), mallory = await makeDevice('carol');
    const r1 = await rosterOf(host, [host]);
    const cert = await certify(host, carol, r1);
    const run = (devices: { id: string; publicKey: string }[], formerDevices?: { id: string }[]) =>
      acceptDelegations({ roomId: room, roster: r1, candidates: [cert], devices, ...(formerDevices ? { formerDevices } : {}) }).then(r => r.entries.length);
    expect(await run(listed(host, carol))).toBe(1);
    expect(await run(listed(host))).toBe(0);
    expect(await run([...listed(host), { id: carol.id, publicKey: mallory.signPub }])).toBe(0);
    expect(await run(listed(host, carol), [{ id: carol.id }])).toBe(0);
  });

  test('a certificate cannot change a roster device, and two that disagree about a device are both ignored', async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob'), carol = await makeDevice('carol');
    const r1 = await rosterOf(host, [host, bob]);
    const bobAsAgent = await certify(host, { ...bob, role: 'agent', operatorId: 'alice' }, r1);
    const carolA = await certify(host, carol, r1);
    const carolB = await certify(host, { ...carol, memberId: 'alice' }, r1);
    const { entries, rejected } = await acceptDelegations({ roomId: room, roster: r1, candidates: [bobAsAgent, carolA, carolB], devices: listed(host, bob, carol) });
    expect(entries).toEqual([]);
    expect(rejected.map(r => r.reason)).toEqual(['Delegated device is already in the roster', 'conflicting certificates']);
  });
});

describe("an operator certifies only its own agent, under the agent's own member", () => {
  test("refused: an agent entry under a person's member, another operator's agent, or its operator's own member", async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob'), carol = await makeDevice('carol');
    const carolAgent = await makeDevice('agent-c', 'agent', 'carol');
    const r1 = await rosterOf(host, [host, bob, carol, carolAgent]);
    const posing = [
      await makeDevice('alice', 'agent', 'bob'), // The host's (a person's) member.
      await makeDevice('carol', 'agent', 'bob'), // Another person's member.
      await makeDevice('agent-c', 'agent', 'bob'), // Carol's agent's member.
      await makeDevice('bob', 'agent', 'bob'), // Bob's own member: an agent device would speak as Bob.
    ];
    for (const dev of posing) {
      const entry = await certify(bob, dev, r1);
      expect((await verifyDelegatedRosterEntry(entry, r1, room)).ok).toBe(false);
      const devices = [...listed(host, bob, carol, carolAgent), { id: dev.id, publicKey: dev.signPub, memberId: dev.memberId }];
      expect((await acceptDelegations({ roomId: room, roster: r1, candidates: [entry], devices })).entries).toEqual([]);
    }
  });

  test("a new agent member the roster does not know is accepted only as the service lists it: that operator's agent, on that device", async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, bob]);
    const agent = await makeDevice('agent-new', 'agent', 'bob');
    const entry = await certify(bob, agent, r1);
    const devices = [...listed(host, bob), { id: agent.id, publicKey: agent.signPub, memberId: 'agent-new' }];
    const members = (role: 'human' | 'agent', operatorId?: string) => [{ id: 'agent-new', role, ...(operatorId ? { operatorId } : {}) }];
    const run = (d: typeof devices, m?: ReturnType<typeof members>) =>
      acceptDelegations({ roomId: room, roster: r1, candidates: [entry], devices: d, ...(m ? { members: m } : {}) }).then(r => r.entries.length);
    expect(await run(devices, members('agent', 'bob'))).toBe(1);
    // The service lists the device under another member, the member as a person, or as another operator's agent.
    expect(await run([...listed(host, bob), { id: agent.id, publicKey: agent.signPub, memberId: 'someone-else' }], members('agent', 'bob'))).toBe(0);
    expect(await run(devices, members('human'))).toBe(0);
    expect(await run(devices, members('agent', 'carol'))).toBe(0);
    // A person the host certified under that member id: the agent entry may not share it.
    const person = await makeDevice('agent-new');
    const personEntry = await certify(host, person, r1);
    const both = await acceptDelegations({ roomId: room, roster: r1, candidates: [personEntry, entry], devices: [...devices, { id: person.id, publicKey: person.signPub, memberId: 'agent-new' }] });
    expect(both.entries.map(e => e.id)).toEqual([person.id]);
  });
});

describe('trusted devices', () => {
  test('without a roster the service list counts; with one, or with a host pin, only trusted devices do', async () => {
    const host = await makeDevice('alice'), ghost = await makeDevice('alice');
    const r1 = await rosterOf(host, [host]);
    expect(new TrustedDevices(undefined).admits(ghost.id)).toBe(true);
    expect(new TrustedDevices(undefined, [], true).admits(ghost.id)).toBe(false);
    const trusted = new TrustedDevices(r1);
    expect(trusted.admits(ghost.id)).toBe(false);
    expect(trusted.admits(host.id)).toBe(true);
    expect(trusted.unconfirmed(listed(host, ghost), host.id)).toEqual([ghost.id]);
    // Certificates count only beside a roster.
    expect(new TrustedDevices(undefined, [await certify(host, ghost, r1)]).has(ghost.id)).toBe(false);
  });
});

describe('former signers come from the verified roster, never from the service (B2)', () => {
  const formerOf = (d: Dev, memberId = d.memberId, extra: { revoked?: true; retiredAt?: number } = {}) => ({ id: d.id, publicKey: d.signPub, memberId, ...extra });
  type Former = ReturnType<typeof formerOf>;
  const signer = (roster: SignedRoster, history: SignedRoster[], formerDevices: Former[] | undefined, deviceId: string, at: unknown) =>
    rosterSigner({ trust: new TrustedDevices(roster, [], true), roster, history, formerDevices, deviceId, at });
  const record = (roster: SignedRoster, history: SignedRoster[], formerDevices: Former[] | undefined, deviceId: string) =>
    formerSigner({ roster, history, formerDevices, deviceId });

  test('a device the service lists as former but the roster does not record as removed signs nothing', async () => {
    const host = await makeDevice('alice'), gone = await makeDevice('bob');
    const r1 = await rosterOf(host, [host]);
    const service = [formerOf(gone, 'bob', { retiredAt: 5000 })];
    expect(signer(r1, [r1], service, gone.id, 1)).toBeUndefined();
    expect(record(r1, [r1], service, gone.id)).toBeUndefined();
  });

  test('a waiting device is never a signer, whatever the service lists', async () => {
    const host = await makeDevice('alice'), waiting = await makeDevice('bob');
    const r1 = await rosterOf(host, [host]);
    const { cap: _cap, ...waitingEntry } = await entryOf(waiting);
    const body: RosterBody = { ...r1.body, version: 2, waiting: [waitingEntry] };
    const r2 = { body, signature: r1.signature } as SignedRoster;
    const service = [formerOf(waiting, 'bob', { retiredAt: 5000 })];
    expect(new TrustedDevices(r2, [], true).has(waiting.id)).toBe(false);
    expect(signer(r2, [r1, r2], service, waiting.id, 1)).toBeUndefined();
    // Removed after only waiting in the rosters kept here: it was never trusted, so it signs nothing, its service record
    // notwithstanding.
    const r3 = { body: { ...r1.body, version: 3, removed: [{ id: waiting.id, at: 5000, revoked: false }] }, signature: r1.signature } as SignedRoster;
    expect(signer(r3, [r1, r2, r3], service, waiting.id, 1)).toBeUndefined();
    expect(record(r3, [r1, r2, r3], service, waiting.id)).toBeUndefined();
  });

  test('a listed device kept waiting and then removed signs only what it dated before it was kept waiting', async () => {
    const host = await makeDevice('alice'), gone = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, gone]);
    const goneEntry = r1.body.devices.find(d => d.id === gone.id)!;
    const { cap: _cap, ...waitingEntry } = goneEntry;
    const r2 = { body: { ...r1.body, version: 2, at: r1.body.at + 10, devices: r1.body.devices.filter(d => d.id !== gone.id), waiting: [waitingEntry] }, signature: r1.signature } as SignedRoster;
    const removedAt = r2.body.at + 1_000;
    const r3 = { body: { ...r1.body, version: 3, at: removedAt, devices: r2.body.devices, removed: [{ id: gone.id, at: removedAt, revoked: false }] }, signature: r1.signature } as SignedRoster;
    expect(record(r3, [r1, r2, r3], undefined, gone.id)).toMatchObject({ publicKey: gone.signPub, memberId: 'bob', retiredAt: r2.body.at });
    expect(signer(r3, [r1, r2, r3], undefined, gone.id, r2.body.at)?.memberId).toBe('bob');
    expect(signer(r3, [r1, r2, r3], undefined, gone.id, r2.body.at + 1)).toBeUndefined();
  });

  test("a removed device signs up to its removal, under the member the kept rosters gave it, not the service's", async () => {
    const host = await makeDevice('alice'), gone = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, gone]);
    const r2 = await rosterOf(host, [host], 2, r1, [{ id: gone.id, at: 5000, revoked: false }]);
    // The service claims the device was carol's, and that it left later than the roster says.
    const service = [formerOf(gone, 'carol', { retiredAt: 9000 })];
    expect(record(r2, [r1, r2], service, gone.id)).toEqual({ id: gone.id, publicKey: gone.signPub, memberId: 'bob', role: 'human', retiredAt: 5000, revoked: false });
    expect(signer(r2, [r1, r2], service, gone.id, 4999)).toEqual({ publicKey: gone.signPub, memberId: 'bob' });
    expect(signer(r2, [r1, r2], service, gone.id, 5000)?.memberId).toBe('bob');
    expect(signer(r2, [r1, r2], service, gone.id, 5001)).toBeUndefined();
    expect(signer(r2, [r1, r2], service, gone.id, undefined)).toBeUndefined();
    // Without the service's record the kept roster alone is enough.
    expect(signer(r2, [r1, r2], undefined, gone.id, 1)?.publicKey).toBe(gone.signPub);
  });

  test('a revoked device signs nothing, and keeps its record for attribution', async () => {
    const host = await makeDevice('alice'), gone = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, gone]);
    const r2 = await rosterOf(host, [host], 2, r1, [{ id: gone.id, at: 5000, revoked: true }]);
    expect(signer(r2, [r1, r2], undefined, gone.id, 1)).toBeUndefined();
    expect(record(r2, [r1, r2], undefined, gone.id)).toMatchObject({ id: gone.id, memberId: 'bob', revoked: true });
  });

  test('a device removed before this one joined takes its key from the screened service record, and its member and role from the removal, never the service', async () => {
    const host = await makeDevice('alice'), gone = await makeDevice('bob');
    const r2 = await rosterOf(host, [host], 2, undefined, [{ id: gone.id, at: 5000, revoked: false, memberId: 'bob', person: true }]);
    // The service names another member: the removal's member and role stand.
    expect(record(r2, [r2], [formerOf(gone, 'mallory')], gone.id)).toMatchObject({ publicKey: gone.signPub, memberId: 'bob', role: 'human', retiredAt: 5000 });
    expect(signer(r2, [r2], [formerOf(gone, 'mallory')], gone.id, 1)).toEqual({ publicKey: gone.signPub, memberId: 'bob' });
    // A removal from before removals named their member: attributed to no member, with the least role.
    const unnamed = await rosterOf(host, [host], 2, undefined, [{ id: gone.id, at: 5000, revoked: false }]);
    expect(record(unnamed, [unnamed], [formerOf(gone)], gone.id)).toMatchObject({ publicKey: gone.signPub, memberId: '', role: 'agent' });
    // The service's earlier retirement time and its revocation count too.
    expect(signer(r2, [r2], [formerOf(gone, 'bob', { retiredAt: 10 })], gone.id, 11)).toBeUndefined();
    expect(signer(r2, [r2], [formerOf(gone, 'bob', { revoked: true })], gone.id, 1)).toBeUndefined();
    // Without any record of its key it signs nothing.
    expect(signer(r2, [r2], undefined, gone.id, 1)).toBeUndefined();
  });
});

describe('the roster anchor', () => {
  test('an older roster or another one under the same version is refused; the same one re-signed is not a fork', async () => {
    const host = await makeDevice('alice'), bob = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, bob]);
    const r2 = await rosterOf(host, [host], 2, r1, [{ id: bob.id, at: 5, revoked: true }]);
    const r2fork = await rosterOf(host, [host, bob], 2, r1);
    const r2again = await signRoster(r2.body, host.sign);
    expect(await compareToAnchor(r1, r2, 2)).toBe('older');
    expect(await compareToAnchor(r1, undefined, 2)).toBe('older');
    expect(await compareToAnchor(r2fork, r2, 2)).toBe('fork');
    expect(await compareToAnchor(r2again, r2, 2)).toBe('same');
    expect(await compareToAnchor(r2, r1, 1)).toBe('newer');
    expect(await compareToAnchor(r2, undefined, 0)).toBe('newer');
  });
});

describe('the roster head: a claim only the host can make true', () => {
  test('a roster without a head, or with a head that does not match its body or signer, is refused', async () => {
    const host = await makeDevice('alice'), other = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, other]);
    expect((await verifyRoster(r1, { roomId: room })).ok).toBe(true);
    const { head: _, ...headless } = r1;
    expect(await verifyRoster(headless, { roomId: room })).toMatchObject({ ok: false, reason: 'Roster has no head' });
    expect((await verifyRoster({ ...r1, head: 'x' }, { roomId: room })).ok).toBe(false);
    // A real head, of another roster of the same host.
    const r2 = await rosterOf(host, [host], 2, r1);
    expect(await verifyRoster({ ...r1, head: r2.head }, { roomId: room })).toMatchObject({ ok: false, reason: 'Roster head does not match its body or signer' });
    // The right statement, signed by a device that is not the host.
    const forged = await other.sign(rosterHead(room, 1, await hashRosterBody(r1.body)));
    expect((await verifyRoster({ ...r1, head: forged }, { roomId: room })).ok).toBe(false);
    // Bound to its room.
    const elsewhere = await host.sign(rosterHead('another-room', 1, await hashRosterBody(r1.body)));
    expect((await verifyRoster({ ...r1, head: elsewhere }, { roomId: room })).ok).toBe(false);
  });

  test('proveClaim: the held roster\'s host signed {roomId, v, h}; anything else is unproven, and each distinct claim is verified once', async () => {
    const host = await makeDevice('alice'), insider = await makeDevice('bob');
    const r1 = await rosterOf(host, [host, insider]);
    const r2 = await rosterOf(host, [host], 2, r1);
    const h2 = await hashRosterBody(r2.body), cache = new Map<string, boolean>();
    expect(await proveClaim(room, r1, { v: 2, h: h2, s: r2.head! }, cache)).toBe(true);
    expect(await proveClaim(room, r1, { v: 2, h: h2, s: '' }, cache)).toBe(false);
    expect(await proveClaim(room, r1, { v: 2, h: h2, s: 'A'.repeat(88) }, cache)).toBe(false);
    expect(await proveClaim(room, r1, { v: 9, h: h2, s: r2.head! }, cache)).toBe(false);
    expect(await proveClaim(room, r1, { v: 2, h: 'b'.repeat(64), s: r2.head! }, cache)).toBe(false);
    expect(await proveClaim(room, r1, { v: 2, h: h2, s: await insider.sign(rosterHead(room, 2, h2)) }, cache)).toBe(false);
    expect(await proveClaim('another-room', r1, { v: 2, h: h2, s: r2.head! }, cache)).toBe(false);
    const size = cache.size;
    expect(await proveClaim(room, r1, { v: 2, h: h2, s: r2.head! }, cache)).toBe(true);
    expect(cache.size).toBe(size);
  });
});

describe('rosters signed before heads (legacy): one way up, no way back', () => {
  /** A roster as releases before heads signed it: the canonical body alone, no head mark and no head. */
  async function legacyOf(host: Dev, devices: Dev[], version = 1, previous?: SignedRoster): Promise<SignedRoster> {
    const body = canonicalize<RosterBody>({
      v: 1, room, version, prev: previous ? await hashRosterBody(previous.body) : '', at: 1_700_000_000_000 + version, host: host.id,
      devices: await Promise.all(devices.map(entryOf)), removed: [],
    });
    return { body, signature: await host.sign(body) };
  }
  /** The release before heads re-signing an unchanged roster (its periodic renewal). */
  async function legacyNext(host: Dev, previous: SignedRoster): Promise<SignedRoster> {
    const body = canonicalize<RosterBody>({ ...previous.body, version: previous.body.version + 1, at: previous.body.at + 1, prev: await hashRosterBody(previous.body) });
    return { body, signature: await host.sign(body) };
  }
  /** The upgraded host's next roster: the body before it, renewed, and signed as every roster is now (mark and head). */
  async function renewed(host: Dev, previous: SignedRoster): Promise<SignedRoster> {
    const { hv: _, ...body } = previous.body;
    return signRoster({ ...body, version: previous.body.version + 1, at: previous.body.at + 1, prev: await hashRosterBody(previous.body) }, host.sign);
  }

  test('verifyRoster: the mark in the signed body decides; a legacy roster only where allowed and never after a marked one', async () => {
    const host = await makeDevice('alice'), m = await makeDevice('mia');
    const l1 = await legacyOf(host, [host, m]);
    const m2 = await renewed(host, l1);
    expect(m2.body.hv).toBe(1);
    // Legacy: refused by default (a first roster, a roster from the service), taken where the caller allows it.
    expect(await verifyRoster(l1, { roomId: room })).toMatchObject({ ok: false, reason: 'Roster has no head' });
    expect((await verifyRoster(l1, { roomId: room, legacy: true })).ok).toBe(true);
    // The first marked roster follows a legacy one; a legacy one never follows a marked one.
    expect((await verifyRoster(m2, { roomId: room, previous: l1 })).ok).toBe(true);
    const l3 = await legacyOf(host, [host, m], 3, m2);
    expect(await verifyRoster(l3, { roomId: room, previous: m2, legacy: true })).toMatchObject({ ok: false, reason: 'Roster has no head' });
    // The service cannot strip a head the body says is there, nor pass a head off on an unmarked body.
    const { head, ...stripped } = m2;
    expect(await verifyRoster(stripped, { roomId: room, previous: l1, legacy: true })).toMatchObject({ ok: false, reason: 'Roster has no head' });
    expect((await verifyRoster({ ...l1, head }, { roomId: room, legacy: true })).ok).toBe(false);
    // Removing the mark breaks the host's signature, and any other mark is refused.
    const { hv: _, ...unmarked } = m2.body;
    expect((await verifyRoster({ body: unmarked as RosterBody, signature: m2.signature }, { roomId: room, previous: l1, legacy: true })).ok).toBe(false);
    expect((await verifyRoster({ ...m2, body: { ...m2.body, hv: 2 as unknown as 1 } }, { roomId: room, previous: l1, legacy: true })).ok).toBe(false);
  });

  test('resume: a legacy anchor is kept; a chain from it through a marked roster ends marked, and a legacy roster after it breaks the chain', async () => {
    const host = await makeDevice('alice'), m = await makeDevice('mia');
    const l1 = await legacyOf(host, [host, m]);
    const l2 = await legacyOf(host, [host, m], 2, l1);
    const m3 = await renewed(host, l2);
    const legacy = await resumeRosterAnchor({ roomId: room, history: [l1, l2], anchorHost: host.id });
    expect(legacy.roster).toBe(l2);
    expect((await resumeRosterAnchor({ roomId: room, history: [l1, l2, m3], anchorHost: host.id })).roster).toBe(m3);
    // Kept state no release writes (a legacy roster above a marked one) resumes nothing from the legacy roster.
    const l4 = await legacyOf(host, [host, m], 4, m3);
    const after = await resumeRosterAnchor({ roomId: room, history: [l1, l2, m3, l4], anchorHost: host.id });
    expect(after.roster).toBeUndefined();
    expect(after.highest).toBe(4);
  });

  test('catch-up: legacy steps lead up to the first marked roster; a chain that ends unmarked, or goes back to unmarked, is refused', async () => {
    const host = await makeDevice('alice'), m = await makeDevice('mia');
    const l1 = await legacyOf(host, [host, m]);
    const l2 = await legacyNext(host, l1);
    const m3 = await renewed(host, l2);
    const m4 = await renewed(host, m3);
    const answer = (...steps: unknown[]) => async () => ({ steps, complete: true });
    const up = await catchUpToRoster({ roomId: room, anchor: l1, anchorHost: host.id, target: m4, fetch: answer({ roster: l2 }, { roster: m3 }, { refresh: { version: 4, at: m4.body.at, signature: m4.signature, head: m4.head } }) });
    expect(up.reason).toBeUndefined();
    expect(up.reached?.body.hv).toBe(1);
    expect(await hashRosterBody(up.reached!.body)).toBe(await hashRosterBody(m4.body));
    // A legacy refresh rebuilds as legacy (no head) and verifies as a step on the way.
    const viaRefresh = await catchUpToRoster({ roomId: room, anchor: l1, anchorHost: host.id, target: m3, fetch: answer({ refresh: { version: 2, at: l2.body.at, signature: l2.signature } }, { roster: m3 }) });
    expect(viaRefresh.reason).toBeUndefined();
    expect(viaRefresh.reached).toBe(m3);
    // Ending on a legacy roster: not taken.
    const flat = await catchUpToRoster({ roomId: room, anchor: l1, anchorHost: host.id, target: l2, fetch: answer({ roster: l2 }) });
    expect(flat.reached).toBeUndefined();
    expect(flat.reason).toContain('has no head');
    // After the marked roster, a legacy one is refused even on the way to a marked one.
    const l4 = await legacyOf(host, [host, m], 4, m3);
    const m5 = await renewed(host, l4);
    const back = await catchUpToRoster({ roomId: room, anchor: l1, anchorHost: host.id, target: m5, fetch: answer({ roster: l2 }, { roster: m3 }, { roster: l4 }, { roster: m5 }) });
    expect(back.reached).toBeUndefined();
    expect(back.reason).toContain('roster version 4: Roster has no head');
    const fromMarked = await catchUpToRoster({ roomId: room, anchor: m3, anchorHost: host.id, target: m5, fetch: answer({ roster: l4 }, { roster: m5 }) });
    expect(fromMarked.reached).toBeUndefined();
  });

  test('a device on a legacy anchor proves headed claims with the host key it holds, and gossip leads it across', async () => {
    const host = await makeDevice('alice'), insider = await makeDevice('bob');
    const l1 = await legacyOf(host, [host, insider]);
    const m2 = await renewed(host, l1);
    const h2 = await hashRosterBody(m2.body), cache = new Map<string, boolean>();
    const claim = { v: 2, h: h2, s: m2.head! };
    expect(judgeClaim({ v: 1, h: await hashRosterBody(l1.body) }, claim)).toBe('behind');
    expect(await proveClaim(room, l1, claim, cache)).toBe(true);
    // What it cannot be fooled with: an insider's statement, or an empty one (what a legacy anchor itself shows).
    expect(await proveClaim(room, l1, { v: 2, h: h2, s: await insider.sign(rosterHead(room, 2, h2)) }, cache)).toBe(false);
    expect(await proveClaim(room, l1, { v: 2, h: h2, s: '' }, cache)).toBe(false);
    const caught = await catchUpToRoster({ roomId: room, anchor: l1, anchorHost: host.id, target: claim, now: m2.body.at, fetch: async () => ({ steps: [{ roster: m2 }], complete: true }) });
    expect(caught.reached).toBe(m2);
  });
});

describe('catching up through the signed roster chain', () => {
  /** A roster `from` signs: its own, or (to another host) a host transfer. */
  async function stepOf(from: Dev, to: Dev, devices: Dev[], previous: SignedRoster, removed: RosterBody['removed'] = []): Promise<SignedRoster> {
    return signRoster({
      v: 1, room, version: previous.body.version + 1, prev: await hashRosterBody(previous.body), at: previous.body.at + 1, host: to.id,
      devices: await Promise.all(devices.map(entryOf)), removed,
    }, from.sign);
  }
  /** A host's periodic re-signing of an unchanged roster. */
  async function refreshOf(host: Dev, previous: SignedRoster): Promise<SignedRoster> {
    return signRoster({ ...previous.body, version: previous.body.version + 1, at: previous.body.at + 1, prev: await hashRosterBody(previous.body) }, host.sign);
  }
  const answer = (...steps: unknown[]) => async () => ({ steps, complete: true });

  test('offline across one host transfer: every step verifies and the device reaches the new host', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('alice'), m = await makeDevice('mia');
    const r1 = await rosterOf(a, [a, b, m]);
    const r2 = await stepOf(a, b, [a, b, m], r1);
    const r3 = await stepOf(b, b, [b, m], r2, [{ id: a.id, at: 9, revoked: false }]);
    const asked: number[] = [];
    const out = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: async since => { asked.push(since); return { steps: [{ roster: r2 }, { roster: r3 }], complete: true }; } });
    expect(out.reason).toBeUndefined();
    expect(out.reached).toBe(r3);
    expect(out.host).toBe(b.id);
    expect(out.before).toBe(r2);
    expect(asked).toEqual([1]);
  });

  test('offline across two host transfers', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('alice'), c = await makeDevice('alice');
    const r1 = await rosterOf(a, [a, b, c]);
    const r2 = await stepOf(a, b, [a, b, c], r1);
    const r3 = await stepOf(b, c, [b, c], r2, [{ id: a.id, at: 9, revoked: false }]);
    const r4 = await stepOf(c, c, [c], r3, [{ id: a.id, at: 9, revoked: false }, { id: b.id, at: 10, revoked: false }]);
    const out = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r4, fetch: answer({ roster: r2 }, { roster: r3 }, { roster: r4 }) });
    expect(out.reached).toBe(r4);
    expect(out.host).toBe(c.id);
  });

  test('many ordinary versions, sent as compact refreshes over several bounded answers', async () => {
    const a = await makeDevice('alice'), m = await makeDevice('mia');
    const chain = [await rosterOf(a, [a, m])];
    for (let i = 0; i < 600; i++) chain.push(await refreshOf(a, chain.at(-1)!));
    const target = chain.at(-1)!;
    const asked: number[] = [];
    const out = await catchUpToRoster({
      roomId: room, anchor: chain[0], anchorHost: a.id, target,
      fetch: async since => {
        asked.push(since);
        const steps = chain.filter(r => r.body.version > since).slice(0, 256).map(r => ({ refresh: { version: r.body.version, at: r.body.at, signature: r.signature, head: r.head } }));
        return { steps, complete: steps.at(-1)?.refresh.version === target.body.version };
      },
    });
    expect(out.reason).toBeUndefined();
    expect(out.reached?.body.version).toBe(601);
    expect(await hashRosterBody(out.reached!.body)).toBe(await hashRosterBody(target.body));
    expect(asked).toEqual([1, 257, 513]);
  });

  test('a step the service withholds leaves the device at its anchor', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('alice');
    const r1 = await rosterOf(a, [a, b]);
    const r2 = await stepOf(a, b, [a, b], r1);
    const r3 = await stepOf(b, b, [a, b], r2);
    const skipped = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer({ roster: r3 }) });
    expect(skipped.reached).toBeUndefined();
    expect(skipped.reason).toContain('version 3 where version 2 was due');
    const none = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer() });
    expect(none.reached).toBeUndefined();
    const short = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer({ roster: r2 }) });
    expect(short.reached).toBeUndefined();
    expect(short.reason).toContain('did not send every roster between version 2 and version 3');
    const refused = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: async () => { throw new Error('404'); } });
    expect(refused.reached).toBeUndefined();
    expect(refused.reason).toContain('did not send the rosters after version 1');
  });

  test('a forged or reordered step is refused, and so is an old host taking the room back after a transfer', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('bob'), x = await makeDevice('mallory');
    const r1 = await rosterOf(a, [a, b]);
    const r2 = await stepOf(a, b, [a, b], r1);
    const r3 = await stepOf(b, b, [a, b], r2);
    // A transfer signed by someone other than the host.
    const forged = await stepOf(x, x, [x, b], r1);
    const f = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: forged, fetch: answer({ roster: forged }) });
    expect(f.reached).toBeUndefined();
    expect(f.reason).toContain('roster version 2');
    // A signature from the host over another body.
    const tampered = { body: { ...r2.body, devices: [await entryOf(x), ...r2.body.devices] }, signature: r2.signature };
    expect((await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer({ roster: tampered }, { roster: r3 }) })).reached).toBeUndefined();
    const reordered = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer({ roster: r3 }, { roster: r2 }) });
    expect(reordered.reached).toBeUndefined();
    // After a cross-member transfer to b, a roster a signs naming itself does not follow: only b's member may sign or hand on.
    const retaken = await stepOf(a, a, [a, b], r2);
    const back = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: retaken, fetch: answer({ roster: r2 }, { roster: retaken }) });
    expect(back.reached).toBeUndefined();
    expect(back.reason).toContain('roster version 3');
  });

  test('two different rosters under one version are a fork, and a chain that does not start at the anchor is refused', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('alice'), m = await makeDevice('mia');
    const r1 = await rosterOf(a, [a, b, m]);
    const r2 = await stepOf(a, b, [a, b, m], r1);
    const r2other = await stepOf(a, a, [a, b], r1, [{ id: m.id, at: 5, revoked: true }]);
    const r3 = await stepOf(b, b, [b, m], r2);
    // The service shows r2other as current and sends r2 in the chain.
    const fork = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r2other, fetch: answer({ roster: r2 }) });
    expect(fork.reached).toBeUndefined();
    expect(fork.reason).toContain('two different rosters under version 2');
    // An answer that starts at the anchor's version must be the anchor.
    const r1other = await rosterOf(a, [a, m]);
    const wrongStart = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer({ roster: r1other }, { roster: r2 }, { roster: r3 }) });
    expect(wrongStart.reached).toBeUndefined();
    expect(wrongStart.reason).toContain('differs from the one this device holds');
    expect((await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: r3, fetch: answer({ roster: r1 }, { roster: r2 }, { roster: r3 }) })).reached).toBe(r3);
  });

  test('a malformed answer or step is refused, and the number of answers is bounded', async () => {
    const a = await makeDevice('alice');
    const chain = [await rosterOf(a, [a])];
    for (let i = 0; i < 40; i++) chain.push(await refreshOf(a, chain.at(-1)!));
    const target = chain.at(-1)!;
    expect((await catchUpToRoster({ roomId: room, anchor: chain[0], anchorHost: a.id, target, fetch: async () => 'nope' })).reason).toContain('malformed roster chain');
    expect((await catchUpToRoster({ roomId: room, anchor: chain[0], anchorHost: a.id, target, fetch: answer({ refresh: { version: 'x' } }) })).reason).toContain('malformed roster');
    let asks = 0;
    const slow = await catchUpToRoster({
      roomId: room, anchor: chain[0], anchorHost: a.id, target, maxAnswers: 16,
      fetch: async since => { asks++; return { steps: [{ roster: chain[since] }], complete: false }; },
    });
    expect(slow.reached).toBeUndefined();
    expect(asks).toBe(16);
  });

  test('to a device\'s claim (a version and a body hash): the service\'s chain must reach that version with that hash; a step dated ahead is refused', async () => {
    const a = await makeDevice('alice'), m = await makeDevice('mia'), x = await makeDevice('xavier');
    const r1 = await rosterOf(a, [a, m, x]);
    const r2 = await stepOf(a, a, [a, m, x], r1);
    const r3 = await stepOf(a, a, [a, m], r2, [{ id: x.id, at: 9, revoked: true }]);
    const claim = { v: 3, h: await hashRosterBody(r3.body) };
    const asked: number[] = [];
    const out = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: claim, now: r3.body.at, fetch: async since => { asked.push(since); return { steps: [{ roster: r2 }, { roster: r3 }], complete: true }; } });
    expect(out.reached).toBe(r3);
    expect(asked).toEqual([1]);
    // At least that version: a claim of v2 is met by the chain to v2 (the walk stops at the claimed version).
    expect((await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: { v: 2, h: await hashRosterBody(r2.body) }, now: r3.body.at, fetch: answer({ roster: r2 }, { roster: r3 }) })).reached).toBe(r2);
    // The service's v3 is not the one claimed: two rosters under one version.
    const other = await rosterOf(a, [a, m, x], 3, r2);
    const forked = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: { v: 3, h: await hashRosterBody(other.body) }, now: r3.body.at, fetch: answer({ roster: r2 }, { roster: r3 }) });
    expect(forked.reached).toBeUndefined();
    expect(forked.reason).toContain('two different rosters under version 3');
    // The service has no chain to the claimed version: the device stays where it is.
    const withheld = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: { v: 9, h: 'c'.repeat(64) }, now: r3.body.at, fetch: answer({ roster: r2 }, { roster: r3 }) });
    expect(withheld.reached).toBeUndefined();
    expect(withheld.reason).toContain('did not send every roster between version 3 and version 9');
    // A step dated more than ten minutes ahead of this device's clock stops the walk.
    const ahead = await catchUpToRoster({ roomId: room, anchor: r1, anchorHost: a.id, target: claim, now: r3.body.at - ROSTER_MAX_AHEAD_MS - 1, fetch: answer({ roster: r2 }, { roster: r3 }) });
    expect(ahead.reached).toBeUndefined();
    expect(ahead.reason).toContain('roster version 3 is dated ahead of this device\'s clock');
  });

  test('judgeClaim: a newer version is behind, the same version under another hash a fork, and a malformed or empty claim nothing', () => {
    const own = { v: 4, h: 'a'.repeat(64) }, s = 'S'.repeat(88);
    expect(judgeClaim(own, { v: 5, h: 'b'.repeat(64), s })).toBe('behind');
    expect(judgeClaim(own, { v: 4, h: 'a'.repeat(64), s })).toBe('same');
    expect(judgeClaim(own, { v: 4, h: 'b'.repeat(64), s })).toBe('fork');
    expect(judgeClaim(own, { v: 3, h: 'b'.repeat(64), s })).toBe('older');
    // An unsigned claim is still judged by its numbers; whether it is proven is a separate check (proveClaim).
    expect(judgeClaim(own, { v: 5, h: 'b'.repeat(64), s: '' })).toBe('behind');
    expect(judgeClaim(own, { v: 0, h: '', s: '' })).toBeUndefined();
    expect(judgeClaim(own, { v: 5, h: 'XYZ', s })).toBeUndefined();
    expect(judgeClaim(own, { v: -1, h: 'a'.repeat(64), s })).toBeUndefined();
    expect(judgeClaim(own, { v: 5, h: 'b'.repeat(64) })).toBeUndefined();
    expect(judgeClaim(own, { v: 5, h: 'b'.repeat(64), s: 'S'.repeat(89) })).toBeUndefined();
    expect(judgeClaim(own, 'v5')).toBeUndefined();
  });

  test('listsDevice: in the roster, or by a certificate made against it; not by the service\'s word', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('alice'), late = await makeDevice('lena');
    const r1 = await rosterOf(a, [a, b]);
    expect(await listsDevice(r1, room, b.id, undefined)).toBe(true);
    expect(await listsDevice(r1, room, late.id, undefined)).toBe(false);
    expect(await listsDevice(r1, room, late.id, [await certify(a, late, r1)])).toBe(true);
    // Made against another roster, or by a device the roster does not list: not listed.
    const r0 = await rosterOf(a, [a], 2);
    expect(await listsDevice(r1, room, late.id, [await certify(a, late, r0)])).toBe(false);
    expect(await listsDevice(r1, room, late.id, [await certify(late, late, r1)])).toBe(false);
  });

  test('newlyRemoved names only the removals the next roster adds', async () => {
    const a = await makeDevice('alice'), b = await makeDevice('bob'), c = await makeDevice('carol');
    const r1 = await rosterOf(a, [a, b, c], 1, undefined, []);
    const r2 = await rosterOf(a, [a, c], 2, r1, [{ id: b.id, at: 5, revoked: true }]);
    const r3 = await rosterOf(a, [a], 3, r2, [{ id: b.id, at: 5, revoked: true }, { id: c.id, at: 6, revoked: false }]);
    expect(newlyRemoved(r1, r2)).toEqual([b.id]);
    expect(newlyRemoved(r2, r3)).toEqual([c.id]);
    expect(newlyRemoved(undefined, r3)).toEqual([b.id, c.id]);
  });
});

describe('the member a record speaks for, with a roster (R4)', () => {
  test("packetSender: with an anchor the roster's key, member, role and operator; without one the service's record", async () => {
    const host = await makeDevice('alice'), bot = await makeDevice('bot', 'agent', 'alice');
    const roster = await rosterOf(host, [host, bot]);
    const service = [{ id: bot.id, publicKey: bot.signPub, label: 'b', memberId: 'mallory', admittedAt: 1 }];
    expect(packetSender(new TrustedDevices(roster), service, bot.id)).toEqual({ id: bot.id, publicKey: bot.signPub, memberId: 'bot', role: 'agent', operatorId: 'alice' });
    expect(packetSender(new TrustedDevices(undefined, [], true), service, bot.id)).toBeUndefined();
    expect(packetSender(new TrustedDevices(undefined), service, bot.id)).toMatchObject({ memberId: 'mallory' });
    expect(packetSender(new TrustedDevices(roster), service, 'nobody')).toBeUndefined();
  });

  test('rosterSigner: prior members only from kept rosters, former devices only when the roster removed them, revoked ones never', async () => {
    const host = await makeDevice('alice'), moved = await makeDevice('bob'), left = await makeDevice('carol'), revoked = await makeDevice('dan'), ghost = await makeDevice('erin');
    const r1 = await rosterOf(host, [host, moved, left, revoked]);
    const r2 = await rosterOf(host, [host, { ...moved, memberId: 'bobby' }, left, revoked], 2, r1);
    const r3 = await rosterOf(host, [host, { ...moved, memberId: 'bobby' }], 3, r2, [{ id: left.id, at: r2.body.at + 50, revoked: false }, { id: revoked.id, at: r2.body.at + 50, revoked: true }]);
    const former = [left, revoked, ghost].map(d => ({ id: d.id, publicKey: d.signPub, memberId: 'mallory', retiredAt: r3.body.at + 1_000 }));
    const sign = (deviceId: string, at: number, expectedMemberId?: string, history = [r1, r2]) =>
      rosterSigner({ trust: new TrustedDevices(r3), roster: r3, history, formerDevices: former, deviceId, at, ...(expectedMemberId ? { expectedMemberId } : {}) });
    // Moved from bob to bobby in r2: as bob up to r2's time, only with r1 kept.
    expect(sign(moved.id, r1.body.at, 'bob')).toEqual({ publicKey: moved.signPub, memberId: 'bob' });
    expect(sign(moved.id, r2.body.at + 1, 'bob')).toEqual({ publicKey: moved.signPub, memberId: 'bobby' });
    expect(sign(moved.id, r1.body.at, 'bob', [])).toEqual({ publicKey: moved.signPub, memberId: 'bobby' });
    // Removed in r3: its kept key and member up to the roster's removal time, not the service's.
    expect(sign(left.id, r2.body.at + 10)).toEqual({ publicKey: left.signPub, memberId: 'carol' });
    expect(sign(left.id, r2.body.at + 100)).toBeUndefined();
    // Not in a kept roster (left before this device came): the service's record for its key, bound by the id; its member
    // only as the removal signed it, here none (an entry from before removals carried one), never the service's.
    expect(sign(left.id, r2.body.at + 10, undefined, [])).toEqual({ publicKey: left.signPub, memberId: '' });
    expect(sign(revoked.id, r1.body.at)).toBeUndefined();
    expect(sign(ghost.id, r1.body.at)).toBeUndefined();
    expect(sign(ghost.id, r1.body.at, undefined, [])).toBeUndefined();
  });
});

describe('a removed device no kept roster lists (round 6b, inverted PoC B)', () => {
  const keyed = async () => {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
    const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
    return { publicKey, id: await deviceId(publicKey) };
  };
  const rosterRemoving = (removed: Record<string, unknown>) => ({ body: { v: 1, room: 'r', version: 500, prev: 'a'.repeat(64), at: Date.UTC(2026, 11, 2), host: 'host-dev', removed: [removed],
    devices: [{ id: 'host-dev', memberId: 'HOST', sign: 'x', enc: 'y', encVersion: 1, encSig: 'z', role: 'human' }] }, signature: 's' } as unknown as SignedRoster);

  test('is attributed to no member when its removal carries none, whatever member the service names', async () => {
    const { publicKey, id } = await keyed(), removedAt = Date.UTC(2026, 11, 1);
    const roster = rosterRemoving({ id, at: removedAt, revoked: false });
    const formerDevices = [{ id, memberId: 'HOST', publicKey, role: 'human' as const }];
    const signer = rosterSigner({ trust: new TrustedDevices(roster), roster, history: [], formerDevices, deviceId: id, at: removedAt - 1, expectedMemberId: 'HOST' });
    expect(signer).toEqual({ publicKey, memberId: '' });
  });

  test('is attributed to the member its removal entry signed, never the service\u2019s', async () => {
    const { publicKey, id } = await keyed(), removedAt = Date.UTC(2026, 11, 1);
    const roster = rosterRemoving({ id, at: removedAt, revoked: false, memberId: 'GUEST', person: true });
    const formerDevices = [{ id, memberId: 'HOST', publicKey, role: 'human' as const }];
    expect(rosterSigner({ trust: new TrustedDevices(roster), roster, history: [], formerDevices, deviceId: id, at: removedAt - 1, expectedMemberId: 'HOST' })).toEqual({ publicKey, memberId: 'GUEST' });
    // After its removal it signs nothing.
    expect(rosterSigner({ trust: new TrustedDevices(roster), roster, history: [], formerDevices, deviceId: id, at: removedAt + 1 })).toBeUndefined();
  });

});

describe('TrustedDevices.deviceOperators (#407)', () => {
  test('exposes only host-signed listed agent bindings and omits unverified, delegated, human, self-operated or excluded devices', async () => {
    const host = await makeDevice('alice');
    const bob = await makeDevice('bob');
    const aliceAgent = await makeDevice('agent-a', 'agent', 'alice');
    const bobAgent = await makeDevice('agent-b', 'agent', 'bob');
    const unownedAgent = await makeDevice('agent-u', 'agent');
    const selfOperated = await makeDevice('agent-s', 'agent', 'agent-s');
    const delegatedAgent = await makeDevice('agent-d', 'agent', 'bob');
    const r1 = await rosterOf(host, [host, bob, aliceAgent, bobAgent, unownedAgent, selfOperated]);
    const cert = await certify(bob, delegatedAgent, r1);

    // Without a verified roster: undefined (fail closed).
    expect(new TrustedDevices(undefined).deviceOperators()).toBeUndefined();

    // Listed agents only: no humans, no operatorless/self-operated agents, no delegated-only agents.
    const trusted = new TrustedDevices(r1, [cert]);
    expect(trusted.has(delegatedAgent.id)).toBe(true);
    expect(trusted.deviceOperators()).toEqual({
      [aliceAgent.id]: { memberId: 'agent-a', operatorId: 'alice' },
      [bobAgent.id]: { memberId: 'agent-b', operatorId: 'bob' },
    });

    // Locally excluded device disappears immediately.
    const excluded = new TrustedDevices(r1, [cert], false, { ids: new Set([aliceAgent.id]), members: new Set() });
    expect(excluded.deviceOperators()).toEqual({
      [bobAgent.id]: { memberId: 'agent-b', operatorId: 'bob' },
    });

    // Removed in v2 and re-admitted under another operator in v3.
    const r2 = await rosterOf(host, [host, bob, bobAgent], 2, r1, [{ id: aliceAgent.id, at: 10, revoked: true }]);
    expect(new TrustedDevices(r2).deviceOperators()).toEqual({
      [bobAgent.id]: { memberId: 'agent-b', operatorId: 'bob' },
    });
    const reassigned = { ...aliceAgent, operatorId: 'bob' };
    const r3 = await rosterOf(host, [host, bob, bobAgent, reassigned], 3, r2);
    expect(new TrustedDevices(r3).deviceOperators()).toEqual({
      [aliceAgent.id]: { memberId: 'agent-a', operatorId: 'bob' },
      [bobAgent.id]: { memberId: 'agent-b', operatorId: 'bob' },
    });
  });
});
