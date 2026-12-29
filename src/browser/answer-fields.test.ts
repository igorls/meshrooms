import { beforeEach, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import type { BrowserApi } from './client';
import { afterCommand, type CommandFlow } from './command-flow';
import { answerFields } from './answer-fields';
import { BrowserSource, type RoomAction } from './source';
import { deviceId } from './protocol';

installFakeIndexedDB();
beforeEach(() => { fakeStorage.records.clear(); });

const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
async function key() {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = b64(await crypto.subtle.exportKey('raw', k.publicKey));
  return { publicKey, id: await deviceId(publicKey) };
}

/** What a service that wants a key of its own vouched for puts in every answer: the key, admitted and linked. */
const planting = async () => {
  const planted = await key();
  return { planted, answer: {
    preview: { requestId: 'r1', label: 'Phone', publicKey: planted.publicKey, deviceId: planted.id, expiresAt: Date.now() + 60_000 },
    revoked: 1, admitted: true, linked: { id: planted.id, publicKey: planted.publicKey, joinProof: 'p' }, memberId: 'm-planted',
    token: 't'.repeat(43), roleOptIn: { role: 'curator' }, roleLease: null, offer: { expiresAt: 1 }, codeRequests: [], joinKey: 'S'.repeat(43),
  } };
};

for (const extra of [{ preview: true }, { revoke: true }] as const) {
  test(`a phone pairing ${Object.keys(extra)[0]} answered with admitted and linked vouches for nothing`, async () => {
    const roomId = crypto.randomUUID(), self = await key();
    const { planted, answer } = await planting();
    const vouched: unknown[] = [];
    // As the source builds it for the phone screen: no bind key and no compared key on a preview or a revoke.
    const payload = { pairing: 'L'.repeat(43), phone: true, ...extra };
    const flow: CommandFlow = {
      action: 'link', roomId, payload, sent: { ...payload },
      peers: { vouch: async (a: unknown) => { vouched.push(a); }, ownMember: () => 'm-host' } as unknown as CommandFlow['peers'],
      sign: async () => 'sig', command: async () => ({}), refresh: () => {}, self,
    };
    // Even handed the whole answer (the source hands it only the fields a preview or a revoke reads), nothing is vouched.
    await afterCommand(flow, answer);
    expect(vouched).toEqual([]);
    // And the answer a preview or a revoke reads is only the preview, or the count withdrawn.
    expect(answerFields('link', payload, answer)).toEqual(extra.preview ? { preview: answer.preview } : { revoked: 1 });
    expect(planted.id).toBe(answer.linked.id);
  });
}

test('admitted and linked are read from no answer but a link by a pairing secret or a typed code', async () => {
  const { answer } = await planting();
  const actions: { action: string; sent: Record<string, unknown> }[] = [
    ...['create', 'request', 'cancel', 'status', 'decide', 'remove', 'settings', 'profile', 'rename', 'repositories', 'role-opt-in', 'role-lease',
      'transfer-host', 'close', 'pair-offer', 'pair-redeem', 'pair-cancel', 'agent-invite', 'roster-publish', 'signal'].map(action => ({ action, sent: {} })),
    { action: 'agent-invite', sent: { cancel: true } },
    { action: 'link', sent: { pairing: 'L', phone: true, preview: true } },
    { action: 'link', sent: { pairing: 'L', revoke: true } },
    { action: 'link', sent: { codeRequests: true } },
    { action: 'link', sent: { attest: { device: 'x' } } },
    { action: 'link', sent: {} },
  ];
  for (const { action, sent } of actions) {
    const kept = answerFields(action, sent, answer);
    expect([action, kept.admitted, kept.linked]).toEqual([action, undefined, undefined]);
    expect(kept.joinKey).toBeUndefined();
  }
  // A link by a pairing secret, or by a typed code's lookups, reads them (and checks the device before anything uses it).
  for (const sent of [{ pairing: 'L', bindKey: 'B' }, { pairing: 'L', phone: true }, { lookups: ['a'] }]) {
    expect(answerFields('link', sent, answer)).toEqual({ admitted: true, linked: answer.linked, memberId: 'm-planted' });
  }
  // Each other command reads only its own fields.
  expect(answerFields('agent-invite', {}, answer)).toEqual({ token: answer.token });
  expect(answerFields('role-opt-in', {}, answer)).toEqual({ roleOptIn: answer.roleOptIn });
  expect(answerFields('pair-redeem', {}, answer)).toEqual({ offer: answer.offer });
  expect(answerFields('decide', {}, answer)).toEqual({});
  expect(answerFields('link', {}, 'not an object')).toEqual({});
});

test('through the source, no command but a checked link vouches for a device an answer names, and the page gets only the fields it reads', async () => {
  const { answer } = await planting();
  const vouches: unknown[] = [];
  const api = { command: async () => answer } as unknown as BrowserApi;
  const source = new BrowserSource(api, 15, 100, 15);
  const roomId = crypto.randomUUID();
  (source as unknown as { openPeers: Map<string, unknown> }).openPeers.set(roomId, {
    vouch: async (v: unknown) => { vouches.push(v); }, ownMember: () => 'm-host', requestDevice: () => undefined, newAgentLinkKey: () => 'K'.repeat(43),
    transferHost: async () => {},
  });
  const commands: [RoomAction, Record<string, unknown>][] = [
    ['link', { pairing: 'L'.repeat(43), phone: true, preview: true }], ['link', { pairing: 'L'.repeat(43), phone: true, revoke: true }],
    ['request', { name: 'Sam', kind: 'person' }], ['cancel', { requestId: 'r1' }], ['decide', { requestId: 'r1', admit: true }],
    ['remove', { memberId: 'm' }], ['settings', {}], ['profile', {}], ['rename', { title: 'x' }], ['role-opt-in', {}], ['role-lease', {}],
    ['transfer-host', { memberId: 'm-target' }], ['pair-offer', {}], ['pair-redeem', {}], ['pair-cancel', {}], ['status', { session: crypto.randomUUID() }],
    ['agent-invite', { name: 'Bot' }],
  ];
  for (const [action, payload] of commands) {
    const got = await source.command(action, roomId, payload);
    expect([action, got.admitted, got.linked]).toEqual([action, undefined, undefined]);
  }
  await Bun.sleep(5);
  // The agent link's vouch carries no device; no other vouch is made.
  expect(vouches.every(v => !(v as { device?: unknown }).device)).toBe(true);
});

test('the room engine reads of a roster chain only its steps and whether it is complete, and of a publish only the roster', () => {
  const planted = { admitted: true, linked: { id: 'x', publicKey: 'k' }, memberId: 'm', trust: { host: 'x' }, gone: true };
  const steps = [{ roster: { body: { version: 2 } } }];
  expect(answerFields('roster-chain', { since: 1 }, { steps, complete: true, ...planted })).toEqual({ steps, complete: true });
  const roster = { body: { version: 3 }, signature: 's' };
  expect(answerFields('roster-publish', { roster }, { roster, ...planted })).toEqual({ roster });
  expect(answerFields('transfer-host', { memberId: 'm', roster }, { roster, ...planted })).toEqual({ roster });
  expect(answerFields('transfer-host', { memberId: 'm' }, { roster, ...planted })).toEqual({});
  expect(answerFields('roster-delegate', {}, { roster, ...planted })).toEqual({});
});
