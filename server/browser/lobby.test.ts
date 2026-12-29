import { expect, test } from 'bun:test';
import { base64, deviceId, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type RoomStatus } from '../../src/browser/protocol';
import { BrowserLobby, CLAIM_KEEP_MS, DECLINE_COOLDOWN_MS, MAX_CLAIMS, MAX_LIVE_CLAIMS, MAX_ROOM_DEVICES, DEVICES_PER_MEMBER, LINK_FAILURES, LINK_FAILURE_WINDOW, MAX_BLOCKED_DEVICES, MAX_SIGNALS_PER_DEVICE, MAX_SIGNALS_PER_SENDER, PRESENCE_MS, SIGNAL_TTL_MS, WAITING_PER_ADDRESS, WAITING_PER_KIND } from './lobby';
import { browserHandler } from './http';
import { CURRENT_AGENT_VERSION, MIN_AGENT_VERSION } from './agent-version';
import { testDirectory } from '../test-directory';
import { currentProtocolHeader, executeTestCommand, admitPerson, client } from './test-client';
import { deviceCodeKeys, deviceCodeRequest, newDeviceCode, newDeviceCodeAsk, verifyDeviceCodeProof } from '../../src/browser/device-code';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const origin = 'http://127.0.0.1:4320';

test('proxy quotas isolate real clients and ignore forged forwarding from direct clients', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  let now = Date.now();
  const handler = browserHandler(lobby, origin, '.', { trustLoopbackProxy: true, apiLimit: 2, revision: 'test-revision', now: () => now });
  // Any lobby request counts; an unknown room answers 404 until the quota answers 429.
  const health = (ip: string, remote = '127.0.0.1') => handler(new Request(`${origin}/api/lobby/rooms/${crypto.randomUUID()}`, { headers: { 'x-real-ip': ip } }), remote);
  try {
    expect(await (await handler(new Request(`${origin}/api/lobby/health`), '127.0.0.1')).json()).toMatchObject({ ok: true, revision: 'test-revision', minAgentVersion: MIN_AGENT_VERSION });
    expect((await health('192.0.2.1')).status).toBe(404);
    expect((await health('192.0.2.1')).status).toBe(404);
    const refused = await health('192.0.2.1');
    expect(refused.status).toBe(429);
    // Told when to come back, so clients wait instead of retrying at once.
    expect(refused.headers.get('retry-after')).toBe('5');
    expect((await health('192.0.2.2')).status).toBe(404);
    expect((await health('192.0.2.3', '192.0.2.20')).status).toBe(404);
    expect((await health('192.0.2.4', '192.0.2.20')).status).toBe(404);
    expect((await health('192.0.2.5', '192.0.2.20')).status).toBe(429);
    now += 60_000;
    expect((await health('192.0.2.1')).status).toBe(404);
    // The health check is answered before quotas, so a probe never sees 429.
    for (let i = 0; i < 4; i++) expect(await (await handler(new Request(`${origin}/api/lobby/health`, { headers: { 'x-real-ip': '192.0.2.1' } }), '127.0.0.1')).json())
      .toEqual({ ok: true, revision: 'test-revision', inviteRequired: false, minAgentVersion: MIN_AGENT_VERSION, currentAgentVersion: CURRENT_AGENT_VERSION, protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION });
  } finally { lobby.close(); }
});

test('creation quotas leave existing-room access available and bound rooms per host device', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  const handler = browserHandler(lobby, origin, '.', { createLimit: 1 });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    const send = async (id: string) => handler(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { origin, 'content-type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify(await host.signed('create', id, { title: 'QA', name: 'Host', label: 'Browser' })) }), '192.0.2.1');
    expect((await send(room)).status).toBe(200);
    expect((await send(crypto.randomUUID())).status).toBe(429);
    expect((await handler(new Request(`${origin}/api/lobby/rooms/${room}`), '192.0.2.1')).status).toBe(200);
    for (let i = 1; i < 8; i++) await host.send('create', crypto.randomUUID(), { title: 'QA', name: 'Host', label: 'Browser' });
    await expect(host.send('create', crypto.randomUUID(), { title: 'QA', name: 'Host', label: 'Browser' })).rejects.toThrow('eight rooms');
    // Linking a companion into one of the eight rooms and removing the host device from it still keeps the host at eight.
    const companion = await client(lobby);
    await companion.send('request', room, { kind: 'companion', name: 'Host', label: 'Desktop' });
    await host.send('link', room, { code: (await companion.status(room)).request!.code });
    await companion.send('remove', room, { deviceId: (await host.status(room)).deviceId });
    await expect(host.send('create', crypto.randomUUID(), { title: 'QA', name: 'Host', label: 'Browser' })).rejects.toThrow('eight rooms');
  } finally { lobby.close(); }
});

test('link is only a lobby; only host admission exposes members and allows signaling', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), guest = await client(lobby), stranger = await client(lobby);
    const room = crypto.randomUUID();
    await host.send('create', room, { title: 'Review', name: 'Alex', label: 'Desktop' });
    expect(lobby.publicRoom(room)).toEqual({ roomId: room, title: 'Review', historyForNewcomers: false });
    expect((await guest.status(room)).members).toBeUndefined();
    await guest.send('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
    const request = (await host.status(room)).requests![0];
    await expect(stranger.send('decide', room, { requestId: request.id, admit: true })).rejects.toThrow('Only the host');
    await expect(guest.send('signal', room, {})).rejects.toThrow('admission');
    await host.send('decide', room, { requestId: request.id, admit: true });
    const joined = await guest.status(room);
    expect(joined.members).toHaveLength(2);
    expect(joined.requests).toBeUndefined();
    await expect(host.send('decide', room, { requestId: request.id, admit: true })).rejects.toThrow('no longer waiting');
    expect((await host.status(room)).members).toHaveLength(2);
  } finally { lobby.close(); }
});

test('companion enrollment binds to the approving identity; same display name creates no link', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), second = await client(lobby), impostor = await client(lobby);
    const room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    // SEC-8: a distinct person cannot join with an existing member's name; a companion request using the same name still creates no link.
    await expect(impostor.send('request', room, { name: 'Alex', label: 'Other', kind: 'person' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('already uses that name') });
    await impostor.send('request', room, { name: 'Alex', label: 'Other', kind: 'companion' });
    await second.send('request', room, { name: 'My device', label: 'Laptop', kind: 'companion' });
    const pending = (await second.status(room)).request!;
    const hostBefore = await host.status(room);
    expect(hostBefore.requests!.find(r => r.id === pending.id)!.code).toBeUndefined();
    await expect(host.send('decide', room, { requestId: pending.id, admit: true })).rejects.toThrow('Confirm this device');
    await expect(impostor.send('link', room, { code: pending.code })).rejects.toThrow('existing device');
    await host.send('link', room, { code: pending.code });
    const h = await host.status(room), s = await second.status(room);
    expect(s.memberId).toBe(h.memberId);
    expect(s.members).toHaveLength(1);
    expect(s.devices).toHaveLength(2);
    expect((await impostor.status(room)).memberId).toBeUndefined();
    await host.send('remove', room, { deviceId: s.deviceId });
    expect((await second.status(room)).memberId).toBeUndefined();
    expect((await host.status(room)).devices).toHaveLength(1);
  } finally { lobby.close(); }
});

test('signed commands resist forgery, replay changes, expiry, and cross-room approvals', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), guest = await client(lobby, () => now);
    const a = crypto.randomUUID(), b = crypto.randomUUID();
    const create = await host.signed('create', a, { title: 'A', name: 'Alex', label: 'Desktop' });
    await lobby.execute(create); expect(await lobby.execute(create)).toEqual({ roomId: a });
    await expect(lobby.execute({ ...create, command: { ...create.command, roomId: b } })).rejects.toThrow('authenticated');
    await guest.send('create', b, { title: 'B', name: 'Sam', label: 'Laptop' });
    await guest.send('request', a, { name: 'Sam', label: 'Laptop', kind: 'person' });
    const pending = (await host.status(a)).requests![0];
    await expect(guest.send('decide', a, { requestId: pending.id, admit: true })).rejects.toThrow('Only the host');
    await expect(guest.send('decide', b, { requestId: pending.id, admit: true })).rejects.toThrow('no longer waiting');
    now += 61_000;
    await expect(lobby.execute(create)).rejects.toThrow('expired');
    now += 600_000;
    expect((await guest.status(a)).request?.state).toBe('expired');
  } finally { lobby.close(); }
});

test('admission and request decisions survive coordinator restart', async () => {
  const dir = testDirectory('browser-admission'); const path = join(dir.path, 'state.sqlite');
  let lobby = new BrowserLobby(path, { origin });
  try {
    const host = await client(lobby), guest = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Persistent', name: 'Alex', label: 'Desktop' });
    await guest.send('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
    await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
    const command = await guest.signed('status', room, { session: guest.session });
    const before = await lobby.execute(command) as RoomStatus;
    lobby.close(); lobby = new BrowserLobby(path, { origin });
    const after = await lobby.execute(command) as RoomStatus;
    expect(after.memberId).toBe(before.memberId); expect(after.devices).toHaveLength(2);
  } finally { lobby.close(); dir.cleanup(); }
});

test('HTTP protects origin, host, body limit, and private files', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const handle = browserHandler(lobby, origin, 'dist');
    expect((await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: 'https://other.example' } }))).status).toBe(403);
    expect((await handle(new Request(`${origin}/rooms`, { headers: { Host: 'other.example' } }))).status).toBe(403);
    expect((await handle(new Request(`${origin}/.local/browser-rooms/admission.sqlite`))).status).toBe(404);
    expect((await handle(new Request(`${origin}/api/lobby`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: ' '.repeat(25_000) }))).status).toBe(413);
  } finally { lobby.close(); }
});

test('a guest confirming their own companion admits it at once; canceled requests cannot be admitted', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), guest = await client(lobby), second = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await guest.send('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
    await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
    await second.send('request', room, { name: 'Companion', label: 'Tablet', kind: 'companion' });
    const request = (await second.status(room)).request!;
    // The host admitted Sam; adding Sam's own devices is Sam's call, so no host decision is needed.
    await guest.send('link', room, { code: request.code });
    expect((await second.status(room)).memberId).toBe((await guest.status(room)).memberId);
    await expect(host.send('decide', room, { requestId: request.id, admit: true })).rejects.toThrow('no longer waiting');
    // Admitted: the code is spent, so nobody can link it again.
    await expect(host.send('link', room, { code: request.code })).rejects.toThrow('not found');
    await expect(second.send('remove', room, { deviceId: (await host.status(room)).deviceId })).rejects.toThrow('cannot remove');
    await host.send('remove', room, { deviceId: (await second.status(room)).deviceId });
    await second.send('request', room, { name: 'New request', label: 'Tablet', kind: 'person' });
    const fresh = (await second.status(room)).request!;
    await expect(guest.send('cancel', room, { requestId: fresh.id })).rejects.toThrow('only cancel your own');
    await second.send('cancel', room, { requestId: fresh.id });
    await expect(host.send('decide', room, { requestId: fresh.id, admit: true })).rejects.toThrow('no longer waiting');
  } finally { lobby.close(); }
});

test('self-link: a companion only ever becomes the linker\'s device; agents, strangers and removed members link nothing', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now), pat = await admitPerson(lobby, host, room, 'Pat', () => now);
    const samId = (await sam.status(room)).memberId!, patId = (await pat.status(room)).memberId!;
    const companion = async (label: string, extra: Record<string, unknown> = {}) => {
      const device = await client(lobby, () => now);
      await device.send('request', room, { name: 'Companion device', label, kind: 'companion', ...extra });
      return { device, code: (await device.status(room)).request!.code! };
    };
    // A request can't choose whose device it becomes: a member id in its payload is ignored.
    const tablet = await companion('Tablet', { linkedMemberId: samId, memberId: samId });
    expect((await host.status(room)).requests!.find(r => r.device.label === 'Tablet')).not.toHaveProperty('linkedMemberId');
    // Codes are shown only to the device that asked: not to the host, not to other members.
    expect((await host.status(room)).requests!.every(r => r.code === undefined)).toBe(true);
    expect((await sam.status(room)).requests).toBeUndefined();
    // Pat holds Sam's code: linking it makes the device Pat's, never Sam's. The code is the secret.
    await pat.send('link', room, { code: tablet.code });
    expect((await tablet.device.status(room)).memberId).toBe(patId);
    expect((await host.status(room)).members).toHaveLength(3);
    // Spent: the code admits nothing again.
    await expect(sam.send('link', room, { code: tablet.code })).rejects.toThrow('not found or expired');

    // Agents can't link, not even to their own member; nor can a device that is still waiting itself.
    await host.send('settings', room, { guestAgentApproval: false });
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    const agent = await client(lobby, () => now);
    await agent.send('agent-redeem', room, { token, label: 'Agent node' });
    const phone = await companion('Phone');
    await expect(agent.send('link', room, { code: phone.code })).rejects.toThrow('Only people');
    await expect(phone.device.send('link', room, { code: phone.code })).rejects.toThrow('existing device');
    expect((await phone.device.status(room)).memberId).toBeUndefined();

    // A member the host removed holds no device here, so their old devices can't link anything.
    const kim = await admitPerson(lobby, host, room, 'Kim', () => now);
    await host.send('remove', room, { deviceId: (await kim.status(room)).deviceId });
    await expect(kim.send('link', room, { code: phone.code })).rejects.toThrow('existing device');

    // An expired code admits nothing.
    now += 600_001;
    await expect(sam.send('link', room, { code: phone.code })).rejects.toThrow('not found or expired');
  } finally { lobby.close(); }
});

test('self-link keeps the host in control: per-person and room device caps, removed devices, and an approval setting', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam'), samId = (await sam.status(room)).memberId!;
    const companion = async (label: string) => {
      const device = await client(lobby);
      await device.send('request', room, { name: 'Companion device', label, kind: 'companion' });
      return { device, code: (await device.status(room)).request!.code! };
    };
    // One person holds at most DEVICES_PER_MEMBER devices, so nobody fills the room's 16 alone.
    const own = [];
    for (let i = 1; i < DEVICES_PER_MEMBER; i++) { const c = await companion(`Device ${i}`); await sam.send('link', room, { code: c.code }); own.push(c); }
    expect((await host.status(room)).devices!.filter(d => d.memberId === samId)).toHaveLength(DEVICES_PER_MEMBER);
    const extra = await companion('One too many');
    await expect(sam.send('link', room, { code: extra.code })).rejects.toThrow(`up to ${DEVICES_PER_MEMBER} devices`);
    expect((await extra.device.status(room)).memberId).toBeUndefined();

    // The host removes one of Sam's devices. It can't come back with its old code, and Sam linking its new request
    // only confirms it: a device the host removed waits for the host again.
    const removed = own[0];
    await host.send('remove', room, { deviceId: (await removed.device.status(room)).deviceId });
    await expect(sam.send('link', room, { code: removed.code })).rejects.toThrow('not found or expired');
    await removed.device.send('request', room, { name: 'Companion device', label: 'Back again', kind: 'companion' });
    const again = (await removed.device.status(room)).request!;
    await sam.send('link', room, { code: again.code });
    expect((await removed.device.status(room)).memberId).toBeUndefined();
    await host.send('decide', room, { requestId: again.id, admit: true });
    expect((await removed.device.status(room)).memberId).toBe(samId);

    // With hostApprovesDevices, a person's link only confirms the device; the host admits it.
    await host.send('remove', room, { deviceId: (await own[1].device.status(room)).deviceId });
    await host.send('settings', room, { hostApprovesDevices: true });
    const watch = await companion('Watch');
    await sam.send('link', room, { code: watch.code });
    expect((await watch.device.status(room)).memberId).toBeUndefined();
    await host.send('decide', room, { requestId: (await watch.device.status(room)).request!.id, admit: true });
    expect((await watch.device.status(room)).memberId).toBe(samId);
    await host.send('settings', room, { hostApprovesDevices: false });

    // The room's MAX_ROOM_DEVICES still holds for self-links: the link fails and admits nothing.
    const people = [sam];
    while ((await host.status(room)).devices!.length < MAX_ROOM_DEVICES) people.push(await admitPerson(lobby, host, room, `Person ${people.length}`));
    const late = await companion('Late');
    await expect(people.at(-1)!.send('link', room, { code: late.code })).rejects.toThrow('device limit');
    expect((await late.device.status(room)).memberId).toBeUndefined();
  } finally { lobby.close(); }
});

test('a linked device whose person left before the host decided is not admitted', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { hostApprovesDevices: true });
    const sam = await admitPerson(lobby, host, room, 'Sam');
    const tablet = await client(lobby);
    await tablet.send('request', room, { name: 'Companion device', label: 'Tablet', kind: 'companion' });
    const request = (await tablet.status(room)).request!;
    await sam.send('link', room, { code: request.code });
    // Sam's only device leaves while the linked request waits for the host.
    await host.send('remove', room, { deviceId: (await sam.status(room)).deviceId });
    await expect(host.send('decide', room, { requestId: request.id, admit: true })).rejects.toThrow('no longer in the room');
    expect((await tablet.status(room)).memberId).toBeUndefined();
    expect((await host.status(room)).members!.map(m => m.name)).toEqual(['Alex']);
    // Codes are 64 random bits, as hex.
    expect(request.code).toMatch(/^[a-f0-9]{16}$/);
  } finally { lobby.close(); }
});

test('a device code is matched by a lookup its device derived: the service never has the code, a lookup links once, in its room, before it expires', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID(), other = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('create', other, { title: 'Other', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now);
    await sam.send('request', other, { name: 'Sam', label: 'Laptop', kind: 'person' });
    await host.send('decide', other, { requestId: (await host.status(other)).requests![0].id, admit: true });
    const tablet = await client(lobby, () => now);
    const raw = async (who: typeof tablet, action: 'request' | 'link' | 'status', roomId: string, payload: Record<string, unknown>) => executeTestCommand(lobby, await who.signed(action, roomId, payload)) as Promise<RoomStatus & Record<string, unknown>>;
    await tablet.send('request', room, { name: 'Companion device', label: 'Tablet', kind: 'companion' });
    const code = tablet.codeFor(room)!, ask = tablet.askFor(room)!;
    const keys = await deviceCodeKeys(code, { roomId: room, publicKey: tablet.publicKey, at: ask.at, salt: ask.salt });
    // Neither the code, the lookup, the proof nor the salt is in anyone's status: the device shows the code it made.
    const own = (await raw(tablet, 'status', room, { session: tablet.session })).request!;
    for (const field of ['code', 'lookup', 'codeProof', 'codeSalt', 'codeAt'] as const) expect(own[field]).toBeUndefined();
    const listed = (await host.status(room)).requests!.find(r => r.id === own.id)!;
    for (const field of ['code', 'lookup', 'codeProof', 'codeSalt', 'codeAt'] as const) expect(listed[field]).toBeUndefined();
    expect(JSON.stringify(await host.status(room))).not.toContain(keys.lookup);
    // A person's device asks for the salts of the waiting code requests: this one's key, salt and time, nothing else.
    expect((await raw(sam, 'link', room, { codeRequests: true })).codeRequests).toEqual([{ deviceId: own.device.id, publicKey: tablet.publicKey, salt: ask.salt, at: ask.at }]);
    expect((await raw(sam, 'link', other, { codeRequests: true })).codeRequests).toEqual([]);
    // Another code, or this code in another room, finds nothing; a lookup sent there finds nothing either.
    await expect(sam.send('link', room, { code: newDeviceCode() })).rejects.toMatchObject({ status: 404, message: 'Device code not found or expired.' });
    await expect(sam.send('link', other, { code })).rejects.toMatchObject({ status: 404 });
    await expect(raw(sam, 'link', other, { lookups: [keys.lookup] })).rejects.toMatchObject({ status: 404 });
    // More lookups than the bound, or a single lookup (an older draft), is refused.
    await expect(raw(sam, 'link', room, { lookups: Array.from({ length: 9 }, () => keys.lookup) })).rejects.toMatchObject({ status: 400 });
    await expect(raw(sam, 'link', room, { lookup: keys.lookup })).rejects.toMatchObject({ status: 426 });
    // The right code: linked, with the device's key and its code proof, which proves that key under the code; a room
    // link's proof stays in its own field.
    const linked = await sam.send('link', room, { code }) as { admitted: boolean; linked: { id: string; publicKey: string; codeProof: string; joinProof?: string } };
    expect(linked.admitted).toBe(true);
    expect(linked.linked.publicKey).toBe(tablet.publicKey);
    expect(linked.linked.joinProof).toBeUndefined();
    expect(await verifyDeviceCodeProof(keys.proofKey, room, tablet.publicKey, linked.linked.codeProof)).toBe(true);
    // A lookup links once: the same lookup again (a replay) finds nothing, and the request is no longer listed.
    await expect(raw(sam, 'link', room, { lookups: [keys.lookup] })).rejects.toMatchObject({ status: 404 });
    expect((await raw(sam, 'link', room, { codeRequests: true })).codeRequests).toEqual([]);
    // A code expires with its request.
    const phone = await client(lobby, () => now);
    await phone.send('request', room, { name: 'Companion device', label: 'Phone', kind: 'companion' });
    now += 10 * 60_000 + 1;
    await expect(sam.send('link', room, { code: phone.codeFor(room)! })).rejects.toMatchObject({ status: 404 });
    // Waiting for the host (hostApprovesDevices), the link still names the device and its proof, for the linker to check.
    await host.send('settings', room, { hostApprovesDevices: true });
    const watch = await client(lobby, () => now);
    await watch.send('request', room, { name: 'Companion device', label: 'Watch', kind: 'companion', proof: 'f'.repeat(64) });
    const waiting = await sam.send('link', room, { code: watch.codeFor(room)! }) as { admitted: boolean; linked: { publicKey: string; codeProof: string; joinProof: string } };
    expect(waiting.admitted).toBe(false);
    const watchAsk = watch.askFor(room)!;
    expect(await verifyDeviceCodeProof((await deviceCodeKeys(watchAsk.code, { roomId: room, publicKey: watch.publicKey, at: watchAsk.at, salt: watchAsk.salt })).proofKey, room, watch.publicKey, waiting.linked.codeProof)).toBe(true);
    // The room link's proof went beside the code proof, so the host's "from your link" check still has it.
    expect(waiting.linked.joinProof).toBe('f'.repeat(64));
    expect((await host.status(room)).requests!.find(r => r.device.id === (waiting.linked as unknown as { id: string }).id)!.device.joinProof).toBe('f'.repeat(64));
  } finally { lobby.close(); }
});

test('a person attests a waiting companion it linked: kept with its own linked request only, shown to the host, never for another device', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { hostApprovesDevices: true });
    const sam = await admitPerson(lobby, host, room, 'Sam'), kim = await admitPerson(lobby, host, room, 'Kim');
    const watch = await client(lobby), other = await client(lobby);
    await watch.send('request', room, { name: 'Companion device', label: 'Watch', kind: 'companion' });
    await other.send('request', room, { name: 'Companion device', label: 'Other', kind: 'companion' });
    const linked = await sam.send('link', room, { code: watch.codeFor(room)! }) as { linked: { id: string } };
    const attest = { device: linked.linked.id, at: Date.now(), sig: `${'A'.repeat(86)}==` };
    // Not linked to Kim, and the other companion is linked to nobody: refused.
    await expect(kim.send('link', room, { attest })).rejects.toMatchObject({ status: 404 });
    await expect(sam.send('link', room, { attest: { ...attest, device: (await host.status(room)).requests!.find(r => r.device.label === 'Other')!.device.id } })).rejects.toMatchObject({ status: 404 });
    await expect(sam.send('link', room, { attest: { ...attest, sig: 'short' } })).rejects.toMatchObject({ status: 400 });
    await expect(sam.send('link', room, { attest, codeRequests: true })).rejects.toMatchObject({ status: 400 });
    await sam.send('link', room, { attest });
    const row = (await host.status(room)).requests!.find(r => r.device.id === linked.linked.id)!;
    // Kept as from the device that sent it: the host checks the signature against that device's roster key.
    expect(row.attestation).toEqual({ by: await deviceId(sam.publicKey), at: attest.at, sig: attest.sig });
  } finally { lobby.close(); }
});

test('a client from before bound device codes is refused cleanly (426), whichever side it is; nothing falls back to an unbound code', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const tablet = await client(lobby);
    const raw = async (who: typeof tablet, action: 'request' | 'link', payload: Record<string, unknown>) => executeTestCommand(lobby, await who.signed(action, room, payload));
    // An old companion asks the service to make a code: refused, and nothing waits.
    await expect(raw(tablet, 'request', { name: 'Companion device', label: 'Tablet', kind: 'companion' })).rejects.toMatchObject({ status: 426 });
    // Part of what a code request carries, a malformed field, or the fields on another kind: a bad request.
    const asked = await deviceCodeRequest(newDeviceCodeAsk(), room, tablet.publicKey);
    await expect(raw(tablet, 'request', { name: 'Companion device', label: 'Tablet', kind: 'companion', lookup: asked.lookup, codeProof: asked.codeProof })).rejects.toMatchObject({ status: 400 });
    await expect(raw(tablet, 'request', { name: 'Companion device', label: 'Tablet', kind: 'companion', ...asked, codeSalt: 'ABC' })).rejects.toMatchObject({ status: 400 });
    await expect(raw(tablet, 'request', { name: 'Sam', label: 'Tablet', kind: 'person', ...asked })).rejects.toMatchObject({ status: 400 });
    expect((await host.status(room)).requests ?? []).toHaveLength(0);
    // An old trusted device sends the typed code itself: refused before anything is matched, even a code that would match.
    await raw(tablet, 'request', { name: 'Companion device', label: 'Tablet', kind: 'companion', ...asked });
    await expect(raw(host, 'link', { code: '0123456789abcdef' })).rejects.toMatchObject({ status: 426 });
    await expect(raw(host, 'link', { code: '0123456789abcdef', lookups: [asked.lookup] })).rejects.toMatchObject({ status: 426 });
    expect((await host.status(room)).requests).toHaveLength(1);
    // A desktop pairing request (the pairing secret) is unchanged.
    const app = await client(lobby);
    await raw(app, 'request', { name: 'Companion device', label: 'Meshrooms app', kind: 'companion', pairing: 'a'.repeat(64) });
    expect((await host.status(room)).requests).toHaveLength(2);
  } finally { lobby.close(); }
});

test('wrong device codes are limited per device and room, so codes can\'t be guessed', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now);
    const tablet = await client(lobby, () => now);
    await tablet.send('request', room, { name: 'Companion device', label: 'Tablet', kind: 'companion' });
    const code = (await tablet.status(room)).request!.code!;
    for (let i = 0; i < LINK_FAILURES; i++) await expect(sam.send('link', room, { code: i.toString(16).padStart(16, '0') })).rejects.toThrow('not found');
    // Over the limit, even the right code waits; another person's guesses are their own.
    await expect(sam.send('link', room, { code })).rejects.toThrow('Too many wrong device codes');
    await expect(host.send('link', room, { code: 'ffffffffffffffff' })).rejects.toThrow('not found');
    now += LINK_FAILURE_WINDOW + 1;
    // Past the window it works again (the request itself was refreshed by a new request, as it would have expired).
    await tablet.send('request', room, { name: 'Companion device', label: 'Tablet', kind: 'companion' });
    await sam.send('link', room, { code: (await tablet.status(room)).request!.code });
    expect((await tablet.status(room)).memberId).toBe((await sam.status(room)).memberId);
  } finally { lobby.close(); }
});

test('queued connection offers are bounded across all rooms, and the bound frees on expiry or room close without waiting for a poll', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now, maxSignalChars: 2500 });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID(), other = crypto.randomUUID();
    await host.send('create', room, { title: 'A', name: 'Alex', label: 'Desktop' });
    const guest = await admitPerson(lobby, host, room, 'Sam', () => now);
    const second = await admitPerson(lobby, host, room, 'Pat', () => now);
    const h = await host.status(room), g = await guest.status(room);
    await second.status(room);
    const send = (from: typeof host, type: 'offer' | 'answer', sdp: string) =>
      from.send('signal', room, { to: g.deviceId, session: from.session, targetSession: guest.session, description: { type, sdp, extra: 'x'.repeat(5000) } });
    await send(host, 'offer', 'a'.repeat(1000));
    await send(second, 'offer', 'b'.repeat(1000));
    // The third would pass 2,500 characters held; fields other than type and sdp are never kept or counted.
    await expect(send(host, 'answer', 'c'.repeat(1000))).rejects.toMatchObject({ status: 429, message: expect.stringContaining('busy') });
    await send(host, 'answer', 'd'.repeat(400));
    expect((await guest.status(room)).signals!.map(s => Object.keys(s.description).sort())).toEqual([['sdp', 'type'], ['sdp', 'type'], ['sdp', 'type']]);
    // Refresh presence at +15s while offers from t=0 are still active, then cross the 30s offer TTL while presence is
    // still live: the next signal recounts and accepts without needing another status poll first.
    now += 15_000;
    await host.status(room); await guest.status(room);
    now += 16_000;
    await send(host, 'offer', 'e'.repeat(2000));
    // Closing the room that holds the queued offers also frees the global budget immediately for another room's signal.
    await host.send('create', other, { title: 'B', name: 'Alex', label: 'Desktop' });
    const peer = await admitPerson(lobby, host, other, 'Pat', () => now);
    await host.status(other); const p = await peer.status(other);
    const otherOffer = (sdp: string) => host.send('signal', other, { to: p.deviceId, session: host.session, targetSession: peer.session, description: { type: 'offer', sdp } });
    await expect(otherOffer('f'.repeat(1000))).rejects.toMatchObject({ status: 429, message: expect.stringContaining('busy') });
    await host.send('close', room);
    await otherOffer('f'.repeat(1000));
    expect(h.deviceId).not.toBe(g.deviceId);
  } finally { lobby.close(); }
});

test('signaling is scoped to admitted devices, current sessions and the coordinator epoch', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), guest = await client(lobby), room = crypto.randomUUID(), other = crypto.randomUUID();
    await host.send('create', room, { title: 'A', name: 'Alex', label: 'Desktop' });
    await guest.send('create', other, { title: 'B', name: 'Sam', label: 'Laptop' });
    const target = await guest.status(other);
    const h = await host.status(room);
    const payload = { to: target.deviceId, session: host.session, targetSession: guest.session, description: { type: 'offer', sdp: 'test offer' } };
    await expect(host.send('signal', room, payload)).rejects.toThrow('not admitted');
    await guest.send('request', room, { name: 'Sam', label: 'Laptop', kind: 'person' });
    await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: true });
    await guest.status(room);
    await host.send('signal', room, payload);
    const received = await guest.status(room);
    expect(received.signals).toHaveLength(1);
    expect(received.signals![0].from).toBe(h.deviceId);
    // A stale coordinator epoch ignores any old high cursor so signals from the current process are still delivered.
    const restarted = await guest.send('status', room, { session: guest.session, cursor: 999, epoch: 'previous-process' }) as RoomStatus;
    expect(restarted.signals).toHaveLength(1);
    // Once acknowledged with the current epoch and cursor, the signal is drained from the queue.
    const drained = await guest.send('status', room, { session: guest.session, cursor: received.signals![0].seq, epoch: received.epoch }) as RoomStatus;
    expect(drained.signals).toHaveLength(0);
    expect((await guest.status(room)).signals).toHaveLength(0);
    await host.send('remove', room, { deviceId: target.deviceId });
    await expect(guest.send('signal', room, { ...payload, to: h.deviceId, session: guest.session, targetSession: host.session })).rejects.toThrow('admission');
  } finally { lobby.close(); }
});

test('signal queue deduplicates superseded offers/answers, enforces per-sender fairness, and keeps signalChars strictly invariant', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now, maxSignalChars: 1500 });
  const chars = () => (lobby as unknown as { signalChars: number }).signalChars;
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Signaling', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now);
    const pat = await admitPerson(lobby, host, room, 'Pat', () => now);
    const h = await host.status(room), s = await sam.status(room), p = await pat.status(room);
    const send = (from: typeof host, to: string, targetSession: string, type: 'offer' | 'answer', sdp: string) =>
      from.send('signal', room, { to, session: from.session, targetSession, description: { type, sdp } });

    expect(chars()).toBe(0);
    // 1. Newer offer from the same sender replaces the older unpolled offer and adjusts signalChars accurately.
    await send(host, s.deviceId, sam.session, 'offer', 'o1'.repeat(500)); // 1000 chars
    expect(chars()).toBe(1000);
    // Replacement that exceeds maxSignalChars is refused without mutating the queued offer or signalChars.
    await expect(send(host, s.deviceId, sam.session, 'offer', 'x'.repeat(1600))).rejects.toMatchObject({ status: 429 });
    expect(chars()).toBe(1000);
    // Replacement that fits once the superseded offer is freed succeeds and updates signalChars to the new length.
    await send(host, s.deviceId, sam.session, 'offer', 'o2'.repeat(750)); // 1500 chars
    expect(chars()).toBe(1500);
    // Shrink back via replacement, then queue a separate answer from the same sender (offer + answer coexist).
    await send(host, s.deviceId, sam.session, 'offer', 'o3'.repeat(200)); // 400 chars
    await send(host, s.deviceId, sam.session, 'answer', 'a1'.repeat(150)); // +300 = 700
    await send(host, s.deviceId, sam.session, 'answer', 'a2'.repeat(100)); // replaces a1 -> 400 + 200 = 600
    expect(chars()).toBe(600);
    const polled = await sam.status(room);
    expect(polled.signals!.map(sig => [sig.description.type, sig.description.sdp])).toEqual([
      ['offer', 'o3'.repeat(200)],
      ['answer', 'a2'.repeat(100)],
    ]);
    // 2. Draining via matching epoch + cursor frees queued signals and returns signalChars to 0.
    const maxSeq = Math.max(...polled.signals!.map(sig => sig.seq));
    const drained = await sam.send('status', room, { session: sam.session, cursor: maxSeq, epoch: polled.epoch }) as RoomStatus;
    expect(drained.signals).toHaveLength(0);
    expect(chars()).toBe(0);

    // 3. Expiry (30 s TTL) returns signalChars to 0 without blocking valid reconnects.
    await send(host, s.deviceId, sam.session, 'offer', 'e'.repeat(1400));
    expect(chars()).toBe(1400);
    now += 15_000;
    await host.status(room); await sam.status(room); await pat.status(room);
    now += SIGNAL_TTL_MS - 14_000; // +31 s total since offer, while presence is still fresh (+16 s)
    await send(pat, s.deviceId, sam.session, 'offer', 'p'.repeat(500));
    expect(chars()).toBe(500);
    // Reconnecting with a brand-new session drops signals addressed to the old session and zeros signalChars.
    const freshSession = crypto.randomUUID();
    const reconnected = await sam.send('status', room, { session: freshSession }) as RoomStatus;
    expect(reconnected.signals).toHaveLength(0);
    expect(chars()).toBe(0);
    sam.session = freshSession;

    // 4. Removing a device clears both signals addressed to it and signals sent by it, returning signalChars to 0.
    await send(host, p.deviceId, pat.session, 'offer', 'h'.repeat(300));
    await send(pat, h.deviceId, host.session, 'offer', 'q'.repeat(250));
    expect(chars()).toBe(550);
    await host.send('remove', room, { deviceId: p.deviceId });
    expect(chars()).toBe(0);

    // 5. Closing the room clears all remaining signals and returns signalChars to 0.
    await send(host, s.deviceId, sam.session, 'offer', 'z'.repeat(600));
    expect(chars()).toBe(600);
    await host.send('close', room);
    expect(chars()).toBe(0);
  } finally { lobby.close(); }
});

test('signal queue enforces fair per-sender cap and 32-slot per-device cap while allowing offer replacement', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  const internalSignals = (lobby as unknown as { signals: Map<string, { seq: number; from: string; session: string; targetSession: string; description: RTCSessionDescriptionInit; at: number }[]> }).signals;
  const setChars = (delta: number) => { (lobby as unknown as { signalChars: number }).signalChars += delta; };
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Fairness', name: 'Alex', label: 'Desktop' });
    const target = await admitPerson(lobby, host, room, 'Sam', () => now);
    const peer = await admitPerson(lobby, host, room, 'Pat', () => now);
    const h = await host.status(room), t = await target.status(room), p = await peer.status(room);
    const key = `${room}:${t.deviceId}`;

    // One noisy peer flooding offers/answers cannot starve other room members because offers/answers supersede in place.
    for (let i = 0; i < 40; i++) {
      await host.send('signal', room, { to: t.deviceId, session: host.session, targetSession: target.session, description: { type: 'offer', sdp: `offer-${i}` } });
    }
    expect(internalSignals.get(key)).toHaveLength(1);
    await peer.send('signal', room, { to: t.deviceId, session: peer.session, targetSession: target.session, description: { type: 'offer', sdp: 'peer-offer' } });
    expect(internalSignals.get(key)).toHaveLength(2);

    // Explicit per-sender cap (MAX_SIGNALS_PER_SENDER = 8): a sender already holding 8 non-offer slots cannot add a 9th,
    // while another sender can still enqueue into the same recipient's queue.
    const seeded = internalSignals.get(key)!;
    seeded.length = 0;
    (lobby as unknown as { signalChars: number }).signalChars = 0;
    for (let i = 0; i < MAX_SIGNALS_PER_SENDER; i++) {
      seeded.push({ seq: i + 1, from: h.deviceId, session: host.session, targetSession: target.session, description: { type: 'pranswer', sdp: 'x' }, at: now });
      setChars(1);
    }
    await expect(host.send('signal', room, { to: t.deviceId, session: host.session, targetSession: target.session, description: { type: 'offer', sdp: 'blocked' } }))
      .rejects.toMatchObject({ status: 429 });
    // Another peer is unaffected by the noisy sender's cap.
    await peer.send('signal', room, { to: t.deviceId, session: peer.session, targetSession: target.session, description: { type: 'offer', sdp: 'peer-ok' } });
    expect(internalSignals.get(key)!.some(s => s.from === p.deviceId)).toBe(true);

    // At the 32-slot per-device cap, a brand-new signal is rejected with 429, while replacing an existing offer succeeds.
    const live = internalSignals.get(key)!;
    while (live.length < MAX_SIGNALS_PER_DEVICE) {
      live.push({ seq: live.length + 100, from: `other-${live.length}`, session: 's', targetSession: target.session, description: { type: 'pranswer', sdp: 'y' }, at: now });
      setChars(1);
    }
    expect(live).toHaveLength(MAX_SIGNALS_PER_DEVICE);
    await expect(peer.send('signal', room, { to: t.deviceId, session: peer.session, targetSession: target.session, description: { type: 'answer', sdp: 'full' } }))
      .rejects.toMatchObject({ status: 429 });
    await peer.send('signal', room, { to: t.deviceId, session: peer.session, targetSession: target.session, description: { type: 'offer', sdp: 'peer-replaced' } });
    const afterReplace = internalSignals.get(key)!;
    expect(afterReplace).toHaveLength(MAX_SIGNALS_PER_DEVICE);
    expect(afterReplace.find(s => s.from === p.deviceId && s.description.type === 'offer')?.description.sdp).toBe('peer-replaced');
  } finally { lobby.close(); }
});

test('a device stays reachable for the presence window after its last poll, so a slow bridge pass does not drop it', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now);
    const s = await sam.status(room);
    const offer = { to: s.deviceId, session: host.session, targetSession: sam.session, description: { type: 'offer', sdp: 'test offer' } };
    // A bridge that polled 12 s ago, in the middle of a long pass, is still there: it is listed and can be offered to.
    now += 12_000;
    expect((await host.status(room)).devices!.find(d => d.id === s.deviceId)?.session).toBe(sam.session);
    await host.send('signal', room, offer);
    // Past the window it is gone: not listed, and an offer to it asks the sender to reconnect.
    now += PRESENCE_MS;
    expect((await host.status(room)).devices!.find(d => d.id === s.deviceId)?.session).toBeUndefined();
    await expect(host.send('signal', room, offer)).rejects.toThrow('connection changed');
  } finally { lobby.close(); }
});

test('a person connects an agent with a one-time link; it joins as its own member they operate', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now), pat = await admitPerson(lobby, host, room, 'Pat', () => now);
    const stranger = await client(lobby, () => now), agent = await client(lobby, () => now), late = await client(lobby, () => now);
    await expect(stranger.send('agent-invite', room, { name: 'Codex' })).rejects.toThrow('Only people');
    await expect(sam.send('agent-invite', room, { name: 'pat' })).rejects.toThrow('already uses that name');
    // "agents" is reserved for @agents, for people and agents alike.
    await expect(sam.send('agent-invite', room, { name: 'Agents' })).rejects.toThrow('reserved');
    await expect((await client(lobby)).send('request', room, { name: ' AGENTS ', label: 'Laptop', kind: 'person' })).rejects.toThrow('reserved');
    await expect((await client(lobby)).send('create', crypto.randomUUID(), { title: 'Other', name: 'agents', label: 'Desktop' })).rejects.toThrow('reserved');
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(pat.send('agent-invite', room, { name: 'codex' })).rejects.toThrow('already uses that name');
    expect((await sam.status(room)).agentInvites).toEqual([{ name: 'Codex', expiresAt: now + 900_000 }]);
    expect((await pat.status(room)).agentInvites).toBeUndefined();
    await expect(agent.send('agent-redeem', room, { token: token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'), label: 'Windows node' })).rejects.toThrow('already used or has expired');

    const redeem = await agent.signed('agent-redeem', room, { token, label: 'Windows node' });
    expect(await lobby.execute(redeem)).toEqual({ roomId: room });
    expect(await lobby.execute(redeem)).toEqual({ roomId: room }); // an uncertain retry of the same command is safe
    const joined = await agent.status(room), samId = (await sam.status(room)).memberId!;
    expect(joined.members!.find(m => m.id === joined.memberId)).toMatchObject({ name: 'Codex', role: 'agent', operatorId: samId });
    expect(joined.members!.find(m => m.id === samId)!.role).toBe('human');
    expect(joined.members!.find(m => m.id === joined.ownerId)!.role).toBeUndefined(); // members from before agents read as people
    expect((await sam.status(room)).agentInvites).toBeUndefined();
    await expect(late.send('agent-redeem', room, { token, label: 'Other node' })).rejects.toThrow('already used or has expired');

    const { token: stale } = await sam.send('agent-invite', room, { name: 'Grok' }) as { token: string };
    now += 900_001;
    await expect(late.send('agent-redeem', room, { token: stale, label: 'Linux node' })).rejects.toThrow('already used or has expired');

    // Agents cannot invite agents, vouch for devices, admit anyone, or be removed by an unrelated member.
    const tablet = await client(lobby, () => now);
    await tablet.send('request', room, { name: 'Tablet', label: 'Tablet', kind: 'companion' });
    await expect(agent.send('agent-invite', room, { name: 'Helper' })).rejects.toThrow('Only people');
    await expect(agent.send('link', room, { code: (await tablet.status(room)).request!.code })).rejects.toThrow('Only people');
    await expect(agent.send('decide', room, { requestId: (await tablet.status(room)).request!.id, admit: true })).rejects.toThrow('Only the host');
    await expect(pat.send('remove', room, { deviceId: joined.deviceId })).rejects.toThrow('cannot remove');
    await sam.send('remove', room, { deviceId: joined.deviceId });
    expect((await host.status(room)).members!.map(m => m.name)).toEqual(['Alex', 'Sam', 'Pat']);
    expect((await agent.status(room)).memberId).toBeUndefined();
  } finally { lobby.close(); }
});

test('agent links are capped per person, and agents leave with their operator', async () => {
  const lobby = new BrowserLobby(':memory:', { origin, agentsPerOperator: 4 });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam');
    const hostAgent = await client(lobby), samAgent = await client(lobby);
    const { token: wren } = await host.send('agent-invite', room, { name: 'Wren' }) as { token: string };
    await hostAgent.send('agent-redeem', room, { token: wren, label: 'Mac node' });
    const { token: codex } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await samAgent.send('agent-redeem', room, { token: codex, label: 'Windows node' });
    const links: string[] = [];
    for (const name of ['A1', 'A2', 'A3', 'A4']) links.push((await sam.send('agent-invite', room, { name }) as { token: string }).token);
    await expect(sam.send('agent-invite', room, { name: 'A5' })).rejects.toThrow('four unused agent links');
    // From review: links made while Sam had fewer agents cannot take Sam past four once they are used.
    for (const token of links.slice(0, 3)) await (await client(lobby)).send('agent-redeem', room, { token, label: 'Extra' });
    await expect((await client(lobby)).send('agent-redeem', room, { token: links[3], label: 'Extra' })).rejects.toThrow('already has 4 agents');
    expect((await host.status(room)).members!.map(m => [m.name, m.role ?? 'human'])).toEqual([['Alex', 'human'], ['Sam', 'human'], ['Wren', 'agent'], ['Codex', 'agent'],
      ['A1', 'agent'], ['A2', 'agent'], ['A3', 'agent']]);

    // The host removes Sam's only device: Sam's agent and unused links go too; the host's agent stays.
    await host.send('remove', room, { deviceId: (await sam.status(room)).deviceId });
    const after = await host.status(room);
    expect(after.members!.map(m => m.name)).toEqual(['Alex', 'Wren']);
    expect(after.devices).toHaveLength(2);
    expect((await samAgent.status(room)).memberId).toBeUndefined();
    // Departed devices keep their member's role, so a removed agent's signed votes never pass as a person's.
    const roles = Object.fromEntries(after.formerDevices!.map(d => [d.role, (after.formerDevices!.filter(x => x.role === d.role)).length]));
    expect(roles).toEqual({ human: 1, agent: 4 });
    const again = await client(lobby);
    await expect(again.send('agent-redeem', room, { token: codex, label: 'Windows node' })).rejects.toThrow('already used or has expired');
  } finally { lobby.close(); }
});

test('an operator can switch agent apps by creating another invite or replacing their own unused invite for the same name', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now);
    const pat = await admitPerson(lobby, host, room, 'Pat', () => now);

    // Sam creates an invite for Claude Code, does not complete it, then switches to Codex CLI (different name).
    const { token: claudeToken } = await sam.send('agent-invite', room, { name: 'Claude Code' }) as { token: string };
    const { token: codexToken } = await sam.send('agent-invite', room, { name: 'Codex CLI' }) as { token: string };
    expect((await sam.status(room)).agentInvites?.map(i => i.name)).toEqual(['Claude Code', 'Codex CLI']);

    // Sam replaces their own unused invite for the same (folded) name: old token is invalidated, new token works, slot count does not grow.
    now += 5_000;
    const { token: replacedToken } = await sam.send('agent-invite', room, { name: 'claude code' }) as { token: string };
    expect(replacedToken).not.toBe(claudeToken);
    expect((await sam.status(room)).agentInvites).toEqual([
      { name: 'Codex CLI', expiresAt: now - 5_000 + 900_000 },
      { name: 'claude code', expiresAt: now + 900_000 },
    ]);
    // Pat still cannot take a name held by Sam's unused invite.
    await expect(pat.send('agent-invite', room, { name: 'Claude Code' })).rejects.toMatchObject({ status: 409 });
    // Even with 4 distinct unused invites, Sam can replace one of their own unused invites by name, while a 5th distinct name is still refused.
    await sam.send('agent-invite', room, { name: 'BentoKit' });
    await sam.send('agent-invite', room, { name: 'Grok Bot' });
    await expect(sam.send('agent-invite', room, { name: 'Hermes Agent' })).rejects.toThrow('four unused agent links');
    const { token: refreshedBento } = await sam.send('agent-invite', room, { name: 'BentoKit' }) as { token: string };
    expect(refreshedBento).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Old replaced token is rejected; replacement token redeems cleanly.
    const agent = await client(lobby, () => now);
    await expect(agent.send('agent-redeem', room, { token: claudeToken, label: 'Node' })).rejects.toMatchObject({ status: 410 });
    await agent.send('agent-redeem', room, { token: replacedToken, label: 'Node' });
    expect((await agent.status(room)).memberId).toBeDefined();
    // Once the agent has joined, even Sam cannot invite that same active name again.
    await expect(sam.send('agent-invite', room, { name: 'Claude Code' })).rejects.toMatchObject({ status: 409 });
    // The unrelated Codex CLI invite remains valid.
    const secondAgent = await client(lobby, () => now);
    await secondAgent.send('agent-redeem', room, { token: codexToken, label: 'Node 2' });
    expect((await secondAgent.status(room)).memberId).toBeDefined();
  } finally { lobby.close(); }
});

test('the agent explainer and bridge are served per room, naming the room by id (never its title), without a same-origin bundle hash', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  const dir = testDirectory('agent-explainer');
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    const bare = browserHandler(lobby, origin, dir.path);
    expect((await bare(new Request(`${origin}/agent/${room}`))).status).toBe(404);
    expect((await bare(new Request(`${origin}/agent/meshrooms-agent.js`))).status).toBe(404);
    await host.send('create', room, { title: 'Work <b>**`', name: 'Alex', label: 'Desktop' });
    // An exact version, never a bare package name Bun could answer from an older cached copy. The primary form is
    // `bun x` (some machines have only the `bun` binary); every command, in either form, is pinned, and there are some.
    const guide = await (await bare(new Request(`${origin}/agent/${room}.md`))).text();
    expect(guide).toContain(`echo '<the link, including #token>' | bun x @wormdb/meshrooms@${CURRENT_AGENT_VERSION} connect - --harness`);
    // Stdin protects only the bridge's own arguments; the guide gives the file form for the harness's shell line.
    expect(guide).toContain("which keeps the `#token` secret out of the bridge process's own arguments.");
    expect(guide).toContain(`bun x @wormdb/meshrooms@${CURRENT_AGENT_VERSION} connect --link - --harness '<your harness>' --model '<your model id>' < meshrooms-link.txt; rm meshrooms-link.txt`);
    expect(guide).toContain(`Get-Content meshrooms-link.txt | bun x @wormdb/meshrooms@${CURRENT_AGENT_VERSION} connect --link - --harness '<your harness>' --model '<your model id>'; Remove-Item meshrooms-link.txt`);
    expect(guide).toContain('It works once and\n   expires in 15 minutes, which is the real limit on that exposure.');
    const pins = [...guide.matchAll(/(?:bunx|bun x) @wormdb\/meshrooms([^\s`'"]*)/g)].map(m => m[1]);
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(pin).toBe(`@${CURRENT_AGENT_VERSION}`);
    expect(guide).toContain("--harness 'Muse' --model 'Muse Spark 1.3'");
    // Staying reachable is a connect step: the daemon now, at login where a service manager runs, and the fallback.
    expect(guide).toContain('4. **Stay reachable.**');
    expect(guide).toContain('`bun "<launcher>" daemon start` starts it now.');
    expect(guide).toContain('`bun "<launcher>" daemon install` also starts it at every login');
    expect(guide).toContain('run `daemon start` again after every restart of the machine');
    expect(guide).toContain(`attachments --room ${room} [--kind image|file] [--limit N]`);
    // A Grok Bot is pointed at its guide at the same bridge's tag, so the guide's commands are that bridge's.
    expect(guide).toContain(`https://raw.githubusercontent.com/igorls/meshrooms/bridge-v${CURRENT_AGENT_VERSION}/skills/meshrooms-grok-bot/SKILL.md`);
    expect(guide).toContain("grok wake --room {room} --prompt-file {prompt_file}");
    expect(await (await bare(new Request(`${origin}/api/lobby/health`))).json()).toMatchObject({ minAgentVersion: MIN_AGENT_VERSION, currentAgentVersion: CURRENT_AGENT_VERSION });

    mkdirSync(join(dir.path, 'agent'));
    writeFileSync(join(dir.path, 'agent', 'meshrooms-agent.js'), 'console.log(1)');
    writeFileSync(join(dir.path, 'agent', 'meshrooms-agent.js.sha256'), `${'a'.repeat(64)}  meshrooms-agent.js\n`);
    const handle = browserHandler(lobby, origin, dir.path);
    const markdown = await handle(new Request(`${origin}/agent/${room}.md`));
    expect(markdown.headers.get('content-type')).toContain('text/markdown');
    const text = await markdown.text();
    expect(text).toContain(`${origin}/agent/${room}`); expect(text).not.toContain('a'.repeat(64)); expect(text).not.toContain('{{');
    // SEC-10: the host-written title never reaches text an agent follows; the room is named by its id.
    expect(text).not.toContain('Work'); expect(text).toContain(`**\`${room}\`**`);
    const page = await handle(new Request(`${origin}/agent/${room}`));
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await page.text();
    expect(html).toContain('<pre># Join a Meshrooms room as an agent'); expect(html).not.toContain('<script'); expect(html).toContain('&lt;the link, including #token&gt;');
    const script = await handle(new Request(`${origin}/agent/meshrooms-agent.js`));
    expect(script.headers.get('content-type')).toContain('text/javascript'); expect(await script.text()).toBe('console.log(1)');
    expect(await (await handle(new Request(`${origin}/agent/meshrooms-agent.js.sha256`))).text()).toStartWith('a'.repeat(64));
    expect((await handle(new Request(`${origin}/agent/${room}/../../lobby.ts`))).status).toBe(404);
  } finally { lobby.close(); dir.cleanup(); }
});

test('a member leaves by removing their own device, and their agents leave with them', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam'), agent = await client(lobby);
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await agent.send('agent-redeem', room, { token, label: 'Node' });
    await sam.send('remove', room, { deviceId: (await sam.status(room)).deviceId });
    expect((await host.status(room)).members!.map(m => m.name)).toEqual(['Alex']);
    expect((await sam.status(room)).memberId).toBeUndefined();
    expect((await agent.status(room)).memberId).toBeUndefined();
    await expect(host.send('remove', room, { deviceId: (await host.status(room)).deviceId })).rejects.toThrow('at least one host device');
  } finally { lobby.close(); }
});

test('keys of devices that left stay available to members, stamped with when they left and whether they were revoked', async () => {
  let now = Date.now(); const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam'), kim = await admitPerson(lobby, host, room, 'Kim');
    const samStatus = await sam.status(room), kimStatus = await kim.status(room);
    const key = (id: string) => samStatus.devices!.find(d => d.id === id)!.publicKey;
    expect((await host.status(room)).formerDevices).toBeUndefined();
    // Sam leaves from Sam's own device: trusted up to when it left.
    now += 1000; await sam.send('remove', room, { deviceId: samStatus.deviceId });
    // The host removes Kim's device: revoked, nothing more it signs is accepted.
    now += 1000; await host.send('remove', room, { deviceId: kimStatus.deviceId });
    const after = await host.status(room);
    expect(after.formerDevices).toEqual([
      { id: samStatus.deviceId, publicKey: key(samStatus.deviceId), memberId: samStatus.memberId!, role: 'human', retiredAt: now - 1000 },
      { id: kimStatus.deviceId, publicKey: key(kimStatus.deviceId), memberId: kimStatus.memberId!, role: 'human', retiredAt: now, revoked: true },
    ]);
    expect((await sam.status(room)).formerDevices).toBeUndefined(); // not shown outside the room
  } finally { lobby.close(); }
});

test('a device that left from itself can be revoked afterwards, by the host or its own member only', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam'), kim = await admitPerson(lobby, host, room, 'Kim');
    const samId = (await sam.status(room)).deviceId, kimId = (await kim.status(room)).deviceId;
    // Sam's laptop leaves on its own (say, it was stolen), so it is not revoked yet.
    await sam.send('remove', room, { deviceId: samId });
    const former = async () => (await host.status(room)).formerDevices!.find(d => d.id === samId)!;
    expect((await former()).revoked).toBeUndefined();
    await expect(kim.send('remove', room, { deviceId: samId })).rejects.toThrow('cannot remove this device');
    await expect(sam.send('remove', room, { deviceId: samId })).rejects.toThrow();
    await host.send('remove', room, { deviceId: samId });
    expect((await former()).revoked).toBe(true);
    // Kim's own device can revoke Kim's departed device.
    const kimPhone = await client(lobby);
    await kimPhone.send('request', room, { name: 'Companion', label: 'Phone', kind: 'companion' });
    await kim.send('link', room, { code: (await kimPhone.status(room)).request!.code });
    await kim.send('remove', room, { deviceId: kimId });
    await kimPhone.send('remove', room, { deviceId: kimId });
    expect((await host.status(room)).formerDevices!.find(d => d.id === kimId)!.revoked).toBe(true);
    await expect(host.send('remove', room, { deviceId: crypto.randomUUID() })).rejects.toThrow('Device not found');
  } finally { lobby.close(); }
});

test('the host sets when decisions close, and the deadline starts when it is turned on', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const rules = async () => (await host.status(room)).settings?.decisionRules;
    expect(await rules()).toBeUndefined();
    await expect(host.send('settings', room, { decisionRules: { minVotes: 0 } })).rejects.toThrow('when decisions close');
    await expect(host.send('settings', room, { decisionRules: { closeAfterHours: 2 } })).rejects.toThrow('when decisions close');
    // The start is the service's clock, never what the page sends.
    await host.send('settings', room, { decisionRules: { closeAfterHours: 24, since: 1 } });
    const since = now;
    expect(await rules()).toEqual({ closeAfterHours: 24, since });
    now += 5_000;
    await host.send('settings', room, { decisionRules: { closeAfterHours: 24, minVotes: 2 } });
    expect(await rules()).toEqual({ minVotes: 2, closeAfterHours: 24, since });
    await host.send('settings', room, { floor: 'open' });
    expect(await rules()).toEqual({ minVotes: 2, closeAfterHours: 24, since });
    await host.send('settings', room, { decisionRules: {} });
    expect(await rules()).toBeUndefined();
  } finally { lobby.close(); }
});

test('the host controls room settings, and can require approval for guests’ agents', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam');
    // SEC-12: new rooms approve guests' agents by default; D10: new rooms start on people-and-agents floor.
    expect((await sam.status(room)).settings).toEqual({ floor: 'people-and-agents', agentAssignmentsWake: false, guestAgentApproval: true, hostApprovesDevices: false, historyForNewcomers: false });
    await expect(sam.send('settings', room, { floor: 'open' })).rejects.toThrow('Only the host');
    await expect(host.send('settings', room, { floor: 'loud' })).rejects.toThrow('who wakes agents');
    await expect(host.send('settings', room, { guestAgentApproval: 'yes' })).rejects.toThrow('on or off');
    await host.send('settings', room, { guestAgentApproval: false, agentAssignmentsWake: true });
    expect((await sam.status(room)).settings).toEqual({ floor: 'people-and-agents', agentAssignmentsWake: true, guestAgentApproval: false, hostApprovesDevices: false, historyForNewcomers: false });
    await host.send('settings', room, { guestAgentApproval: true });
    expect((await sam.status(room)).settings).toEqual({ floor: 'people-and-agents', agentAssignmentsWake: true, guestAgentApproval: true, hostApprovesDevices: false, historyForNewcomers: false });

    // A guest's agent waits for the host; the host's own agent joins right away.
    const samAgent = await client(lobby), hostAgent = await client(lobby), orphan = await client(lobby);
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await samAgent.send('agent-redeem', room, { token, label: 'Windows node' });
    const waiting = await samAgent.status(room);
    expect(waiting.memberId).toBeUndefined();
    expect(waiting.request).toMatchObject({ kind: 'agent', state: 'pending', name: 'Codex' });
    const request = (await host.status(room)).requests!.find(r => r.kind === 'agent')!;
    expect(request.operatorId).toBe((await sam.status(room)).memberId);
    await host.send('decide', room, { requestId: request.id, admit: true });
    const admitted = await samAgent.status(room);
    expect(admitted.members!.find(m => m.id === admitted.memberId)).toMatchObject({ name: 'Codex', role: 'agent', operatorId: request.operatorId });
    const { token: own } = await host.send('agent-invite', room, { name: 'Wren' }) as { token: string };
    await hostAgent.send('agent-redeem', room, { token: own, label: 'Mac node' });
    expect((await hostAgent.status(room)).memberId).toBeDefined();

    // A guest's agent still waiting leaves with its operator.
    const { token: late } = await sam.send('agent-invite', room, { name: 'Grok' }) as { token: string };
    await orphan.send('agent-redeem', room, { token: late, label: 'Linux node' });
    expect((await host.status(room)).requests!.some(r => r.name === 'Grok')).toBe(true);
    await host.send('remove', room, { deviceId: (await sam.status(room)).deviceId });
    const after = await host.status(room);
    expect(after.requests!.some(r => r.name === 'Grok')).toBe(false);
    expect(after.members!.map(m => m.name)).toEqual(['Alex', 'Wren']);
  } finally { lobby.close(); }
});

test('what new members can see is kept as one of three choices, beside the on or off an older app reads, and shown before joining', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    expect(lobby.publicRoom(room)).toEqual({ roomId: room, title: 'Work', historyForNewcomers: false });
    await expect(host.send('settings', room, { newcomers: 'some' })).rejects.toThrow('what new members can see');
    await host.send('settings', room, { newcomers: 'all' });
    expect(lobby.publicRoom(room)).toMatchObject({ historyForNewcomers: true, newcomers: 'all' });
    expect((await host.status(room)).settings).toMatchObject({ historyForNewcomers: true, newcomers: 'all' });
    // An app from before the three choices sends on or off alone: that is then the setting.
    await host.send('settings', room, { historyForNewcomers: true });
    expect(lobby.publicRoom(room)).toEqual({ roomId: room, title: 'Work', historyForNewcomers: true });
    await host.send('settings', room, { newcomers: 'all' });
    // Someone at the door is told before they ask to join.
    expect(await (await client(lobby)).status(room)).toMatchObject({ historyForNewcomers: true, newcomers: 'all' });
    await host.send('settings', room, { newcomers: 'after' });
    expect(lobby.publicRoom(room)).toEqual({ roomId: room, title: 'Work', historyForNewcomers: false });
  } finally { lobby.close(); }
});

/** Just enough of a PNG for type and size detection. */
function png(width: number, height: number, extra = 16) {
  const bytes = new Uint8Array(24 + extra);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width); new DataView(bytes.buffer).setUint32(20, height);
  return Buffer.from(bytes).toString('base64');
}

test('members set small pictures for themselves and their agents; the host can only clear them', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const handle = browserHandler(lobby, origin, 'dist');
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam'), agent = await client(lobby);
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await agent.send('agent-redeem', room, { token, label: 'Node' });
    const samId = (await sam.status(room)).memberId!, alexId = (await host.status(room)).memberId!, codexId = (await agent.status(room)).memberId!;

    await sam.send('profile', room, { avatar: png(64, 64) });
    const hash = (await host.status(room)).members!.find(m => m.id === samId)!.avatar!;
    expect(hash).toMatch(/^[a-f0-9]{16}$/);
    const picture = await handle(new Request(`${origin}/api/lobby/rooms/${room}/avatars/${samId}?h=${hash}`));
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect(picture.headers.get('cache-control')).toContain('immutable');
    expect(picture.headers.get('content-security-policy')).toContain('sandbox');
    expect((await handle(new Request(`${origin}/api/lobby/rooms/${room}/avatars/${samId}?h=${'0'.repeat(16)}`))).status).toBe(404);

    const gif = Buffer.from('GIF89a\x10\x00\x10\x00' + '\x00'.repeat(20), 'binary').toString('base64');
    await expect(sam.send('profile', room, { avatar: gif })).rejects.toThrow('PNG, JPEG or WebP');
    await expect(sam.send('profile', room, { avatar: png(300, 300) })).rejects.toThrow('256 by 256');
    await expect(sam.send('profile', room, { avatar: png(64, 64, 17 * 1024) })).rejects.toThrow('16 KB');
    await expect(sam.send('profile', room, { avatar: 'not base64!' })).rejects.toThrow('16 KB');

    await expect(sam.send('profile', room, { avatar: png(32, 32), memberId: alexId })).rejects.toThrow('your own picture');
    await sam.send('profile', room, { avatar: png(32, 32), memberId: codexId });
    expect((await host.status(room)).members!.find(m => m.id === codexId)!.avatar).toMatch(/^[a-f0-9]{16}$/);
    await expect(host.send('profile', room, { avatar: png(32, 32), memberId: samId })).rejects.toThrow('your own picture');
    await host.send('profile', room, { avatar: null, memberId: samId });
    expect((await host.status(room)).members!.find(m => m.id === samId)!.avatar).toBeUndefined();

    // A member's picture leaves with them.
    await sam.send('profile', room, { avatar: png(48, 48) });
    const again = (await host.status(room)).members!.find(m => m.id === samId)!.avatar!;
    await host.send('remove', room, { deviceId: (await sam.status(room)).deviceId });
    expect((await handle(new Request(`${origin}/api/lobby/rooms/${room}/avatars/${samId}?h=${again}`))).status).toBe(404);
  } finally { lobby.close(); }
});

test('agents report their runtime; only the agent or its operator sets it, and the host can clear it', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam'), agent = await client(lobby);
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await agent.send('agent-redeem', room, { token, label: 'Node' });
    const codexId = (await agent.status(room)).memberId!, samId = (await sam.status(room)).memberId!;
    const codex = async () => (await host.status(room)).members!.find(m => m.id === codexId)!;

    await agent.send('profile', room, { harness: ' Codex CLI ', model: 'gpt-5.1-codex', reasoningEffort: ' high ', serviceTier: 'fast' });
    expect(await codex()).toMatchObject({ harness: 'Codex CLI', model: 'gpt-5.1-codex', reasoningEffort: 'high', serviceTier: 'fast' });
    await sam.send('profile', room, { model: 'o4-mini', memberId: codexId });
    expect(await codex()).toMatchObject({ harness: 'Codex CLI', model: 'o4-mini', reasoningEffort: 'high', serviceTier: 'fast' });
    await sam.send('profile', room, { reasoningEffort: 'medium', memberId: codexId });
    expect(await codex()).toMatchObject({ reasoningEffort: 'medium', serviceTier: 'fast' });
    // Plain text only: nothing that could render as markup or pose as another line.
    for (const bad of ['<b>x</b>', 'a\nb', '', ' ', 'x'.repeat(49), '**bold**', '`code`']) await expect(agent.send('profile', room, { model: bad })).rejects.toThrow('up to 48');
    await expect(sam.send('profile', room, { harness: 'Claude Code' })).rejects.toThrow('Only agents');
    await expect(host.send('profile', room, { model: 'other', memberId: codexId })).rejects.toThrow('agent or its operator');
    await expect(agent.send('profile', room, { reasoningEffort: '<high>' })).rejects.toThrow('up to 48');
    await expect(agent.send('profile', room, { serviceTier: 1 })).rejects.toThrow('up to 48');
    await expect(sam.send('profile', room, { reasoningEffort: 'high' })).rejects.toThrow('Only agents');
    await expect(host.send('profile', room, { serviceTier: 'default', reasoningEffort: null, memberId: codexId })).rejects.toThrow('agent or its operator');
    await host.send('profile', room, { harness: null, model: null, reasoningEffort: null, serviceTier: null, memberId: codexId });
    for (const key of ['model', 'harness', 'reasoningEffort', 'serviceTier']) expect(await codex()).not.toHaveProperty(key);
    // A picture and the runtime can change together; an empty change is refused.
    await agent.send('profile', room, { avatar: png(32, 32), harness: 'Claude Code' });
    expect(await codex()).toMatchObject({ harness: 'Claude Code', avatar: expect.stringMatching(/^[a-f0-9]{16}$/) });
    await expect(agent.send('profile', room, {})).rejects.toThrow('what to change');
    expect((await host.status(room)).members!.find(m => m.id === samId)).not.toHaveProperty('harness');
  } finally { lobby.close(); }
});

test('an agent reports the bridge it runs; nobody else reports it, and only a version is taken', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam'), agent = await client(lobby);
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await agent.send('agent-redeem', room, { token, label: 'Node' });
    const codexId = (await agent.status(room)).memberId!;
    const codex = async () => (await host.status(room)).members!.find(m => m.id === codexId)!;

    await agent.send('profile', room, { bridge: '0.2.0-beta.18' });
    expect(await codex()).toMatchObject({ bridge: '0.2.0-beta.18' });
    // Its operator and the host don't speak for the agent's bridge, and a person has none.
    await expect(sam.send('profile', room, { bridge: '9.9.9', memberId: codexId })).rejects.toThrow('its own bridge version');
    await expect(host.send('profile', room, { bridge: null, memberId: codexId })).rejects.toThrow('its own bridge version');
    await expect(sam.send('profile', room, { bridge: '0.2.0-beta.18' })).rejects.toThrow('Only agents');
    for (const bad of ['latest', '0.2', '<b>1.0.0</b>', 'v1.0.0', 1, `1.0.0-${'x'.repeat(40)}`]) await expect(agent.send('profile', room, { bridge: bad })).rejects.toThrow('bridge version');
    expect(await codex()).toMatchObject({ bridge: '0.2.0-beta.18' });
    // With the runtime settings in one go, and cleared by the agent itself.
    await agent.send('profile', room, { bridge: '0.2.0-beta.19', harness: 'Codex CLI' });
    expect(await codex()).toMatchObject({ bridge: '0.2.0-beta.19', harness: 'Codex CLI' });
    await agent.send('profile', room, { bridge: null });
    expect(await codex()).not.toHaveProperty('bridge');
  } finally { lobby.close(); }
});

test('people pin repositories one at a time; agents and strangers cannot', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    const sam = await admitPerson(lobby, host, room, 'Sam'), stranger = await client(lobby), agent = await client(lobby);
    expect((await host.status(room)).repositories).toBeUndefined();
    // Any person pins, not only the host; two pins at once both stay.
    await sam.send('repositories', room, { pin: 'igorls/meshrooms' });
    await host.send('repositories', room, { pin: 'igorls/wormdb' });
    await host.send('repositories', room, { pin: 'IGORLS/Meshrooms' }); // already pinned, in any case
    expect((await sam.status(room)).repositories).toEqual(['igorls/meshrooms', 'igorls/wormdb']);
    for (const bad of ['igorls', 'igorls/..', 'a/b/c', 'https://github.com/igorls/meshrooms', 'x'.repeat(40) + '/r'])
      await expect(host.send('repositories', room, { pin: bad })).rejects.toThrow('owner/name');
    await expect(host.send('repositories', room, { pin: 'a/b', unpin: 'c/d' })).rejects.toThrow('owner/name');
    await expect(stranger.send('repositories', room, { pin: 'a/b' })).rejects.toThrow('Only people');
    const { token } = await sam.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await agent.send('agent-redeem', room, { token, label: 'Laptop' });
    await expect(agent.send('repositories', room, { pin: 'a/b' })).rejects.toThrow('Only people');
    for (let i = 0; i < 6; i++) await host.send('repositories', room, { pin: `org/repo-${i}` });
    await expect(host.send('repositories', room, { pin: 'org/one-too-many' })).rejects.toThrow('Unpin one first');
    await sam.send('repositories', room, { unpin: 'IGORLS/WORMDB' });
    expect((await host.status(room)).repositories).toHaveLength(7);
    for (const r of (await host.status(room)).repositories!) await host.send('repositories', room, { unpin: r });
    expect((await host.status(room)).repositories).toBeUndefined();
    expect(lobby.publicRoom(room)).toEqual({ roomId: room, title: 'Work', historyForNewcomers: false }); // never shown outside the room
  } finally { lobby.close(); }
});

test('SEC-8: display names and titles normalize NFKC/control chars and enforce case-folded uniqueness across people and agents', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    // Control-only / zero-width-only names and room titles are refused.
    await expect(host.send('create', room, { title: '\u200b\u202e\t  ', name: 'Alex', label: 'Desktop' })).rejects.toMatchObject({ status: 400 });
    await expect(host.send('create', room, { title: 'Work', name: '\u200b\u202e\u0000 ', label: 'Desktop' })).rejects.toMatchObject({ status: 400 });
    await expect(host.send('create', room, { title: 'Work', name: 'Ａｇｅｎｔｓ', label: 'Desktop' })).rejects.toThrow('reserved');
    // UI viewer pronouns and departed-author labels (and homoglyph/filler/Unicode-dash variants) are reserved so peers cannot spoof "you" / "você" / "Former member" / "Ex-membro".
    for (const reserved of ['you', 'You', 'você', 'voce', '\u0443\u043eu', 'someone', 'alguém', 'Former member', 'F\u0585rmer member', 'Ex-membro', 'Ex\u2010membro', 'Ex\u2013membro', 'Ex\u2212membro', 'Ex membro']) {
      await expect(host.send('create', room, { title: 'Work', name: reserved, label: 'Desktop' })).rejects.toMatchObject({ status: 400, code: 'reserved-name' });
    }
    // Invisible Hangul/Braille filler-only or variation-selector-only names are refused as empty.
    await expect(host.send('create', room, { title: 'Work', name: '\u3164\u2800\u1160', label: 'Desktop' })).rejects.toMatchObject({ status: 400 });
    await expect(host.send('create', room, { title: 'Work', name: '\ufe0f\ufe0e', label: 'Desktop' })).rejects.toMatchObject({ status: 400 });
    // Normalized titles and display names strip invisible/bidi chars and collapse whitespace.
    await host.send('create', room, { title: '  \u202eProject   Room\u200b ', name: '  Ａｌｅｘ   M.\u200b ', label: 'Desktop' });
    expect(lobby.publicRoom(room)).toEqual({ roomId: room, title: 'Project Room', historyForNewcomers: false });
    expect((await host.status(room)).members![0].name).toBe('Alex M.');

    // Lookalike person requests collide via NFKC, case-folding, and Cyrillic/Greek/Armenian homoglyph folding.
    for (const spoof of ['alex m.', 'ALEX  M.', 'Ａｌｅｘ M.', 'A\u200blex M.', '\u202eAlex M.\u202c', '\u0410lex M.', 'Álex M.']) {
      await expect((await client(lobby)).send('request', room, { name: spoof, label: 'Browser', kind: 'person' }))
        .rejects.toMatchObject({ status: 409, message: 'Someone in this room already uses that name. Choose a different name.' });
    }
    // Admit Ada, Nina, Bob, Kai ❤️ (emoji variation selector preserved) & international names, then verify spoofs collide.
    for (const name of ['Ada', 'Nina', 'Bob', 'Kai ❤️', 'Νίκος', 'Արամ', '太郎', '田中 Taro', 'ʻIolani', 'ユーキ Yuki', 'أحمد Ahmed']) {
      const peer = await client(lobby);
      await peer.send('request', room, { name, label: 'Desktop', kind: 'person' });
      const req = (await host.status(room)).requests!.find(r => r.name === name)!;
      await host.send('decide', room, { requestId: req.id, admit: true });
    }
    expect((await host.status(room)).members!.some(m => m.name === 'Kai ❤️')).toBe(true);
    for (const spoof of ['\u039dina', 'B\u0585b', 'B\u0555b', 'Ada\u3164', 'Ada\u1160', 'Ada\u2800', '\ua4eeda', '\u13aada', '\uab7ada', '\u1d00da', 'Kai ❤']) {
      await expect((await client(lobby)).send('request', room, { name: spoof, label: 'Browser', kind: 'person' }))
        .rejects.toMatchObject({ status: 409, message: 'Someone in this room already uses that name. Choose a different name.' });
    }
    // Companion requests may carry the existing member's name without colliding.
    const companion = await client(lobby);
    await companion.send('request', room, { name: 'Alex M.', label: 'Tablet', kind: 'companion' });
    await host.send('link', room, { code: (await companion.status(room)).request!.code });
    expect((await companion.status(room)).memberId).toBe((await host.status(room)).memberId);

    // Two pending person requests with the same folded name: admitting the first blocks admitting the second.
    const first = await client(lobby), second = await client(lobby);
    await first.send('request', room, { name: 'Jordan', label: 'Laptop', kind: 'person' });
    await second.send('request', room, { name: 'Ｊｏｒｄａｎ\u200b', label: 'Phone', kind: 'person' });
    const reqs = (await host.status(room)).requests!;
    expect(reqs).toHaveLength(2);
    const firstReq = reqs.find(r => r.device.label === 'Laptop')!, secondReq = reqs.find(r => r.device.label === 'Phone')!;
    await host.send('decide', room, { requestId: firstReq.id, admit: true });
    await expect(host.send('decide', room, { requestId: secondReq.id, admit: true }))
      .rejects.toMatchObject({ status: 409, message: 'Someone in this room already uses that name. Choose a different name.' });

    // Agent invites and redemptions enforce NFKC+case-folded uniqueness against both people and open invites.
    await expect(host.send('agent-invite', room, { name: 'ｊｏｒｄａｎ' })).rejects.toMatchObject({ status: 409 });
    await expect(host.send('agent-invite', room, { name: 'A\u200bgents' })).rejects.toThrow('reserved');
    const { token } = await host.send('agent-invite', room, { name: 'Wren' }) as { token: string };
    // An active unused agent invite also blocks a person requesting that name.
    await expect((await client(lobby)).send('request', room, { name: 'ＷＲＥＮ', label: 'Browser', kind: 'person' })).rejects.toMatchObject({ status: 409 });
    const agent = await client(lobby);
    await agent.send('agent-redeem', room, { token, label: 'Bridge' });
    expect((await agent.status(room)).memberId).toBeDefined();

    // If a person was waiting with a name before an agent invite wasn't there yet, and joins first, a racing agent-redeem fails with 409.
    const { token: racingToken } = await host.send('agent-invite', room, { name: 'Scout' }) as { token: string };
    // Create a racing person request by waiting before invite? Invite already exists so test opposite order:
    const pendingPerson = await client(lobby);
    await pendingPerson.send('request', room, { name: 'Casey', label: 'Desktop', kind: 'person' });
    const { token: caseyToken } = await host.send('agent-invite', room, { name: 'Ｃａｓｅｙ' }) as { token: string };
    const caseyReq = (await host.status(room)).requests!.find(r => r.name === 'Casey')!;
    // Active invite for 'Casey' blocks admitting the earlier pending person request.
    await expect(host.send('decide', room, { requestId: caseyReq.id, admit: true })).rejects.toMatchObject({ status: 409 });
    const scoutAgent = await client(lobby);
    await scoutAgent.send('agent-redeem', room, { token: racingToken, label: 'Node' });
    expect((await scoutAgent.status(room)).memberId).toBeDefined();
    // Redeeming the Casey invite succeeds cleanly once it's the invite holder.
    const caseyAgent = await client(lobby);
    await caseyAgent.send('agent-redeem', room, { token: caseyToken, label: 'Node' });
    expect((await caseyAgent.status(room)).memberId).toBeDefined();
  } finally { lobby.close(); }
});

test('SEC-13: atomic remove { memberId } removes all member devices and operated agents with SEC-7 revocation semantics', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now);
    const pat = await admitPerson(lobby, host, room, 'Pat', () => now);
    const samPhone = await client(lobby, () => now), patPhone = await client(lobby, () => now);
    await samPhone.send('request', room, { name: 'Sam', label: 'Phone', kind: 'companion' });
    await sam.send('link', room, { code: (await samPhone.status(room)).request!.code });
    await patPhone.send('request', room, { name: 'Pat', label: 'Phone', kind: 'companion' });
    await pat.send('link', room, { code: (await patPhone.status(room)).request!.code });

    const { token: t1 } = await sam.send('agent-invite', room, { name: 'SamBot' }) as { token: string };
    const samAgent = await client(lobby, () => now);
    await samAgent.send('agent-redeem', room, { token: t1, label: 'Bridge' });
    const { token: unusedSam } = await sam.send('agent-invite', room, { name: 'SamBot2' }) as { token: string };
    const { token: t2 } = await pat.send('agent-invite', room, { name: 'PatBot' }) as { token: string };
    const patAgent = await client(lobby, () => now);
    await patAgent.send('agent-redeem', room, { token: t2, label: 'Bridge' });

    const hostStatus = await host.status(room);
    const samId = (await sam.status(room)).memberId!, patId = (await pat.status(room)).memberId!;
    const samDeviceId = (await sam.status(room)).deviceId, samPhoneId = (await samPhone.status(room)).deviceId, samAgentDevId = (await samAgent.status(room)).deviceId;
    const patDeviceId = (await pat.status(room)).deviceId, patPhoneId = (await patPhone.status(room)).deviceId, patAgentDevId = (await patAgent.status(room)).deviceId;

    // Validation & permission checks.
    await expect(host.send('remove', room, {})).rejects.toMatchObject({ status: 400 });
    await expect(host.send('remove', room, { deviceId: samDeviceId, memberId: samId })).rejects.toMatchObject({ status: 400 });
    await expect(host.send('remove', room, { memberId: hostStatus.memberId })).rejects.toMatchObject({ status: 409 });
    await expect(pat.send('remove', room, { memberId: samId })).rejects.toMatchObject({ status: 403 });

    // Host atomically removes Sam (2 devices + 1 agent + 1 unused invite): every removed device is revoked.
    now += 1000;
    await host.send('remove', room, { memberId: samId });
    expect((await sam.status(room)).memberId).toBeUndefined();
    expect((await samPhone.status(room)).memberId).toBeUndefined();
    expect((await samAgent.status(room)).memberId).toBeUndefined();
    await expect((await client(lobby, () => now)).send('agent-redeem', room, { token: unusedSam, label: 'Late' })).rejects.toMatchObject({ status: 410 });
    const afterHostRemove = await host.status(room);
    for (const devId of [samDeviceId, samPhoneId, samAgentDevId]) {
      expect(afterHostRemove.formerDevices!.find(d => d.id === devId)).toMatchObject({ id: devId, retiredAt: now, revoked: true });
    }

    // Pat self-leaves via atomic remove { memberId: patId } from Pat's primary device:
    // primary device (actor.id) is self-left (not revoked), while Pat's other companion & agent are revoked.
    now += 1000;
    await pat.send('remove', room, { memberId: patId });
    expect((await pat.status(room)).memberId).toBeUndefined();
    expect((await patPhone.status(room)).memberId).toBeUndefined();
    expect((await patAgent.status(room)).memberId).toBeUndefined();
    const afterSelfLeave = await host.status(room);
    expect(afterSelfLeave.members!.map(m => m.name)).toEqual(['Alex']);
    expect(afterSelfLeave.formerDevices!.find(d => d.id === patDeviceId)?.revoked).toBeUndefined();
    expect(afterSelfLeave.formerDevices!.find(d => d.id === patPhoneId)?.revoked).toBe(true);
    expect(afterSelfLeave.formerDevices!.find(d => d.id === patAgentDevId)?.revoked).toBe(true);
  } finally { lobby.close(); }
});

test('SEC-13: declining a request enforces a 5-minute cooldown; decline & block permanently blocks the device', async () => {
  let now = Date.now();
  const lobby = new BrowserLobby(':memory:', { origin, now: () => now });
  try {
    const host = await client(lobby, () => now), visitor = await client(lobby, () => now), banned = await client(lobby, () => now), other = await client(lobby, () => now);
    const room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });

    // Temporary decline cooldown via { admit: false }.
    await visitor.send('request', room, { name: 'Visitor', label: 'Browser', kind: 'person' });
    const req1 = (await host.status(room)).requests![0];
    await host.send('decide', room, { requestId: req1.id, admit: false });
    expect((await visitor.status(room)).request?.state).toBe('declined');
    await expect(visitor.send('request', room, { name: 'Visitor', label: 'Browser', kind: 'person' }))
      .rejects.toMatchObject({ status: 429, message: 'Your join request was declined. Wait a few minutes before asking again.' });
    // Unrelated device is unaffected.
    await other.send('request', room, { name: 'Other', label: 'Laptop', kind: 'person' });
    // Still blocked 1 ms before cooldown expires; allowed once cooldown elapses.
    now += DECLINE_COOLDOWN_MS - 1;
    await expect(visitor.send('request', room, { name: 'Visitor', label: 'Browser', kind: 'person' })).rejects.toMatchObject({ status: 429 });
    now += 2;
    await visitor.send('request', room, { name: 'Visitor', label: 'Browser', kind: 'person' });
    expect((await visitor.status(room)).request?.state).toBe('pending');

    // Permanent block via { decision: 'decline', block: true }.
    await banned.send('request', room, { name: 'Spammer', label: 'Browser', kind: 'person' });
    const bannedReq = (await host.status(room)).requests!.find(r => r.name === 'Spammer')!;
    await host.send('decide', room, { requestId: bannedReq.id, decision: 'decline', block: true });
    await expect(banned.send('request', room, { name: 'Spammer', label: 'Browser', kind: 'person' })).rejects.toMatchObject({ status: 403 });
    // Even days later and even with an agent invite token, a permanently blocked device cannot join.
    now += 7 * 86_400_000;
    await expect(banned.send('request', room, { name: 'New Name', label: 'Browser', kind: 'person' })).rejects.toMatchObject({ status: 403 });
    const { token } = await host.send('agent-invite', room, { name: 'Bot' }) as { token: string };
    await expect(banned.send('agent-redeem', room, { token, label: 'Bridge' })).rejects.toMatchObject({ status: 403 });
    // Permanent block survives > MAX_BLOCKED_DEVICES temporary cooldowns.
    expect(MAX_BLOCKED_DEVICES).toBe(256);
    for (let i = 0; i < MAX_BLOCKED_DEVICES + 5; i++) {
      const churn = await client(lobby, () => now);
      await churn.send('request', room, { name: `Guest ${i}`, label: 'Browser', kind: 'person' });
      const pending = (await host.status(room)).requests!.find(r => r.name === `Guest ${i}`)!;
      await host.send('decide', room, { requestId: pending.id, admit: false });
    }
    await expect(banned.send('request', room, { name: 'Still Blocked', label: 'Browser', kind: 'person' })).rejects.toMatchObject({ status: 403 });
  } finally { lobby.close(); }
});

test('the host and an agent’s operator rename it by the rules of joining; nobody else, and only a person changes their own name', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam'), pat = await admitPerson(lobby, host, room, 'Pat');
    const codex = await client(lobby), wren = await client(lobby);
    await codex.send('agent-redeem', room, { token: ((await sam.send('agent-invite', room, { name: 'Codex' })) as { token: string }).token, label: 'Node' });
    await wren.send('agent-redeem', room, { token: ((await pat.send('agent-invite', room, { name: 'Wren' })) as { token: string }).token, label: 'Node' });
    const members = async () => (await host.status(room)).members!;
    const idOf = async (name: string) => (await members()).find(m => m.name === name)!.id;
    const codexId = await idOf('Codex'), wrenId = await idOf('Wren'), samId = await idOf('Sam');
    const named = async (id: string) => (await members()).find(m => m.id === id)!.name;

    // The operator renames their own agent (spaces and case are cleaned up like a joining name).
    await sam.send('rename', room, { memberId: codexId, name: '  Scout   One ' });
    expect(await named(codexId)).toBe('Scout One');
    // The host renames anyone's agent.
    await host.send('rename', room, { memberId: wrenId, name: 'Finch' });
    expect(await named(wrenId)).toBe('Finch');
    // Someone else's operator, another agent, and the agent itself are refused, and nothing changes.
    await expect(pat.send('rename', room, { memberId: codexId, name: 'Mine' })).rejects.toThrow('Only the host, a room admin, or the agent’s operator can rename it.');
    await expect(wren.send('rename', room, { memberId: codexId, name: 'Mine' })).rejects.toThrow('Only the host, a room admin, or the agent’s operator can rename it.');
    await expect(codex.send('rename', room, { memberId: codexId, name: 'Self' })).rejects.toThrow('Only the host, a room admin, or the agent’s operator can rename it.');
    expect(await named(codexId)).toBe('Scout One');
    // A device outside the room cannot ask at all; the host cannot rename another person; unknown members are not found.
    await expect((await client(lobby)).send('rename', room, { memberId: codexId, name: 'Out' })).rejects.toThrow('Join this room first');
    await expect(host.send('rename', room, { memberId: samId, name: 'Samuel' })).rejects.toThrow('Only that person can change their name');
    await expect(host.send('rename', room, { memberId: crypto.randomUUID(), name: 'Ghost' })).rejects.toThrow('not in this room');
    await expect(host.send('rename', room, { name: 'No member' })).rejects.toThrow('not in this room');
  } finally { lobby.close(); }
});

test('a rename is checked like a join: cleaned, 64 characters at most, unique by folded name, “agents” reserved', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam');
    const codex = await client(lobby), wren = await client(lobby);
    await codex.send('agent-redeem', room, { token: ((await sam.send('agent-invite', room, { name: 'Codex' })) as { token: string }).token, label: 'Node' });
    await wren.send('agent-redeem', room, { token: ((await sam.send('agent-invite', room, { name: 'Wren' })) as { token: string }).token, label: 'Node' });
    const pending = (await sam.send('agent-invite', room, { name: 'Later' })) as { token: string };
    expect(pending.token).toBeTruthy();
    const members = async () => (await host.status(room)).members!;
    const codexId = (await members()).find(m => m.name === 'Codex')!.id;
    const rename = (name: unknown) => sam.send('rename', room, { memberId: codexId, name });

    await expect(rename('Wren')).rejects.toThrow('already uses that name');
    await expect(rename(' wren ')).rejects.toThrow('already uses that name');
    await expect(rename('ＷＲＥＮ')).rejects.toThrow('already uses that name');
    await expect(rename('sam')).rejects.toThrow('already uses that name');
    await expect(rename('Later')).rejects.toThrow('already uses that name');
    await expect(rename('Agents')).rejects.toThrow('reserved');
    await expect(rename(' AGENTS ')).rejects.toThrow('reserved');
    await expect(rename('')).rejects.toThrow('valid name');
    await expect(rename('\u202e\u200b')).rejects.toThrow('valid name');
    await expect(rename('x'.repeat(65))).rejects.toThrow('valid name');
    await expect(rename(42)).rejects.toThrow('valid name');
    await expect(rename('Codex')).rejects.toThrow('already its name');
    expect((await members()).find(m => m.id === codexId)!.name).toBe('Codex');
    expect((await host.status(room)).renames).toBeUndefined();

    // 64 characters is fine, and a change of case alone is a rename (its own name does not collide with itself).
    await rename('x'.repeat(64));
    await rename('CODEX');
    expect((await members()).find(m => m.id === codexId)!.name).toBe('CODEX');
    // The name it left is free again.
    await rename('Quill');
    await sam.send('rename', room, { memberId: (await members()).find(m => m.name === 'Wren')!.id, name: 'Codex' });
    expect((await members()).map(m => m.name)).toEqual(['Alex', 'Sam', 'Quill', 'Codex']);
  } finally { lobby.close(); }
});

test('a rename is kept with the room, answered again on a retry, and reported to members as a notice that older clients ignore', async () => {
  const dir = testDirectory('agent-rename'), path = join(dir.path, 'state.sqlite');
  let now = 1_000_000;
  const lobby = new BrowserLobby(path, { origin, now: () => now });
  let room = '', codexId = '', samId = '', host!: Awaited<ReturnType<typeof client>>;
  try {
    host = await client(lobby, () => now);
    room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const sam = await admitPerson(lobby, host, room, 'Sam', () => now), codex = await client(lobby, () => now);
    await codex.send('agent-redeem', room, { token: ((await sam.send('agent-invite', room, { name: 'Codex' })) as { token: string }).token, label: 'Node' });
    const before = await host.status(room);
    codexId = before.members!.find(m => m.name === 'Codex')!.id; samId = before.members!.find(m => m.name === 'Sam')!.id;
    expect(before.renames).toBeUndefined();

    now += 5_000;
    const signed = await sam.signed('rename', room, { memberId: codexId, name: 'Scout' });
    await lobby.execute(signed);
    // The same signed request again is a retry: answered the same, not applied (or refused as already its name) twice.
    await lobby.execute(signed);
    const after = await host.status(room);
    expect(after.renames).toEqual([{ id: expect.stringMatching(/^[a-f0-9-]{36}$/), at: now, memberId: codexId, by: samId, from: 'Codex', to: 'Scout' }]);
    // Every member sees it, the agent too; a device outside the room sees nothing of the room.
    expect((await codex.status(room)).renames).toHaveLength(1);
    expect((await (await client(lobby, () => now)).status(room)).renames).toBeUndefined();
  } finally { lobby.close(); }
  // A restarted service has the new name and the notice.
  const again = new BrowserLobby(path, { origin, now: () => now });
  try {
    const status = await again.execute(await host.signed('status', room, { session: host.session })) as RoomStatus;
    expect(status.members!.map(m => m.name)).toEqual(['Alex', 'Sam', 'Scout']);
    expect(status.renames).toMatchObject([{ memberId: codexId, from: 'Codex', to: 'Scout' }]);
  } finally { again.close(); dir.cleanup(); }
});

test('notices are capped, drop agents that left, and keep the most recent first-in order', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const agents = [await client(lobby), await client(lobby)];
    for (const [i, a] of agents.entries()) await a.send('agent-redeem', room, { token: ((await host.send('agent-invite', room, { name: `Bot${i}` })) as { token: string }).token, label: 'Node' });
    const ids = (await host.status(room)).members!.filter(m => m.role === 'agent').map(m => m.id);
    for (let i = 0; i < 25; i++) await host.send('rename', room, { memberId: ids[0], name: `Name ${i}` });
    const kept = (await host.status(room)).renames!;
    expect(kept).toHaveLength(20);
    expect(kept.map(r => r.to)).toEqual(Array.from({ length: 20 }, (_, i) => `Name ${i + 5}`));
    // A notice about an agent that left goes the next time anyone is renamed.
    await host.send('rename', room, { memberId: ids[1], name: 'Other' });
    await host.send('remove', room, { memberId: ids[1] });
    await host.send('rename', room, { memberId: ids[0], name: 'Final' });
    const last = (await host.status(room)).renames!;
    expect(last.every(r => r.memberId === ids[0])).toBe(true);
    expect(last.at(-1)!.to).toBe('Final');
  } finally { lobby.close(); }
});

test('the first agent to claim a message holds it; the others are told who, until it lapses, and an answer keeps it', async () => {
  let now = Date.now(); const clock = () => now;
  const lobby = new BrowserLobby(':memory:', { origin, now: clock });
  try {
    const host = await client(lobby, clock), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const join = async (name: string) => {
      const agent = await client(lobby, clock);
      await agent.send('agent-redeem', room, { token: ((await host.send('agent-invite', room, { name })) as { token: string }).token, label: 'Node' });
      return agent;
    };
    const sol = await join('Sol'), neon = await join('Neon');
    const idOf = async (name: string) => (await host.status(room)).members!.find(m => m.name === name)!.id;
    const solId = await idOf('Sol'), neonId = await idOf('Neon');
    const ask = crypto.randomUUID(), other = crypto.randomUUID();
    const claim = async (who: typeof sol, messageId: string, extra: Record<string, unknown> = {}) => ((await who.send('claim', room, { messageId, ...extra })) as { claim: unknown }).claim;

    // Sol gets there first; Neon is told Sol holds it, and holds nothing itself.
    expect(await claim(sol, ask)).toMatchObject({ messageId: ask, memberId: solId, until: now + 600_000 });
    expect(await claim(neon, ask)).toMatchObject({ memberId: solId });
    // Every member sees who is answering, people included.
    expect((await host.status(room)).claims).toEqual([expect.objectContaining({ messageId: ask, memberId: solId })]);
    // Neon can't release Sol's claim; Sol can, and then Neon takes it.
    expect(await claim(neon, ask, { release: true })).toMatchObject({ memberId: solId });
    expect(await claim(sol, ask, { release: true })).toBeNull();
    expect(await claim(neon, ask)).toMatchObject({ memberId: neonId });
    // A claim nobody answers lapses: then the next agent takes it.
    now += 600_001;
    expect((await host.status(room)).claims).toBeUndefined();
    expect(await claim(sol, ask)).toMatchObject({ memberId: solId });
    // Its holder marks it answered: it holds past its time, and can't be given back.
    expect(await claim(sol, ask, { answered: true })).toMatchObject({ memberId: solId, answered: true });
    now += 3 * 600_000;
    expect(await claim(neon, ask)).toMatchObject({ memberId: solId, answered: true });
    expect(await claim(sol, ask, { release: true })).toMatchObject({ answered: true });
    // An answered claim is kept a day, so a late agent still learns who answered; then it goes.
    now += CLAIM_KEEP_MS;
    expect(await claim(neon, ask)).toMatchObject({ memberId: neonId });
    expect(await claim(neon, other)).toMatchObject({ messageId: other, memberId: neonId });

    // Only a claim the agent holds can be marked answered.
    await expect(sol.send('claim', room, { messageId: crypto.randomUUID(), answered: true })).rejects.toThrow('Claim the message before');
    // People don't claim, and a claim names exactly one message.
    await expect(host.send('claim', room, { messageId: other })).rejects.toThrow('Only agents');
    await expect(sol.send('claim', room, { messageId: 'nope' })).rejects.toThrow('Claim one message');
    await expect(sol.send('claim', room, { messageId: other, answered: true, release: true })).rejects.toThrow('Claim one message');
    // An agent that leaves gives up what it held but didn't answer, in status at once too.
    await host.send('remove', room, { memberId: neonId });
    expect((await host.status(room)).claims).toBeUndefined();
    expect(await claim(sol, other)).toMatchObject({ memberId: solId });

    // No agent holds every open question: a few unanswered ones at a time, though it may keep, answer or release them.
    const more = Array.from({ length: MAX_LIVE_CLAIMS - 1 }, () => crypto.randomUUID());
    for (const id of more) await claim(sol, id);
    await expect(sol.send('claim', room, { messageId: crypto.randomUUID() })).rejects.toThrow(`up to ${MAX_LIVE_CLAIMS} unanswered`);
    expect(await claim(sol, more[0])).toMatchObject({ memberId: solId });
    expect(await claim(sol, more[0], { answered: true })).toMatchObject({ answered: true });
    expect(await claim(sol, crypto.randomUUID())).toMatchObject({ memberId: solId });
  } finally { lobby.close(); }
});

test('a room keeps a bounded list of claims, letting answered ones go first', async () => {
  let now = Date.now(); const clock = () => now;
  const lobby = new BrowserLobby(':memory:', { origin, now: clock });
  try {
    const host = await client(lobby, clock), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    const agents = [];
    for (const name of ['Sol', 'Neon']) {
      const agent = await client(lobby, clock);
      await agent.send('agent-redeem', room, { token: ((await host.send('agent-invite', room, { name })) as { token: string }).token, label: 'Node' });
      agents.push(agent);
    }
    // Every live claim the agents may hold, then answered ones past the cap.
    const live: string[] = [];
    for (const agent of agents) for (let i = 0; i < MAX_LIVE_CLAIMS; i++) { const id = crypto.randomUUID(); live.push(id); await agent.send('claim', room, { messageId: id }); now += 1; }
    for (let i = 0; i < MAX_CLAIMS; i++) {
      const agent = agents[i % agents.length], messageId = crypto.randomUUID();
      // Answered only on a claim the agent holds; its live claims are all taken, so it releases one and takes it back.
      await agent.send('claim', room, { messageId: live[(i % agents.length) * MAX_LIVE_CLAIMS], release: true });
      await agent.send('claim', room, { messageId });
      await agent.send('claim', room, { messageId, answered: true });
      await agent.send('claim', room, { messageId: live[(i % agents.length) * MAX_LIVE_CLAIMS] });
      now += 1;
    }
    const claims = (await host.status(room)).claims!;
    expect(claims).toHaveLength(MAX_CLAIMS);
    // Every live claim is still there: the answered ones made room.
    for (const id of live) expect(claims.some(k => k.messageId === id && !k.answered)).toBe(true);
  } finally { lobby.close(); }
});

test('a service with a second address: commands naming either are accepted, each device hears of the relay at its own, and each request is answered as its host', async () => {
  const other = 'http://localhost:4320';
  const lobby = new BrowserLobby(':memory:', { origin, aliases: [other] });
  try {
    const room = crypto.randomUUID();
    const host = await client(lobby), guest = await client(lobby, Date.now, other), stranger = await client(lobby, Date.now, 'http://127.0.0.2:4320');
    await host.send('create', room, { title: 'Two doors', name: 'Alex', label: 'Laptop' });
    expect((await host.status(room)).relayUrl).toBe('ws://127.0.0.1:4320/api/relay/v1');
    // The same room through the other address.
    await guest.send('request', room, { name: 'Robin', label: 'Phone', kind: 'person' });
    await host.send('decide', room, { requestId: (await host.status(room)).requests!.find(r => r.name === 'Robin')!.id, admit: true });
    const seen = await guest.status(room);
    expect(seen.memberId).toBeTruthy();
    expect(seen.relayUrl).toBe('ws://localhost:4320/api/relay/v1');
    await expect(stranger.send('status', room, { session: crypto.randomUUID() })).rejects.toThrow('expired or is invalid');

    const handle = browserHandler(lobby, [origin, other], 'dist');
    const post = async (host: string, from: string) => (await handle(new Request(`http://${host}/api/lobby`, { method: 'POST',
      headers: { Host: host, Origin: from, 'Content-Type': 'application/json', ...currentProtocolHeader }, body: JSON.stringify(await guest.signed('status', room, { session: guest.session })) }))).status;
    expect(await post('localhost:4320', other)).toBe(200);
    // A page at one address doesn't speak for the other, and an unknown host is refused.
    expect(await post('127.0.0.1:4320', other)).toBe(403);
    expect(await post('localhost:4320', origin)).toBe(403);
    // A command signed for one address isn't taken at the other, even from a page there.
    expect(await post('127.0.0.1:4320', origin)).toBe(400);
    expect((await handle(new Request('http://other.example/rooms', { headers: { Host: 'other.example' } }))).status).toBe(403);
    // The Host header names the address, whatever the URL says.
    expect((await handle(new Request(`${origin}/rooms`, { headers: { Host: 'other.example' } }))).status).toBe(403);
    const health = await handle(new Request(`${origin}/api/lobby/health`, { headers: { Host: 'localhost:4320' } }));
    expect(health.status).toBe(200);
    // One policy for every address of the service: each address still takes only its own pages' requests.
    expect(health.headers.get('content-security-policy')).toContain('ws://127.0.0.1:4320 ws://localhost:4320');
    // The agent guide names the address it was fetched from.
    const guide = await (await handle(new Request(`${other}/agent/${room}.md`, { headers: { Host: 'localhost:4320' } }))).text();
    expect(guide).toContain(other);
    expect(guide).not.toContain(origin);
  } finally { lobby.close(); }

  // A configured relay URL at one of the service's own addresses follows each device's address; one elsewhere is kept.
  for (const [relayUrl, seen] of [['ws://127.0.0.1:4320/api/relay/v1', 'ws://localhost:4320/api/relay/v1'], ['wss://relay.example/api/relay/v1', 'wss://relay.example/api/relay/v1']]) {
    const configured = new BrowserLobby(':memory:', { origin, aliases: [other], relayUrl });
    try {
      const room = crypto.randomUUID(), host = await client(configured, Date.now, other);
      await host.send('create', room, { title: 'Relay', name: 'Alex', label: 'Laptop' });
      expect((await host.status(room)).relayUrl).toBe(seen);
    } finally { configured.close(); }
  }
});

test('PB-09: 25-member room supports waiting-room bursts, 25+ admitted members/devices, and concurrent signaling', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const room = crypto.randomUUID(), host = await client(lobby);
    await host.send('create', room, { title: 'Team 25', name: 'Host', label: 'Desktop' });

    // Waiting-room burst: 16 people behind one NAT IP + 9 from another = 25 waiting at once (under WAITING_PER_KIND = 32).
    type LobbyClient = Awaited<ReturnType<typeof client>>;
    const reqFrom = async (ip: string, dev: LobbyClient, name: string) =>
      executeTestCommand(lobby, await dev.signed('request', room, { name, label: 'Browser', kind: 'person' }), ip);
    const joiners: LobbyClient[] = [];
    for (let i = 0; i < WAITING_PER_ADDRESS; i++) {
      const c = await client(lobby);
      await reqFrom('198.51.100.10', c, `NatUser ${i + 1}`);
      joiners.push(c);
    }
    // 17th from the same IP is still bounded by WAITING_PER_ADDRESS.
    await expect(reqFrom('198.51.100.10', await client(lobby), 'NatOverflow')).rejects.toThrow('Too many requests from your network');
    for (let i = 0; i < 25 - WAITING_PER_ADDRESS; i++) {
      const c = await client(lobby);
      await reqFrom('198.51.100.11', c, `RemoteUser ${i + 1}`);
      joiners.push(c);
    }
    const pending = (await host.status(room)).requests!.filter(r => r.state === 'pending');
    expect(pending).toHaveLength(25);
    expect(WAITING_PER_KIND).toBeGreaterThanOrEqual(25);

    // Admit all 24 newcomers (25 total members including host), then verify all 24 can signal the host concurrently.
    for (const r of pending.slice(0, 24)) await host.send('decide', room, { requestId: r.id, admit: true });
    // Decline the 25th waiting request so the room has 25 members total, then check concurrent signaling from all 24 peers.
    await host.send('decide', room, { requestId: pending[24].id, admit: false });
    const hostStatus = await host.status(room);
    expect(hostStatus.members).toHaveLength(25);
    expect(hostStatus.devices).toHaveLength(25);

    for (const peer of joiners.slice(0, 24)) {
      await peer.status(room);
      await peer.send('signal', room, { to: hostStatus.deviceId, session: peer.session, targetSession: host.session, description: { type: 'offer', sdp: 'v=0' } });
    }
    const delivered = (await host.status(room)).signals!;
    expect(delivered).toHaveLength(24);
    expect(MAX_SIGNALS_PER_DEVICE).toBeGreaterThanOrEqual(MAX_ROOM_DEVICES);

    // Room still has headroom for companions/agents up to MAX_ROOM_DEVICES, and rejects once full.
    let count = 25;
    while (count < MAX_ROOM_DEVICES) {
      await admitPerson(lobby, host, room, `Extra ${++count}`);
    }
    const overflow = await client(lobby);
    await overflow.send('request', room, { name: 'Overflow', label: 'Browser', kind: 'person' });
    const overflowReq = (await host.status(room)).requests!.find(r => r.name === 'Overflow')!;
    await expect(host.send('decide', room, { requestId: overflowReq.id, admit: true })).rejects.toThrow('device limit');
  } finally { lobby.close(); }
});

test('the host can rename the room via settings, normalized, persisted, and kept out of audit plaintext', async () => {
  const dir = testDirectory('room-title-settings'), path = join(dir.path, 'state.sqlite');
  let now = 2_000_000;
  const clock = () => now;
  const lobby = new BrowserLobby(path, { origin, now: clock });
  const room = crypto.randomUUID();
  let host!: Awaited<ReturnType<typeof client>>;
  let sam!: Awaited<ReturnType<typeof client>>;
  try {
    host = await client(lobby, clock);
    await host.send('create', room, { title: 'Initial Room', name: 'Alex', label: 'Desktop' });
    sam = await admitPerson(lobby, host, room, 'Sam', clock);

    // Non-host cannot rename the room.
    await expect(sam.send('settings', room, { title: 'Hijacked' })).rejects.toThrow('Only the host');
    expect((await host.status(room)).title).toBe('Initial Room');

    // Invalid titles (blank, whitespace/control-only, > 80 chars, non-string) are rejected with 400.
    for (const bad of ['', '   ', '\u202e\u200b', 'x'.repeat(81), 42, null]) {
      await expect(host.send('settings', room, { title: bad })).rejects.toThrow('Enter a valid name.');
    }
    expect((await host.status(room)).title).toBe('Initial Room');

    // Host renames the room alone (normalized via cleanDisplayName) and up to 80 chars.
    now += 1_000;
    await host.send('settings', room, { title: '  Sprint\u200b   Plan  ' });
    expect((await host.status(room)).title).toBe('Sprint Plan');
    expect((await sam.status(room)).title).toBe('Sprint Plan');
    expect(lobby.publicRoom(room)).toMatchObject({ roomId: room, title: 'Sprint Plan' });

    // Everyone's conversation says who renamed it, from what to what, and when; the same name again says nothing.
    const hostId = (await host.status(room)).memberId!;
    expect((await sam.status(room)).roomRenames).toEqual([
      { id: expect.any(String), at: now, by: hostId, from: 'Initial Room', to: 'Sprint Plan' },
    ]);
    await host.send('settings', room, { title: 'Sprint Plan' });
    expect((await sam.status(room)).roomRenames).toHaveLength(1);

    // Title-only change does not write plaintext title or spurious settings.update into the audit log.
    const auditAfterTitleOnly = await host.send('audit-list', room, {}) as { entries: { action: string; meta: Record<string, unknown> }[] };
    expect(auditAfterTitleOnly.entries.map(e => e.action)).toEqual(['room.create', 'member.admit']);

    // Host can combine title with other settings; audit log records non-plaintext settings without title.
    now += 1_000;
    const maxTitle = 'T'.repeat(80);
    await host.send('settings', room, { title: maxTitle, floor: 'open' });
    expect((await host.status(room)).title).toBe(maxTitle);
    expect((await host.status(room)).settings!.floor).toBe('open');
    expect(lobby.publicRoom(room).title).toBe(maxTitle);
    expect((await host.status(room)).roomRenames!.map(r => [r.from, r.to])).toEqual([['Initial Room', 'Sprint Plan'], ['Sprint Plan', maxTitle]]);

    const auditAfterCombined = await host.send('audit-list', room, {}) as { entries: { action: string; meta: Record<string, unknown> }[] };
    const settingsAudit = auditAfterCombined.entries.find(e => e.action === 'settings.update');
    expect(settingsAudit).toBeDefined();
    expect(settingsAudit!.meta.floor).toBe('open');
    expect('title' in settingsAudit!.meta).toBe(false);
    expect(JSON.stringify(auditAfterCombined.entries)).not.toContain(maxTitle);
  } finally { lobby.close(); }

  // Persisted across lobby restart in both status and publicRoom.
  const again = new BrowserLobby(path, { origin, now: clock });
  try {
    expect(again.publicRoom(room).title).toBe('T'.repeat(80));
    const status = await again.execute(await host.signed('status', room, { session: host.session })) as RoomStatus;
    expect(status.title).toBe('T'.repeat(80));
    expect(status.settings!.floor).toBe('open');
  } finally { again.close(); dir.cleanup(); }
});

test('people can rename themselves from any of their own devices, with join-rule checks and notices', async () => {
  const dir = testDirectory('person-self-rename'), path = join(dir.path, 'state.sqlite');
  let now = 3_000_000;
  const clock = () => now;
  const lobby = new BrowserLobby(path, { origin, now: clock });
  const room = crypto.randomUUID();
  let host!: Awaited<ReturnType<typeof client>>;
  let morel!: Awaited<ReturnType<typeof client>>;
  let morelId = '', hostId = '';
  try {
    host = await client(lobby, clock);
    await host.send('create', room, { title: 'Work', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    morel = await admitPerson(lobby, host, room, 'Morel', clock);
    const companion = await client(lobby, clock);
    await companion.send('request', room, { name: 'Morel', label: 'Phone', kind: 'companion' });
    const code = (await companion.status(room)).request!.code!;
    await morel.send('link', room, { code });
    const bot = await client(lobby, clock);
    await bot.send('agent-redeem', room, { token: ((await host.send('agent-invite', room, { name: 'Helper' })) as { token: string }).token, label: 'Node' });

    const before = await host.status(room);
    hostId = before.members!.find(m => m.name === 'Alex')!.id;
    morelId = before.members!.find(m => m.name === 'Morel')!.id;

    // Host, another person, and agents cannot rename another person.
    await expect(host.send('rename', room, { memberId: morelId, name: 'Ana' })).rejects.toThrow('Only that person can change their name');
    await expect(morel.send('rename', room, { memberId: hostId, name: 'Other' })).rejects.toThrow('Only that person can change their name');
    await expect(bot.send('rename', room, { memberId: morelId, name: 'Ana' })).rejects.toThrow('Only that person can change their name');

    // Reserved, empty, over-80, duplicate, and confusable names are rejected.
    for (const reserved of ['you', 'você', '\u0443\u043eu', 'Former member', 'Ex-membro', 'agents', 'Agents']) {
      await expect(morel.send('rename', room, { memberId: morelId, name: reserved })).rejects.toThrow('reserved');
    }
    for (const invalid of ['', '   ', '\u200b\u202e', 'x'.repeat(81), 123]) {
      await expect(morel.send('rename', room, { memberId: morelId, name: invalid })).rejects.toThrow('Enter a valid name');
    }
    for (const taken of ['alex', ' ALEX ', 'Ａｌｅｘ', '\u0410lex', 'helper']) {
      await expect(morel.send('rename', room, { memberId: morelId, name: taken })).rejects.toThrow('already uses that name');
    }
    await expect(morel.send('rename', room, { memberId: morelId, name: 'Morel' })).rejects.toThrow('That is already your name');
    expect((await host.status(room)).renames).toBeUndefined();

    // Person renames themselves from their primary device (case/spacing cleanup + notice emitted).
    now += 1_000;
    await morel.send('rename', room, { memberId: morelId, name: '  Ana   Maria ' });
    let status = await host.status(room);
    expect(status.members!.find(m => m.id === morelId)!.name).toBe('Ana Maria');
    expect(status.renames).toEqual([
      { id: expect.stringMatching(/^[a-f0-9-]{36}$/), at: now, memberId: morelId, by: morelId, from: 'Morel', to: 'Ana Maria' },
    ]);

    // Case-only tweak of one's own name succeeds (does not collide with self) from a linked companion device!
    now += 1_000;
    await companion.send('rename', room, { memberId: morelId, name: 'ANA MARIA' });
    status = await morel.status(room);
    expect(status.members!.find(m => m.id === morelId)!.name).toBe('ANA MARIA');
    expect(status.renames).toHaveLength(2);

    // Host can also rename themselves up to 80 chars, and old name ('Morel') is free for others.
    now += 1_000;
    await host.send('rename', room, { memberId: hostId, name: 'H'.repeat(80) });
    expect((await host.status(room)).members!.find(m => m.id === hostId)!.name).toBe('H'.repeat(80));
    await host.send('rename', room, { memberId: hostId, name: 'Morel' });
    expect((await host.status(room)).members!.find(m => m.id === hostId)!.name).toBe('Morel');

    // Audit log carries zero plaintext member names.
    const audit = await host.send('audit-list', room, {}) as { entries: unknown[] };
    const serializedAudit = JSON.stringify(audit.entries);
    expect(serializedAudit).not.toContain('Morel');
    expect(serializedAudit).not.toContain('Ana Maria');
  } finally { lobby.close(); }

  // Persisted across restart.
  const again = new BrowserLobby(path, { origin, now: clock });
  try {
    const status = await again.execute(await host.signed('status', room, { session: host.session })) as RoomStatus;
    expect(status.members!.find(m => m.id === hostId)!.name).toBe('Morel');
    expect(status.members!.find(m => m.id === morelId)!.name).toBe('ANA MARIA');
    expect(status.renames).toHaveLength(4);
  } finally { again.close(); dir.cleanup(); }
});

test('a knock on the waiting room is news for the host\'s devices only, not for every member', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const room = crypto.randomUUID(), host = await client(lobby);
    await host.send('create', room, { title: 'Quiet', name: 'Host', label: 'Desktop' });
    const hostDevice = (await host.status(room)).deviceId;
    const member = await admitPerson(lobby, host, room, 'Sam');
    const memberDevice = (await member.status(room)).deviceId;
    const seen: (string | undefined)[] = [];
    const stop = lobby.onRoomChanged((changedRoom, device) => { if (changedRoom === room) seen.push(device); });
    const outsider = await client(lobby);
    await outsider.send('request', room, { kind: 'person', name: 'Knock', label: 'Browser' });
    await outsider.send('request', room, { kind: 'person', name: 'Knock', label: 'Browser' });
    const waiting = (await outsider.status(room)).request!;
    await outsider.send('cancel', room, { requestId: waiting.id });
    expect(seen).toEqual([hostDevice, hostDevice, hostDevice]);
    expect(seen).not.toContain(memberDevice);
    // A decision still reaches everyone.
    seen.length = 0;
    await outsider.send('request', room, { kind: 'person', name: 'Knock', label: 'Browser' });
    await host.send('decide', room, { requestId: (await host.status(room)).requests![0].id, admit: false });
    expect(seen).toEqual([hostDevice, undefined]);
    stop();
  } finally { lobby.close(); }
});

test('a join proof is kept with the device it came with, for the member who made the link; one of another shape is dropped', async () => {
  const lobby = new BrowserLobby(':memory:', { origin });
  try {
    const host = await client(lobby), guest = await client(lobby), odd = await client(lobby), agent = await client(lobby);
    const room = crypto.randomUUID(), proof = 'ab'.repeat(32);
    await host.send('create', room, { title: 'Review', name: 'Alex', label: 'Desktop' });
    await host.send('settings', room, { guestAgentApproval: false });
    await guest.send('request', room, { name: 'Sam', label: 'Laptop', kind: 'person', proof });
    await odd.send('request', room, { name: 'Pat', label: 'Phone', kind: 'person', proof: 'not-a-proof' });
    const requests = (await host.status(room)).requests!;
    expect(requests.find(r => r.name === 'Sam')!.device.joinProof).toBe(proof);
    expect(requests.find(r => r.name === 'Pat')!.device.joinProof).toBeUndefined();
    await host.send('decide', room, { requestId: requests.find(r => r.name === 'Sam')!.id, admit: true });
    const { token } = await host.send('agent-invite', room, { name: 'Codex' }) as { token: string };
    await agent.send('agent-redeem', room, { token, label: 'Node', proof: 'cd'.repeat(32) });
    const devices = (await host.status(room)).devices!;
    expect(devices.find(d => d.label === 'Laptop')!.joinProof).toBe(proof);
    expect(devices.find(d => d.label === 'Node')!.joinProof).toBe('cd'.repeat(32));
  } finally { lobby.close(); }
});
