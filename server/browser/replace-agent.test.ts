import { expect, test } from 'bun:test';
import { signerOf, verify, type RoomAuditListResult, type RoomStatus } from '../../src/browser/protocol';
import { BrowserLobby } from './lobby';
import { admitPerson, client, testOrigin as origin, type TestClient } from './test-client';

/**
 * "Replace agent" (docs/browser-rooms.md): the agent's operator makes a one-time link that hands the agent's place in
 * the room to another agent app. The member stays; the device behind it changes, and the old one leaves at that moment.
 */

async function roomWithAgent(options: { guestOperator?: boolean } = {}) {
  let now = Date.now();
  const clock = () => now;
  const lobby = new BrowserLobby(':memory:', { origin, now: clock });
  const host = await client(lobby, clock), room = crypto.randomUUID();
  await host.send('create', room, { title: 'Deploys', name: 'Ana', label: 'Desktop' });
  const sam = await admitPerson(lobby, host, room, 'Sam', clock);
  const operator = options.guestOperator ? sam : host;
  const { token } = await operator.send('agent-invite', room, { name: 'Deploy Coordinator' }) as { token: string };
  const old = await client(lobby, clock);
  await old.send('agent-redeem', room, { token, label: 'Agent on build-01' });
  if (options.guestOperator) {
    const request = (await host.status(room)).requests!.find(r => r.kind === 'agent')!;
    await host.send('decide', room, { requestId: request.id, admit: true });
  }
  const before = await old.status(room);
  const seat = before.members!.find(m => m.id === before.memberId)!;
  return { lobby, host, sam, operator, old, room, seat, oldDevice: before.deviceId, clock, advance: (ms: number) => { now += ms; } };
}

const replaceLink = async (who: TestClient, room: string, memberId: string) =>
  (await who.send('agent-invite', room, { replaceMemberId: memberId }) as { token: string }).token;

test('only the person who operates an agent makes its replacement link', async () => {
  const { lobby, host, sam, old, room, seat } = await roomWithAgent({ guestOperator: true });
  try {
    // The host may remove an agent someone else operates, but not bring another agent app in under that person's name.
    await expect(host.send('agent-invite', room, { replaceMemberId: seat.id })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Only the person who connected this agent') });
    // The agent itself, and anyone not in the room, are refused like any agent link.
    await expect(old.send('agent-invite', room, { replaceMemberId: seat.id })).rejects.toThrow('Only people');
    await expect((await client(lobby)).send('agent-invite', room, { replaceMemberId: seat.id })).rejects.toThrow('Only people');
    // Only an agent that is here can be replaced, never a person.
    await expect(sam.send('agent-invite', room, { replaceMemberId: crypto.randomUUID() })).rejects.toMatchObject({ status: 404 });
    await expect(sam.send('agent-invite', room, { replaceMemberId: (await host.status(room)).memberId })).rejects.toMatchObject({ status: 404 });
    await expect(sam.send('agent-invite', room, { replaceMemberId: 'not-a-member' })).rejects.toThrow('Choose the agent to replace');

    const token = await replaceLink(sam, room, seat.id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Listed to its operator only, under the agent's name, and it reserves no name: the agent keeps its own.
    expect((await sam.status(room)).agentInvites).toEqual([{ name: 'Deploy Coordinator', expiresAt: expect.any(Number), replaceMemberId: seat.id }]);
    expect((await host.status(room)).agentInvites).toBeUndefined();
    // A new link for the same agent ends the last one: one open replacement per agent.
    const second = await replaceLink(sam, room, seat.id);
    expect((await sam.status(room)).agentInvites).toHaveLength(1);
    await expect((await client(lobby)).send('agent-redeem', room, { token, label: 'Other' })).rejects.toMatchObject({ status: 410 });
    expect(second).not.toBe(token);
    // The ordinary link for a new agent still refuses the name: the agent being replaced holds it.
    await expect(sam.send('agent-invite', room, { name: 'deploy coordinator' })).rejects.toThrow('already uses that name');
  } finally { lobby.close(); }
});

test('the new agent app takes the place in one step: same member, new device, the old one gone and still verifiable', async () => {
  const { lobby, host, operator, old, room, seat, oldDevice, clock, advance } = await roomWithAgent();
  try {
    const removed: string[] = [];
    lobby.onDeviceRemoved((_, deviceId) => removed.push(deviceId));
    // The old agent app reported what it runs on, registered for wakes and held a claim on a message it was answering.
    await old.send('profile', room, { harness: 'Claude Code', model: 'claude-opus' });
    lobby.setDeviceWakeable(room, oldDevice, true);
    const asked = crypto.randomUUID();
    await old.send('claim', room, { messageId: asked });
    advance(1_000);
    const token = await replaceLink(operator, room, seat.id);
    const fresh = await client(lobby, clock);
    expect(await fresh.send('agent-redeem', room, { token, label: 'Agent on build-02' })).toEqual({ roomId: room });

    const after = await host.status(room);
    // The place is the same member: id, name, operator, joinedAt. Tasks, mentions and history follow the member id.
    expect(after.members!.find(m => m.id === seat.id)).toMatchObject({ id: seat.id, name: 'Deploy Coordinator', role: 'agent', operatorId: seat.operatorId, joinedAt: seat.joinedAt });
    // Nothing of the old agent app's comes along: its runtime settings are cleared for the new one to report.
    const member = after.members!.find(m => m.id === seat.id)!;
    expect(member.harness).toBeUndefined();
    expect(member.model).toBeUndefined();
    // One device behind the place now, the new one, with no wake registration of the old one's.
    const seatDevices = after.devices!.filter(d => d.memberId === seat.id);
    expect(seatDevices.map(d => d.id)).toEqual([(await fresh.status(room)).deviceId]);
    expect(seatDevices[0].wakeable).toBeUndefined();
    expect(lobby.isWakeableDevice(room, oldDevice)).toBe(false);
    expect(lobby.isAdmittedDevice(room, oldDevice)).toBe(false);
    // The relay drops the old device's socket at once.
    expect(removed).toEqual([oldDevice]);

    // The old device left as a device that leaves from itself does: not revoked, so what it signed before still
    // verifies for anyone, and nothing it signs after the swap does.
    const former = after.formerDevices!.find(d => d.id === oldDevice)!;
    expect(former).toMatchObject({ memberId: seat.id, role: 'agent' });
    expect(former.revoked).toBeUndefined();
    expect(signerOf(after, oldDevice, former.retiredAt! - 1)).toMatchObject({ memberId: seat.id });
    expect(signerOf(after, oldDevice, former.retiredAt! + 1)).toBeUndefined();

    // The room shows the handoff: who, which place, when.
    expect(after.handoffs).toEqual([{ id: expect.any(String), at: former.retiredAt!, memberId: seat.id, by: seat.operatorId!, from: [oldDevice], to: seatDevices[0].id }]);

    // The new agent app sees itself as the agent, and the claim the place held is its own to answer.
    const mine = await fresh.status(room);
    expect(mine.memberId).toBe(seat.id);
    expect(mine.claims).toEqual([expect.objectContaining({ messageId: asked, memberId: seat.id })]);
    expect(await fresh.send('claim', room, { messageId: asked, answered: true })).toMatchObject({ claim: { memberId: seat.id, answered: true } });

    // The old agent app, recovering later, is no longer in the room: it is told its place went elsewhere, and every
    // command it tries is refused.
    const lost = await old.status(room);
    expect(lost.memberId).toBeUndefined();
    expect(lost.members).toBeUndefined();
    expect(lost.replaced).toEqual({ at: former.retiredAt! });
    await expect(old.send('claim', room, { messageId: crypto.randomUUID() })).rejects.toMatchObject({ status: 403 });
    await expect(old.send('profile', room, { harness: 'Claude Code' })).rejects.toMatchObject({ status: 403 });
    await expect(old.send('signal', room, {})).rejects.toMatchObject({ status: 403 });
    // Nor can it take the place back with the link already used.
    await expect(old.send('agent-redeem', room, { token, label: 'Agent on build-01' })).rejects.toMatchObject({ status: 410 });
  } finally { lobby.close(); }
});

test("the old device's earlier signed records keep verifying with the key the room still lists", async () => {
  const { lobby, host, operator, room, seat, oldDevice } = await roomWithAgent();
  try {
    const statusBefore = await host.status(room);
    const oldKey = statusBefore.devices!.find(d => d.id === oldDevice)!.publicKey;
    const token = await replaceLink(operator, room, seat.id);
    await (await client(lobby)).send('agent-redeem', room, { token, label: 'Agent on build-02' });
    const after = await host.status(room);
    // The key that verifies the old device's records is the one it had, kept under the same member.
    expect(after.formerDevices!.find(d => d.id === oldDevice)).toMatchObject({ publicKey: oldKey, memberId: seat.id });
  } finally { lobby.close(); }
});

test('a record the old device signed before the handoff verifies; one it signs after does not', async () => {
  let now = Date.now();
  const clock = () => now;
  const lobby = new BrowserLobby(':memory:', { origin, now: clock });
  try {
    const host = await client(lobby, clock), room = crypto.randomUUID();
    await host.send('create', room, { title: 'Deploys', name: 'Ana', label: 'Desktop' });
    // The old agent signs with the same key it joined with: the test client's command signatures are made with it, so
    // a signed command stands in for any record it signed.
    const old = await client(lobby, clock);
    const { token } = await host.send('agent-invite', room, { name: 'Deploy Coordinator' }) as { token: string };
    await old.send('agent-redeem', room, { token, label: 'Agent on build-01' });
    const seatId = (await old.status(room)).memberId!;
    const before = await old.signed('status', room, { note: 'task done' });
    now += 1_000;
    const link = (await host.send('agent-invite', room, { replaceMemberId: seatId }) as { token: string }).token;
    await (await client(lobby, clock)).send('agent-redeem', room, { token: link, label: 'Agent on build-02' });
    now += 1_000;
    const afterSigned = await old.signed('status', room, { note: 'task done again' });
    const status = await host.status(room);
    const oldId = (await old.status(room)).deviceId;
    const key = (at: number) => signerOf(status, oldId, at);
    expect(key(before.command.at)).toBeDefined();
    expect(await verify(key(before.command.at)!.publicKey, before.command, before.signature)).toBe(true);
    expect(key(before.command.at)!.memberId).toBe(seatId);
    // Signed after the handoff: no key in the room verifies it, so peers drop it.
    expect(key(afterSigned.command.at)).toBeUndefined();
  } finally { lobby.close(); }
});

test('cancelling the replacement link, or letting it expire, leaves the agent as it is', async () => {
  const { lobby, host, operator, old, room, seat, oldDevice, clock, advance } = await roomWithAgent();
  try {
    const token = await replaceLink(operator, room, seat.id);
    expect(await operator.send('agent-invite', room, { replaceMemberId: seat.id, cancel: true })).toEqual({ roomId: room, cancelled: true });
    expect(await operator.send('agent-invite', room, { replaceMemberId: seat.id, cancel: true })).toEqual({ roomId: room, cancelled: false });
    await expect(operator.send('agent-invite', room, { cancel: true })).rejects.toThrow('Cancel a replacement link');
    // Only the operator cancels, like only the operator makes it.
    await expect((await client(lobby)).send('agent-invite', room, { replaceMemberId: seat.id, cancel: true })).rejects.toThrow('Only people');
    const newcomer = await client(lobby);
    await expect(newcomer.send('agent-redeem', room, { token, label: 'Agent on build-02' })).rejects.toMatchObject({ status: 410 });
    expect((await operator.status(room)).agentInvites).toBeUndefined();

    const late = await replaceLink(operator, room, seat.id);
    advance(15 * 60_000 + 1);
    const stale = await client(lobby, clock);
    await expect(stale.send('agent-redeem', room, { token: late, label: 'Agent on build-02' })).rejects.toMatchObject({ status: 410 });

    const status = await host.status(room);
    expect(status.devices!.filter(d => d.memberId === seat.id).map(d => d.id)).toEqual([oldDevice]);
    expect(status.handoffs).toBeUndefined();
    expect((await old.status(room)).memberId).toBe(seat.id);
  } finally { lobby.close(); }
});

test("a guest's replacement waits for the host, and the agent keeps its place until the host admits it", async () => {
  const { lobby, host, sam, old, room, seat, oldDevice } = await roomWithAgent({ guestOperator: true });
  try {
    const token = await replaceLink(sam, room, seat.id);
    const fresh = await client(lobby);
    await fresh.send('agent-redeem', room, { token, label: 'Agent on build-02' });
    const waiting = await fresh.status(room);
    expect(waiting.memberId).toBeUndefined();
    expect(waiting.request).toMatchObject({ kind: 'agent', state: 'pending', name: 'Deploy Coordinator', replaceMemberId: seat.id });
    // Meanwhile the old agent app still holds the place.
    expect((await old.status(room)).memberId).toBe(seat.id);
    const request = (await host.status(room)).requests!.find(r => r.replaceMemberId === seat.id)!;
    // Declined: nothing changes for the agent.
    await host.send('decide', room, { requestId: request.id, admit: false });
    expect((await old.status(room)).memberId).toBe(seat.id);

    const again = await replaceLink(sam, room, seat.id);
    const second = await client(lobby);
    await second.send('agent-redeem', room, { token: again, label: 'Agent on build-03' });
    const next = (await host.status(room)).requests!.find(r => r.replaceMemberId === seat.id)!;
    await host.send('decide', room, { requestId: next.id, admit: true });
    const after = await host.status(room);
    expect(after.devices!.filter(d => d.memberId === seat.id).map(d => d.id)).toEqual([(await second.status(room)).deviceId]);
    expect(after.members!.filter(m => m.role === 'agent')).toHaveLength(1);
    expect(after.handoffs).toEqual([expect.objectContaining({ memberId: seat.id, by: (await sam.status(room)).memberId, from: [oldDevice] })]);
    expect((await old.status(room)).replaced).toBeDefined();
    const audit = await host.send('audit-list', room, { limit: 200 }) as RoomAuditListResult;
    expect(audit.entries.at(-1)).toMatchObject({ action: 'member.admit', targetMemberId: seat.id, meta: { kind: 'agent', replaced: 1 } });
  } finally { lobby.close(); }
});

test('a handoff voids the replacement approvals and links issued before it: an older approval never moves the agent again', async () => {
  const { lobby, host, sam, old, room, seat } = await roomWithAgent({ guestOperator: true });
  try {
    // The agent holds a message it is answering: its work must stay with the place whatever the host clicks later.
    const asked = crypto.randomUUID();
    await old.send('claim', room, { messageId: asked });
    // Two replacement links, each used, both waiting for the host; and a third link still open.
    const first = await client(lobby);
    await first.send('agent-redeem', room, { token: await replaceLink(sam, room, seat.id), label: 'Agent on build-02' });
    const second = await client(lobby);
    await second.send('agent-redeem', room, { token: await replaceLink(sam, room, seat.id), label: 'Agent on build-03' });
    const open = await replaceLink(sam, room, seat.id);
    const [firstId, secondId] = [(await first.status(room)).deviceId, (await second.status(room)).deviceId];
    const waiting = (await host.status(room)).requests!.filter(r => r.replaceMemberId === seat.id);
    const stale = waiting.find(r => r.device.id === firstId)!, current = waiting.find(r => r.device.id === secondId)!;
    expect(stale && current).toBeTruthy();

    await host.send('decide', room, { requestId: current.id, admit: true });
    // The approval from before that handoff is void: it cannot hand the place on again, nor can the link minted then.
    await expect(host.send('decide', room, { requestId: stale.id, admit: true })).rejects.toMatchObject({ status: 409 });
    expect((await host.status(room)).requests ?? []).toEqual([]);
    expect((await sam.status(room)).agentInvites).toBeUndefined();
    await expect((await client(lobby)).send('agent-redeem', room, { token: open, label: 'Agent on build-04' })).rejects.toMatchObject({ status: 410 });

    const after = await host.status(room);
    expect(after.devices!.filter(d => d.memberId === seat.id).map(d => d.id)).toEqual([secondId]);
    expect(after.members!.find(m => m.id === seat.id)).toMatchObject({ id: seat.id, name: seat.name, operatorId: seat.operatorId, joinedAt: seat.joinedAt });
    expect(after.claims).toEqual([expect.objectContaining({ messageId: asked, memberId: seat.id })]);
    expect(after.handoffs).toHaveLength(1);
    expect((await first.status(room)).memberId).toBeUndefined();
    expect((await second.status(room)).memberId).toBe(seat.id);
  } finally { lobby.close(); }
});

test('a handoff by another route voids the approval still waiting', async () => {
  const { lobby, host, sam, room, seat } = await roomWithAgent({ guestOperator: true });
  try {
    const waiting = await client(lobby);
    await waiting.send('agent-redeem', room, { token: await replaceLink(sam, room, seat.id), label: 'Agent on build-02' });
    const stale = (await host.status(room)).requests!.find(r => r.replaceMemberId === seat.id)!;
    // The host stops approving guests' agents; the operator's next link hands the place on at once.
    await host.send('settings', room, { guestAgentApproval: false });
    const direct = await client(lobby);
    await direct.send('agent-redeem', room, { token: await replaceLink(sam, room, seat.id), label: 'Agent on build-03' });
    const directId = (await direct.status(room)).deviceId;
    expect((await direct.status(room)).memberId).toBe(seat.id);
    await expect(host.send('decide', room, { requestId: stale.id, admit: true })).rejects.toMatchObject({ status: 409 });
    expect((await host.status(room)).devices!.filter(d => d.memberId === seat.id).map(d => d.id)).toEqual([directId]);
  } finally { lobby.close(); }
});

test('cancelling withdraws a replacement already waiting for the host', async () => {
  const { lobby, host, sam, old, room, seat, oldDevice } = await roomWithAgent({ guestOperator: true });
  try {
    // The link leaked and someone used it: the operator cancels before the host decides.
    const intruder = await client(lobby);
    await intruder.send('agent-redeem', room, { token: await replaceLink(sam, room, seat.id), label: 'Agent on build-02' });
    const request = (await host.status(room)).requests!.find(r => r.replaceMemberId === seat.id)!;
    // The operator is told a replacement of their agent waits for the host (so they can still cancel it); nobody else is.
    expect((await sam.status(room)).replacementsWaiting).toEqual([{ replaceMemberId: seat.id, expiresAt: request.expiresAt }]);
    expect((await host.status(room)).replacementsWaiting).toBeUndefined();
    expect(await sam.send('agent-invite', room, { replaceMemberId: seat.id, cancel: true })).toEqual({ roomId: room, cancelled: true });
    expect((await sam.status(room)).replacementsWaiting).toBeUndefined();
    expect((await host.status(room)).requests ?? []).toEqual([]);
    await expect(host.send('decide', room, { requestId: request.id, admit: true })).rejects.toMatchObject({ status: 409 });
    expect((await host.status(room)).devices!.filter(d => d.memberId === seat.id).map(d => d.id)).toEqual([oldDevice]);
    expect((await old.status(room)).memberId).toBe(seat.id);
  } finally { lobby.close(); }
});

test('two agent apps racing with one replacement link: exactly one takes the place', async () => {
  const { lobby, host, operator, room, seat } = await roomWithAgent();
  try {
    const token = await replaceLink(operator, room, seat.id);
    const [a, b] = [await client(lobby), await client(lobby)];
    const results = await Promise.allSettled([a.send('agent-redeem', room, { token, label: 'A' }), b.send('agent-redeem', room, { token, label: 'B' })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 410 } });
    const status = await host.status(room);
    expect(status.devices!.filter(d => d.memberId === seat.id)).toHaveLength(1);
    expect(status.handoffs).toHaveLength(1);
  } finally { lobby.close(); }
});

test('the operator can still revoke the replaced device afterwards, as for any device that left', async () => {
  const { lobby, host, operator, room, seat, oldDevice } = await roomWithAgent();
  try {
    await (await client(lobby)).send('agent-redeem', room, { token: await replaceLink(operator, room, seat.id), label: 'Agent on build-02' });
    expect((await host.status(room)).formerDevices!.find(d => d.id === oldDevice)!.revoked).toBeUndefined();
    await operator.send('remove', room, { deviceId: oldDevice });
    expect((await host.status(room)).formerDevices!.find(d => d.id === oldDevice)!.revoked).toBe(true);
  } finally { lobby.close(); }
});

test('a replacement for an agent that left meanwhile is refused, and the link goes with it', async () => {
  const { lobby, host, sam, room, seat } = await roomWithAgent({ guestOperator: true });
  try {
    // Waiting for the host when the agent is removed: the request goes too.
    const token = await replaceLink(sam, room, seat.id);
    const fresh = await client(lobby);
    await fresh.send('agent-redeem', room, { token, label: 'Agent on build-02' });
    expect((await host.status(room)).requests!.some(r => r.replaceMemberId === seat.id)).toBe(true);
    await host.send('remove', room, { memberId: seat.id });
    expect((await host.status(room)).requests ?? []).toEqual([]);
    expect((await fresh.status(room)).memberId).toBeUndefined();
  } finally { lobby.close(); }
});

test('an unused replacement link goes when its agent is removed', async () => {
  const { lobby, host, operator, room, seat } = await roomWithAgent();
  try {
    const token = await replaceLink(operator, room, seat.id);
    await host.send('remove', room, { memberId: seat.id });
    expect((await host.status(room)).agentInvites).toBeUndefined();
    await expect((await client(lobby)).send('agent-redeem', room, { token, label: 'Agent on build-02' })).rejects.toMatchObject({ status: 410 });
    expect((await host.status(room)).members!.some(m => m.id === seat.id)).toBe(false);
  } finally { lobby.close(); }
});

test('a renamed agent is replaced under its new name, and the replacement link never blocks a name', async () => {
  const { lobby, host, operator, room, seat } = await roomWithAgent();
  try {
    const token = await replaceLink(operator, room, seat.id);
    await host.send('rename', room, { memberId: seat.id, name: 'Release Coordinator' });
    expect((await operator.status(room)).agentInvites).toEqual([expect.objectContaining({ name: 'Release Coordinator', replaceMemberId: seat.id })]);
    // The old name is free again for anyone, replacement link or not.
    const { token: other } = await operator.send('agent-invite', room, { name: 'Deploy Coordinator' }) as { token: string };
    expect(other).toBeDefined();
    const fresh = await client(lobby);
    await fresh.send('agent-redeem', room, { token, label: 'Agent on build-02' });
    const status: RoomStatus = await fresh.status(room);
    expect(status.members!.find(m => m.id === status.memberId)!.name).toBe('Release Coordinator');
    expect(status.memberId).toBe(seat.id);
  } finally { lobby.close(); }
});
