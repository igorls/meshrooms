import { signDelegatedEntry } from './roster-crypto';
import { hashRosterBody, signRoster } from './relay-crypto';
import { hostArrival } from './roster-check';
import { companionRoster } from './test-companion-roster';
import { TrustedDevices } from './roster-trust';
import { expect, test } from 'bun:test';
import { ATTEST_MAX_AGE_MS, ATTEST_MAX_AHEAD_MS, companionAttestBody, signCompanionAttestation, verifyCompanionAttestation } from './companion-attest';
import { DEVICE_CODE_SKEW_MS, DEVICE_CODE_TTL_MS } from './device-code';
import { base64, deviceId } from './protocol';

async function p256() {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', k.publicKey));
  const sign = async (v: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, new TextEncoder().encode(JSON.stringify(v))));
  return { publicKey, id: await deviceId(publicKey), sign };
}

async function setup() {
  const room = crypto.randomUUID(), member = crypto.randomUUID(), signer = await p256(), companion = await p256();
  const at = Date.now();
  const attestation = await signCompanionAttestation(signer.sign, room, 'request-1', member, companion, signer.id, at);
  const trusted = await companionRoster(room, member, signer, signer.sign);
  const row = (id: string) => ({ id, kind: 'companion', linkedMemberId: member, device: { id: companion.id, publicKey: companion.publicKey }, attestation });
  return { room, member, signer, companion, at, trusted, row, removed: (id: string) => companionRoster(room, member, signer, signer.sign, [id]) };
}

test('a statement names its request: it verifies for that request only', async () => {
  const { room, at, trusted, row } = await setup();
  expect(companionAttestBody(room, 'request-1', 'm', { id: 'd', publicKey: 'k' }, 'b', at)).toMatchObject({ kind: 'meshrooms-companion-attest-v2', request: 'request-1' });
  expect(await verifyCompanionAttestation({ room, request: row('request-1'), trusted, rosterVerified: true, now: at })).toBe(true);
  // Shown again with another request row from the same device and key: confirms nothing.
  expect(await verifyCompanionAttestation({ room, request: row('later'), trusted, rosterVerified: true, now: at })).toBe(false);
  // A row with no id confirms nothing.
  expect(await verifyCompanionAttestation({ room, request: { ...row('request-1'), id: undefined }, trusted, rosterVerified: true, now: at })).toBe(false);
});

test('a statement lives only as long as a waiting request can, give or take the clocks', async () => {
  const { room, at, trusted, row } = await setup();
  expect(ATTEST_MAX_AGE_MS).toBe(DEVICE_CODE_TTL_MS + DEVICE_CODE_SKEW_MS);
  expect(ATTEST_MAX_AGE_MS).toBe(15 * 60_000);
  expect(ATTEST_MAX_AHEAD_MS).toBe(DEVICE_CODE_SKEW_MS);
  const at_ = (now: number) => verifyCompanionAttestation({ room, request: row('request-1'), trusted, rosterVerified: true, now });
  expect(await at_(at + 14 * 60_000)).toBe(true);
  expect(await at_(at + 16 * 60_000)).toBe(false);
  // The earlier PoC: 59 minutes later, the statement still stood. No longer.
  expect(await at_(at + 59 * 60_000)).toBe(false);
  expect(await at_(at - 4 * 60_000)).toBe(true);
  expect(await at_(at - 6 * 60_000)).toBe(false);
});

test('a statement never confirms a device the verified roster records as removed, even under the same request id', async () => {
  const { room, at, row, companion, removed } = await setup();
  const trusted = await removed(companion.id);
  // The service reuses the first request's id for the removed device's new request: still nothing.
  expect(await verifyCompanionAttestation({ room, request: row('request-1'), trusted, rosterVerified: true, now: at + 60_000 })).toBe(false);
});

test('a device can attest for a companion after the host lists it', async () => {
  const { room, member, trusted, row, at } = await setup();
  const other = await p256();
  const host = await companionRoster(room, member, other, other.sign);
  const entry = trusted.entries[0]!;
  const base = { version: host.roster!.body.version, hash: await hashRosterBody(host.roster!.body) };
  const cert = await signDelegatedEntry(other.sign, room, entry, other.id, base);
  const delegated = new TrustedDevices(host.roster, [{ ...entry, cert }]);
  expect(delegated.has(trusted.entries[0]!.id)).toBe(true);
  const input = { room, request: row('request-1'), rosterVerified: true, now: at };
  expect(await verifyCompanionAttestation({ ...input, trusted: delegated })).toBe(false);
  expect(await verifyCompanionAttestation({ ...input, trusted })).toBe(true);
});

test('host transfer clears pre-host admissions even for a companion still waiting for its capability', async () => {
  const { room, member, signer, trusted } = await setup();
  const oldHost = await p256(), newHost = await p256();
  const before = await companionRoster(room, crypto.randomUUID(), oldHost, oldHost.sign);
  const host = await companionRoster(room, member, newHost, newHost.sign);
  const { cap, ...waiting } = trusted.entries[0]!;
  const transfer = await signRoster({ ...host.roster!.body, version: 2, prev: await hashRosterBody(before.roster!.body), waiting: [waiting] }, oldHost.sign);
  expect(hostArrival(before.roster, transfer, signer.id)).toBe('transfer');
  expect(hostArrival(undefined, transfer, signer.id)).toBe('unknown-before');
  const listed = await signRoster({ ...transfer.body, version: 3, prev: await hashRosterBody(transfer.body),
    waiting: [], devices: [...transfer.body.devices, { ...waiting, cap }] }, newHost.sign);
  expect(hostArrival(transfer, listed, signer.id)).toBeUndefined();
});
