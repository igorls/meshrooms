import { executeTestCommand } from './test-client';
import { expect, test } from 'bun:test';
import { deviceCodeRequest, newDeviceCodeAsk } from '../../src/browser/device-code';
import { base64, browserProtocol, deviceId as computeDeviceId, encode, type Command, type RoomStatus, type SignedCommand } from '../../src/browser/protocol';
import {
  exportRawPublicKey,
  generateEncKeyPair,
  hashRosterBody,
  signEncBinding,
  signRoster,
  type RosterBody,
  type RosterEntry,
  type SignedRoster,
} from '../../src/browser/relay-crypto';
import { signDelegatedEntry, signDeviceCapability } from '../../src/browser/roster-crypto';
import { acceptDelegations } from '../../src/browser/roster-check';
import { BrowserLobby } from './lobby';
import { getRetiredDevice } from './store';

const origin = 'http://127.0.0.1:4320';

async function makeDevice() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await computeDeviceId(publicKey);
  const enc = await exportRawPublicKey((await generateEncKeyPair(false)).publicKey);
  const session = crypto.randomUUID();
  const sign = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const signEnc = async (room: string) => ({ enc, encVersion: 1, encSig: await signEncBinding(sign, { room, deviceId: id, enc, encVersion: 1 }),
    cap: await signDeviceCapability(sign, { room, deviceId: id, enc, encVersion: 1, at: 1 }) });
  const send = async (lobby: BrowserLobby, action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
    const command: Command = { protocol: browserProtocol, origin, action, roomId, payload, id: crypto.randomUUID(), at: Date.now() };
    const signed: SignedCommand = { command, publicKey, signature: await sign(command) };
    return executeTestCommand(lobby, signed) as Promise<Record<string, unknown>>;
  };
  const status = async (lobby: BrowserLobby, roomId: string) => await send(lobby, 'status', roomId, { session }) as unknown as RoomStatus;
  const entry = async (room: string, memberId: string, role: 'human' | 'agent', extra: Partial<RosterEntry> = {}): Promise<RosterEntry> =>
    ({ id, sign: publicKey, ...(await signEnc(room)), memberId, role, ...extra });
  return { id, publicKey, sign, signEnc, send, status, entry };
}
type Device = Awaited<ReturnType<typeof makeDevice>>;

/** A room with a host and a guest, a v1 roster listing both, and `late`, a person the host admitted after it. */
async function setup() {
  const lobby = new BrowserLobby(':memory:', { origin, relayUrl: 'ws://127.0.0.1:4320/api/relay/v1' });
  const room = crypto.randomUUID();
  const host = await makeDevice(), guest = await makeDevice(), late = await makeDevice();
  await host.send(lobby, 'create', room, { title: 'Delegations', name: 'Alex', label: 'Browser', ...(await host.signEnc(room)) });
  await guest.send(lobby, 'request', room, { name: 'Sam', label: 'Laptop', kind: 'person', ...(await guest.signEnc(room)) });
  await host.send(lobby, 'decide', room, { requestId: (await host.status(lobby, room)).requests![0]!.id, admit: true });
  const st = await host.status(lobby, room);
  const hostMember = st.memberId!, guestMember = st.members!.find(m => m.name === 'Sam')!.id;
  const body: RosterBody = {
    v: 1, room, version: 1, prev: '', at: Date.now(), host: host.id,
    devices: [await host.entry(room, hostMember, 'human'), await guest.entry(room, guestMember, 'human')].sort((a, b) => a.id.localeCompare(b.id)),
    removed: [],
  };
  const roster = await signRoster(body, host.sign);
  await host.send(lobby, 'roster-publish', room, { roster });
  await late.send(lobby, 'request', room, { name: 'Kim', label: 'Phone', kind: 'person', ...(await late.signEnc(room)) });
  await host.send(lobby, 'decide', room, { requestId: (await host.status(lobby, room)).requests!.find(r => r.device.id === late.id)!.id, admit: true });
  const lateMember = (await host.status(lobby, room)).members!.find(m => m.name === 'Kim')!.id;
  return { lobby, room, host, guest, late, hostMember, guestMember, lateMember, roster };
}

async function certify(by: Device, room: string, subject: RosterEntry, roster: SignedRoster) {
  return { ...subject, cert: await signDelegatedEntry(by.sign, room, subject, by.id, { version: roster.body.version, hash: await hashRosterBody(roster.body) }) };
}

test('roster-delegate: the service carries a host device certificate to members, who accept it', async () => {
  const { lobby, room, host, guest, late, lateMember, roster } = await setup();
  try {
    const subject = await late.entry(room, lateMember, 'human');
    await host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, subject, roster) });
    const seen = await guest.status(lobby, room);
    expect(seen.delegations?.map(d => d.id)).toEqual([late.id]);
    const { entries, rejected } = await acceptDelegations({ roomId: room, roster, candidates: seen.delegations, devices: seen.devices, formerDevices: seen.formerDevices, members: seen.members });
    expect(rejected).toEqual([]);
    expect(entries.map(e => e.id)).toEqual([late.id]);
  } finally {
    lobby.close();
  }
});

test('roster-delegate: refuses certificates that members would refuse, and from anyone but their signer', async () => {
  const { lobby, room, host, guest, late, lateMember, roster } = await setup();
  try {
    const subject = await late.entry(room, lateMember, 'human');
    const valid = await certify(host, room, subject, roster);
    // Sent by another device than the one that signed it.
    await expect(guest.send(lobby, 'roster-delegate', room, { entry: valid })).rejects.toMatchObject({ status: 403 });
    // A guest certifying another person's device: no authority.
    await expect(guest.send(lobby, 'roster-delegate', room, { entry: await certify(guest, room, subject, roster) })).rejects.toMatchObject({ status: 400 });
    // A ghost: a device the room does not hold.
    const ghost = await makeDevice();
    await expect(host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, await ghost.entry(room, lateMember, 'human'), roster) })).rejects.toMatchObject({ status: 409 });
    // The device's key substituted.
    await expect(host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, { ...subject, sign: ghost.publicKey }, roster) })).rejects.toMatchObject({ status: 409 });
    // Another member than the room's record.
    await expect(host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, { ...subject, memberId: crypto.randomUUID() }, roster) })).rejects.toMatchObject({ status: 400 });
    // Made against another roster than the one the service holds.
    const forged = { ...subject, cert: await signDelegatedEntry(host.sign, room, subject, host.id, { version: 1, hash: await hashRosterBody({ ...roster.body, at: roster.body.at + 1 }) }) };
    await expect(host.send(lobby, 'roster-delegate', room, { entry: forged })).rejects.toMatchObject({ status: 400 });
    // Not bound to a roster at all.
    const unbound = { ...subject, cert: await signDelegatedEntry(host.sign, room, subject, host.id) };
    await expect(host.send(lobby, 'roster-delegate', room, { entry: unbound })).rejects.toMatchObject({ status: 400 });
    // A device the roster already lists.
    const listed = roster.body.devices.find(d => d.id === guest.id)!;
    await expect(host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, listed, roster) })).rejects.toMatchObject({ status: 400 });
    // A stranger.
    const stranger = await makeDevice();
    await expect(stranger.send(lobby, 'roster-delegate', room, { entry: valid })).rejects.toMatchObject({ status: 403 });
    expect((await guest.status(lobby, room)).delegations).toBeUndefined();
  } finally {
    lobby.close();
  }
});

test('roster-delegate: a new roster drops the certificates made against the old one, and a removed device loses its own', async () => {
  const { lobby, room, host, guest, late, lateMember, roster } = await setup();
  try {
    await host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, await late.entry(room, lateMember, 'human'), roster) });
    expect((await guest.status(lobby, room)).delegations).toHaveLength(1);
    const v2 = await signRoster({ ...roster.body, version: 2, prev: await hashRosterBody(roster.body), at: Date.now() }, host.sign);
    await host.send(lobby, 'roster-publish', room, { roster: v2 });
    expect((await guest.status(lobby, room)).delegations).toBeUndefined();
    // A certificate made against the old roster is refused now.
    await expect(host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, await late.entry(room, lateMember, 'human'), roster) })).rejects.toMatchObject({ status: 400 });
    await host.send(lobby, 'roster-delegate', room, { entry: await certify(host, room, await late.entry(room, lateMember, 'human'), v2) });
    expect((await guest.status(lobby, room)).delegations).toHaveLength(1);
    await host.send(lobby, 'remove', room, { deviceId: late.id });
    expect((await guest.status(lobby, room)).delegations).toBeUndefined();
  } finally {
    lobby.close();
  }
});

test('agent-redeem: a revoked device waits for the host whoever made the link, and stays revoked until admitted', async () => {
  const { lobby, room, host } = await setup();
  try {
    const bot = await makeDevice();
    const first = await host.send(lobby, 'agent-invite', room, { name: 'Helper' }) as { token: string };
    await bot.send(lobby, 'agent-redeem', room, { token: first.token, label: 'Agent', ...(await bot.signEnc(room)) });
    expect((await host.status(lobby, room)).devices!.some(d => d.id === bot.id)).toBe(true);
    await host.send(lobby, 'remove', room, { deviceId: bot.id });
    expect(getRetiredDevice((lobby as unknown as { db: Parameters<typeof getRetiredDevice>[0] }).db, room, bot.id)?.revoked).toBe(true);
    // The host's own link: before, the device came straight back and its revoked record was dropped.
    const second = await host.send(lobby, 'agent-invite', room, { name: 'Helper Two' }) as { token: string };
    await bot.send(lobby, 'agent-redeem', room, { token: second.token, label: 'Agent', ...(await bot.signEnc(room)) });
    const st = await host.status(lobby, room);
    expect(st.devices!.some(d => d.id === bot.id)).toBe(false);
    const request = st.requests!.find(r => r.device.id === bot.id)!;
    expect(request).toMatchObject({ kind: 'agent', state: 'pending' });
    expect(getRetiredDevice((lobby as unknown as { db: Parameters<typeof getRetiredDevice>[0] }).db, room, bot.id)?.revoked).toBe(true);
    // The host decides.
    await host.send(lobby, 'decide', room, { requestId: request.id, admit: true });
    expect((await host.status(lobby, room)).devices!.some(d => d.id === bot.id)).toBe(true);
  } finally {
    lobby.close();
  }
});

test('link answers which device it admitted, for the linking device to certify', async () => {
  const { lobby, room, guest } = await setup();
  try {
    const phone = await makeDevice();
    const asked = await deviceCodeRequest(newDeviceCodeAsk(), room, phone.publicKey);
    await phone.send(lobby, 'request', room, { name: 'Sam', label: 'Phone', kind: 'companion', ...asked, ...(await phone.signEnc(room)) });
    const answer = await guest.send(lobby, 'link', room, { lookups: [asked.lookup] });
    expect(answer.admitted).toBe(true);
    // With the proof its request carried, which the linking device checks under the code (src/browser/device-code.ts).
    expect(answer.linked).toEqual({ id: phone.id, publicKey: phone.publicKey, requestId: expect.any(String), codeProof: asked.codeProof });
  } finally {
    lobby.close();
  }
});
