import { companionRoster } from './test-companion-roster';
/**
 * Linking a phone end to end: the real lobby, a phone asking as the current page does (askPhoneRooms), and a person's
 * BrowserSource previewing and linking it as the "Connect your phone" screen does (previewPhone, linkPhoneRooms), with a
 * malicious-service shim between that person's device and the lobby that swaps keys, copies and strips proofs, and links
 * a key of its own. Only the phone's own key, proven under the bind key, is ever vouched for.
 */
import { beforeEach, expect, test } from 'bun:test';
import { BrowserLobby } from '../../server/browser/lobby';
import { executeTestCommand, client } from '../../server/browser/test-client';
import type { BrowserApi } from './client';
import { verifyCompanionAttestation } from './companion-attest';
import { joinProof } from './join-proof';
import { encodeSecret, newSecret, pairingProof, pairingSas, decodeSecret } from './pairing';
import { askPhoneRooms, linkPhoneRooms, phoneKeys, previewPhone, type PairLinker } from './phone-pairing';
import { browserProtocol, deviceId, type Command, type RoomStatus } from './protocol';
import { BrowserSource } from './source';
import { identity, resetIdentityCache, sign } from './storage';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';

installFakeIndexedDB();
beforeEach(() => { fakeStorage.records.clear(); resetIdentityCache(); });

const origin = 'http://127.0.0.1:4320';
type Tamper = { answer?: (action: string, payload: Record<string, unknown>, answer: Record<string, unknown>) => Record<string, unknown> };

async function setup(options: { hostApprovesDevices?: boolean } = {}) {
  const lobby = new BrowserLobby(':memory:', { origin });
  const host = await client(lobby), room = crypto.randomUUID();
  await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
  if (options.hostApprovesDevices) await host.send('settings', room, { hostApprovesDevices: true });
  // Everything Sam's browser (this test's storage identity) sends, and what the shim does to the answers.
  const tamper: Tamper = {}, wire: Record<string, unknown>[] = [];
  const api = {
    command: async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
      const i = await identity();
      wire.push(payload);
      const command: Command = { protocol: browserProtocol, origin, id: crypto.randomUUID(), at: Date.now(), action, roomId, payload };
      const answer = await executeTestCommand(lobby, { command, publicKey: i.publicKey, signature: await sign(command) }) as Record<string, unknown>;
      return (tamper.answer ? tamper.answer(action, payload, answer) : answer) as unknown as RoomStatus;
    },
  } as unknown as BrowserApi;
  const source = new BrowserSource(api, 15, 100, 15);
  await source.command('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
  await host.send('decide', room, { requestId: (await host.status(room)).requests!.find(r => r.name === 'Sam')!.id, admit: true });
  const sam = await identity();
  const samMember = (await host.status(room)).devices!.find(d => d.id === sam.id)!.memberId;
  const vouches: unknown[] = [];
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(room, { vouch: async (v: unknown) => { vouches.push(v); }, ownMember: () => samMember, requestDevice: () => undefined });
  // The screen's linker (web/src/app/features/phone/phone-pairing-run.ts resolveLink).
  const linker: PairLinker = (roomId, secret, o) => source.command('link', roomId, { pairing: secret, phone: true,
    ...(o?.preview ? { preview: true } : {}), ...(o?.revoke ? { revoke: true } : {}), ...(o?.expectKey ? { expectKey: o.expectKey } : {}), ...(o?.bindKey ? { bindKey: o.bindKey } : {}) });
  const n = newSecret(), keys = await phoneKeys(n);
  const phone = await client(lobby);
  const ask = (rooms: string[], device = phone) => askPhoneRooms({ rooms, secret: n, trustedDevice: sam.id, publicKey: device.publicKey, label: 'iPhone (Safari)',
    request: (id, payload) => device.send('request', id, payload), report: (id, state, problem) => { if (state === 'failed') throw new Error(problem); } });
  const confirm = async (expectKey: string | undefined, rooms = [room]) => {
    const problems: Record<string, string | undefined> = {};
    const done = await linkPhoneRooms({ rooms, secret: keys.link, stopped: () => false, sleep: async () => {},
      link: (id, secret) => linker(id, secret, { bindKey: keys.bind, ...(expectKey ? { expectKey } : {}) }), report: (id, state, problem) => { if (state === 'failed') problems[id] = problem; } });
    return { states: done.states, problems };
  };
  return { lobby, host, room, source, tamper, wire, sam, samMember, vouches, linker, n, keys, phone, ask, confirm };
}
const unverified = 'The device this code linked could not be verified. Remove any device you do not recognise and tell the room\'s host.';

test('the phone the person scanned is linked and vouched for as checked; the room service never holds the code\'s secret or the bind key', async () => {
  const { lobby, room, wire, vouches, linker, n, keys, phone, ask, confirm } = await setup();
  try {
    await ask([room]);
    const seen = (await previewPhone({ rooms: [room], secret: n, link: linker }))!;
    expect(seen.publicKey).toBe(phone.publicKey);
    expect(seen.words).toBe(await pairingSas(n, phone.publicKey));
    expect((await confirm(seen.publicKey)).states).toEqual({ [room]: 'joined' });
    await Bun.sleep(1);
    expect(vouches).toEqual([{ device: { id: await deviceId(phone.publicKey), publicKey: phone.publicKey }, decided: true, bound: true }]);
    const sent = JSON.stringify(wire);
    for (const kept of [encodeSecret(n), keys.bind]) expect(sent).not.toContain(kept);
  } finally { lobby.close(); }
});

test('a malicious service gets no key of its own vouched for: not by swapping the preview, the linked key or the proof, nor by linking its own device', async () => {
  const { lobby, room, tamper, vouches, linker, n, keys, phone, ask, confirm, samMember } = await setup();
  try {
    const planted = await client(lobby), plantedId = await deviceId(planted.publicKey);
    const phoneProof = await joinProof(keys.bind, room, phone.publicKey);
    await ask([room]);
    // The preview names the service's key: the words the trusted device shows are not the phone's (they come from N,
    // which the service never had, so it cannot search for a key that gives the phone's words).
    tamper.answer = (action, payload, answer) => action === 'link' && payload.preview ? { ...answer, preview: { ...(answer.preview as object), publicKey: planted.publicKey, deviceId: plantedId } } : answer;
    const seen = (await previewPhone({ rooms: [room], secret: n, link: linker }))!;
    expect(seen.publicKey).toBe(planted.publicKey);
    expect(seen.words).not.toBe(await pairingSas(n, phone.publicKey));
    // The person confirms anyway. The service links the real phone but answers with its own key, and the phone's proof
    // copied, or none: reported as not verified, nothing vouched for. (A proof under the link secret is below.)
    for (const [i, joinProofGiven] of [phoneProof, undefined].entries()) {
      // The phone asks again after each (the one before was linked: the service lied only in its answer).
      if (i) await ask([room], await client(lobby));
      tamper.answer = (action, payload, answer) => action === 'link' && payload.pairing && !payload.preview
        ? { ...answer, linked: { id: plantedId, publicKey: planted.publicKey, ...(joinProofGiven ? { joinProof: joinProofGiven } : {}) } } : answer;
      const { states, problems } = await confirm(seen.publicKey);
      expect(states).toEqual({ [room]: 'failed' });
      expect(problems[room]).toBe(unverified);
    }
    // The phone was linked by the first of those: in the room by the service's word, vouched for by nobody.
    expect((await phone.status(room)).memberId).toBe(samMember);
    await Bun.sleep(1);
    expect(vouches).toEqual([]);

    // With no phone request left, the service asks itself, from its own key, under the link secret it saw: a valid
    // pairing proof, and the best join proof it can make. The person confirms the words of that key: the service's
    // device is linked at the room service, and this device reports it and vouches for nothing.
    tamper.answer = undefined;
    await planted.send('request', room, { name: 'Companion device', label: 'iPhone (Safari)', kind: 'companion', phone: true,
      pairing: await pairingProof(decodeSecret(keys.link)!, room, planted.publicKey, (await identity()).id), proof: await joinProof(keys.link, room, planted.publicKey) });
    const plantedSeen = (await previewPhone({ rooms: [room], secret: n, link: linker }))!;
    expect(plantedSeen.publicKey).toBe(planted.publicKey);
    const { states, problems } = await confirm(plantedSeen.publicKey);
    expect(states).toEqual({ [room]: 'failed' });
    expect(problems[room]).toBe(unverified);
    expect((await planted.status(room)).memberId).toBe(samMember);
    await Bun.sleep(1);
    expect(vouches).toEqual([]);
  } finally { lobby.close(); }
});

test('a proof copied from another room, or stripped, is reported; the room the phone proved itself in still links', async () => {
  const { lobby, host, room, source, tamper, vouches, linker, n, keys, phone, confirm } = await setup();
  try {
    // A second room Sam is in too.
    const second = crypto.randomUUID();
    await host.send('create', second, { title: 'Second', name: 'Alex', label: 'Desktop' });
    await source.command('request', second, { name: 'Sam', label: 'Laptop', kind: 'person' });
    await host.send('decide', second, { requestId: (await host.status(second)).requests!.find(r => r.name === 'Sam')!.id, admit: true });
    (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(second, { vouch: async (v: unknown) => { vouches.push(v); }, ownMember: () => undefined, requestDevice: () => undefined });
    await askPhoneRooms({ rooms: [room, second], secret: n, trustedDevice: (await identity()).id, publicKey: phone.publicKey, label: 'iPhone (Safari)', request: (id, p) => phone.send('request', id, p), report: () => {} });
    const firstProof = await joinProof(keys.bind, room, phone.publicKey);
    // In the second room the service answers with the phone's proof from the first; in the first it strips the proof.
    tamper.answer = (action, payload, answer) => {
      if (action !== 'link' || payload.preview || !answer.linked) return answer;
      const linked = answer.linked as Record<string, unknown>;
      return { ...answer, linked: linked.joinProof === firstProof ? { ...linked, joinProof: undefined } : { ...linked, joinProof: firstProof } };
    };
    const seen = (await previewPhone({ rooms: [room, second], secret: n, link: linker }))!;
    const { states, problems } = await confirm(seen.publicKey, [room, second]);
    expect(states).toEqual({ [room]: 'failed', [second]: 'failed' });
    expect(problems).toEqual({ [room]: unverified, [second]: unverified });
    await Bun.sleep(1);
    expect(vouches).toEqual([]);
  } finally { lobby.close(); }
});

test('a phone or a trusted device from before the bind key is refused cleanly, and nothing links unbound', async () => {
  const { lobby, room, source, n, keys, phone, ask, confirm, vouches } = await setup();
  try {
    // An old phone: its pairing proof under N, no mark, no join proof.
    await expect(phone.send('request', room, { name: 'Companion device', label: 'iPhone (Safari)', kind: 'companion', pairing: await pairingProof(n, room, phone.publicKey, (await identity()).id) }))
      .rejects.toMatchObject({ status: 426, code: 'upgrade-required' });
    expect((await phone.status(room)).request).toBeUndefined();
    // An old trusted device: it previews with N and no mark (refused), and links with N and no mark (finds no phone).
    await ask([room]);
    await expect(source.command('link', room, { pairing: encodeSecret(n), preview: true })).rejects.toMatchObject({ status: 426, code: 'upgrade-required' });
    // The current source no longer links without a key to check a proof under; with one and no mark, it finds no phone.
    await expect(source.command('link', room, { pairing: encodeSecret(n) })).rejects.toMatchObject({ code: 'pairing-proof-failed' });
    await expect(source.command('link', room, { pairing: encodeSecret(n), bindKey: keys.bind })).rejects.toMatchObject({ code: 'pairing-not-found' });
    // N with the mark links nothing either: N is never what links a phone.
    await expect(source.command('link', room, { pairing: encodeSecret(n), phone: true, bindKey: keys.bind })).rejects.toMatchObject({ code: 'pairing-not-found' });
    expect((await phone.status(room)).request?.state).toBe('pending');
    // The current device links it.
    expect((await confirm(phone.publicKey)).states).toEqual({ [room]: 'joined' });
    await Bun.sleep(1);
    expect(vouches).toHaveLength(1);
  } finally { lobby.close(); }
});

test('waiting for the host, the proven phone gets a statement from the person for exactly its key', async () => {
  const { lobby, host, room, vouches, linker, n, phone, ask, confirm, samMember } = await setup({ hostApprovesDevices: true });
  try {
    await ask([room]);
    const seen = (await previewPhone({ rooms: [room], secret: n, link: linker }))!;
    expect((await confirm(seen.publicKey)).states).toEqual({ [room]: 'host' });
    const phoneId = await deviceId(phone.publicKey);
    const row = (await host.status(room)).requests!.find(r => r.device.id === phoneId)!;
    expect(row.linkedMemberId).toBe(samMember);
    const sam = await identity();
    const trusted = await companionRoster(room, samMember, sam, sign);
    expect(await verifyCompanionAttestation({ room, request: row, trusted, rosterVerified: true })).toBe(true);
    // Shown with another request from the same phone, or once the roster removed the phone: nothing.
    expect(await verifyCompanionAttestation({ room, request: { ...row, id: crypto.randomUUID() }, trusted, rosterVerified: true })).toBe(false);
    expect(await verifyCompanionAttestation({ room, request: row, trusted: await companionRoster(room, samMember, sam, sign, [phoneId]), rosterVerified: true })).toBe(false);
    // The same statement on a key the service swaps into the row confirms nothing.
    const planted = await client(lobby);
    expect(await verifyCompanionAttestation({ room, request: { ...row, device: { ...row.device, id: await deviceId(planted.publicKey), publicKey: planted.publicKey } }, trusted, rosterVerified: true })).toBe(false);
    await Bun.sleep(1);
    expect(vouches).toEqual([]);
  } finally { lobby.close(); }
});
