// R6: an agent's operator request is answered by its operator's devices as the roster lists them, never as the room
// service lists them. Over WebRTC the channel proves which device sent a packet, not which member it belongs to.
import { expect, test } from 'bun:test';
import { OperatorRequestStore, executeAcceptOperatorPacket, executeSendOperatorRequest, signOperatorResponse, type OperatorPeerContext } from './operator-requests';
import { base64, deviceId as deriveDeviceId, encode, verify, type RoomStatus } from './protocol';
import { DEVICE_CAPABILITY_LEVEL, type SignedRoster } from './relay-crypto';
import { TrustedDevices } from './roster-trust';

const ROOM = '00000000-0000-4000-8000-0000000000aa';
const AGENT_M = '00000000-0000-4000-8000-000000000010', OP_M = '00000000-0000-4000-8000-000000000020', X_M = '00000000-0000-4000-8000-000000000030';
const key = async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { publicKey, id: await deriveDeviceId(publicKey), signFn: async (v: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, encode(v))) };
};
const entry = (k: { id: string; publicKey: string }, memberId: string, role: 'human' | 'agent', operatorId?: string) =>
  ({ id: k.id, sign: k.publicKey, enc: 'e', encVersion: 1, encSig: 's', cap: { level: DEVICE_CAPABILITY_LEVEL, at: 1, sig: 'c' }, memberId, role, ...(operatorId ? { operatorId } : {}) });

async function room(withTrust: boolean) {
  const agentK = await key(), opK = await key(), xK = await key();
  const now = 1_700_000_000_000;
  // The verified roster: X's device belongs to member X, not the operator.
  const roster = { body: { host: opK.id, devices: [entry(agentK, AGENT_M, 'agent', OP_M), entry(opK, OP_M, 'human'), entry(xK, X_M, 'human')], removed: [] } } as unknown as SignedRoster;
  const lie = { value: false };
  const status = () => ({
    memberId: AGENT_M,
    members: [{ id: AGENT_M, role: 'agent', operatorId: OP_M }, { id: OP_M, role: 'human' }, { id: X_M, role: 'human' }],
    devices: [{ id: agentK.id, publicKey: agentK.publicKey, memberId: AGENT_M }, { id: opK.id, publicKey: opK.publicKey, memberId: OP_M },
      { id: xK.id, publicKey: xK.publicKey, memberId: lie.value ? OP_M : X_M }],
  }) as unknown as RoomStatus;
  const store = new OperatorRequestStore({ now: () => now });
  const sent: string[][] = [];
  const ctx: OperatorPeerContext = {
    roomId: ROOM, deviceId: agentK.id, now: () => now, status, verifiedRoster: () => roster, signFn: agentK.signFn,
    ...(withTrust ? { trust: () => new TrustedDevices(roster) } : {}),
    resolvePublicKey: async () => agentK.publicKey, verifyFn: verify, sendPacket: (_p, ids) => { sent.push([...ids]); return true; }, persist: async () => {}, notify: () => {},
  };
  const req = await executeSendOperatorRequest(ctx, store, { title: 'run rm -rf build', summary: 'dangerous', requestKind: 'approval' });
  const answer = (from: typeof xK) => signOperatorResponse({ kind: 'operator-response', roomId: ROOM, requestId: req.requestId, agentDeviceId: agentK.id, operatorId: OP_M,
    responderDeviceId: from.id, optionId: req.options[0]!.id, at: now + 1 }, from.signFn, from.publicKey);
  return { ctx, store, req, lie, opK, xK, answer, sent, status: () => store.get(req.requestId, now)?.status };
}

for (const withTrust of [false, true]) {
  const how = withTrust ? 'with the trusted set' : 'with the verified roster alone';
  test(`R6-O (${how}): a member who is not the operator answers the agent's request over WebRTC, the service listing its device under the operator: the request stays pending`, async () => {
    const r = await room(withTrust);
    // An honest service: X's answer over its channel (fromRelay false) is ignored.
    await executeAcceptOperatorPacket(r.ctx, r.store, r.xK.id, await r.answer(r.xK), false);
    expect(r.status()).toBe('pending');
    // The service lists X's device under the operator: still ignored, and the request never went to X.
    r.lie.value = true;
    await executeAcceptOperatorPacket(r.ctx, r.store, r.xK.id, await r.answer(r.xK), false);
    expect(r.status()).toBe('pending');
    await executeAcceptOperatorPacket(r.ctx, r.store, r.xK.id, await r.answer(r.xK), true);
    expect(r.status()).toBe('pending');
    expect(r.sent.flat()).not.toContain(r.xK.id);
  });

  test(`R6-O (${how}, honest): the operator's own device answers over WebRTC: the request is answered`, async () => {
    const r = await room(withTrust);
    r.lie.value = true;
    expect(r.sent).toEqual([[r.opK.id]]);
    await executeAcceptOperatorPacket(r.ctx, r.store, r.opK.id, await r.answer(r.opK), false);
    expect(r.status()).toBe('answered');
  });
}

// The rest of the room's decisions that rest on who a device or member is: with a roster, its word, never the service's.
import { foldDecisions } from './decisions';
import { AUDIENCE_AHEAD_MS, mayServeMessage } from './history-sync';
import { rosterServeRule } from './history-roster';
import { rosterMemberView } from './roster-trust';

test('with a roster, the host, this device\'s member and each member\'s role and operator are the roster\'s; a member no trusted device belongs to is unconfirmed', async () => {
  const hostK = await key(), agentK = await key(), xK = await key();
  const roster = { body: { host: hostK.id, devices: [entry(hostK, OP_M, 'human'), entry(agentK, AGENT_M, 'agent', OP_M), entry(xK, X_M, 'human')], removed: [] } } as unknown as SignedRoster;
  const ghost = '00000000-0000-4000-8000-000000000040';
  // The service: X is the host, this device belongs to X, the agent is X's and a person, and a ghost member is a person.
  const served = { memberId: X_M, ownerId: X_M, members: [{ id: OP_M, name: 'Op', role: 'agent' as const }, { id: AGENT_M, name: 'Bot', role: 'human' as const, operatorId: X_M }, { id: X_M, name: 'X', role: 'human' as const }, { id: ghost, name: 'Ghost', role: 'human' as const }] };
  const view = rosterMemberView(served, new TrustedDevices(roster), agentK.id);
  expect(view.ownerId).toBe(OP_M);
  expect(view.memberId).toBe(AGENT_M);
  expect(view.members!.find(m => m.id === OP_M)).toMatchObject({ role: 'human' });
  expect(view.members!.find(m => m.id === AGENT_M)).toMatchObject({ role: 'agent', operatorId: OP_M });
  expect(view.members!.find(m => m.id === ghost)).toMatchObject({ unconfirmed: true });
  // Without a roster, the service's word is all there is.
  expect(rosterMemberView(served, new TrustedDevices(undefined), agentK.id)).toEqual(served);

  // Decisions: the ghost neither counts as a person nor votes; the host who may close is the roster's host.
  const decision = { kind: 'decision', id: 'd1', roomId: ROOM, decisionId: 'x1', createdBy: AGENT_M, memberId: AGENT_M, deviceId: agentK.id, at: 1, revision: 1,
    question: 'q', context: '', mode: 'vote', options: [{ id: 'a', label: 'A', addedBy: AGENT_M }], askAgents: false, closesAt: null, state: 'open' };
  const vote = (memberId: string) => ({ kind: 'vote', id: `v-${memberId}`, roomId: ROOM, decisionId: 'x1', createdBy: AGENT_M, memberId, deviceId: 'd', at: 2, revision: 1, optionId: 'a', comment: '' });
  const [folded] = foldDecisions([decision, vote(ghost)] as never, { ownerId: view.ownerId, members: view.members! });
  expect(folded!.votes.find(v => v.memberId === ghost)?.counts).not.toBe(true);
});

test("with a verified roster, the service's backdated join time is not read; without a roster, an audience reaches no further than its message's time allows", async () => {
  const aK = await key(), bK = await key();
  const r2 = { body: { version: 2, at: 5_000, host: aK.id, devices: [entry(aK, OP_M, 'human'), entry(bK, X_M, 'human')], removed: [] } } as unknown as SignedRoster;
  // The service backdates X's join to before the message: the roster signs no time for X, so X is served nothing.
  const status = { members: [{ id: OP_M, name: 'Op', joinedAt: 0 }, { id: X_M, name: 'X', joinedAt: 10 }], devices: [{ id: bK.id, memberId: X_M }] } as unknown as RoomStatus;
  const msg = (at: number, audienceUntil?: number) => ({ packet: { body: { id: 'm', memberId: OP_M, deviceId: aK.id, at, text: 't', visibility: 'members', ...(audienceUntil !== undefined ? { audienceUntil } : {}) } }, receivedAt: at }) as never;
  expect(mayServeMessage(msg(500), bK.id, status, OP_M, r2, { rosterRule: rosterServeRule })).toBe(false);
  expect(mayServeMessage(msg(2_000), bK.id, status, OP_M, r2, { rosterRule: rosterServeRule })).toBe(false);
  // No roster: the service's word, but an `audienceUntil` set far past the message's own time reaches no further than
  // AUDIENCE_AHEAD_MS past it.
  expect(mayServeMessage(msg(500), bK.id, status, OP_M)).toBe(true);
  const late = { members: [{ id: OP_M, name: 'Op', joinedAt: 0 }, { id: X_M, name: 'X', joinedAt: 2_000 + AUDIENCE_AHEAD_MS + 1 }], devices: [{ id: bK.id, memberId: X_M }] } as unknown as RoomStatus;
  expect(mayServeMessage(msg(2_000, Number.MAX_SAFE_INTEGER), bK.id, late, OP_M)).toBe(false);
  expect(mayServeMessage(msg(2_000, 2_000 + AUDIENCE_AHEAD_MS), bK.id, { ...late, members: [{ id: OP_M, name: 'Op', joinedAt: 0 }, { id: X_M, name: 'X', joinedAt: 2_000 }] } as never, OP_M)).toBe(true);
});
