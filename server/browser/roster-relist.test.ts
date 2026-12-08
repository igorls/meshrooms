// A device the host removed and admits again, through the host bridge's roster building (buildNextHostRoster with
// stampAdmissions and nextMemberJoins), checked by verifyRoster and history serving (mayServeMessage, rosterServeRule):
// - it gets a fresh admission time after everything the roster carried, even with the host's clock behind, and its
//   departed member a new join without `left`, so a members-only message signed against the roster that had it removed
//   is not served to it;
// - removing it again gives a removal with a new `at`, which a key turn for the first removal does not cover;
// - admissionsPaused: a legacy anchor pauses, a timed and capable one does not, nor does no anchor.
import { expect, test } from 'bun:test';
import { base64, deviceId, encode, keyRotationDue, type RoomStatus } from '../../src/browser/protocol';
import { exportRawPublicKey, generateEncKeyPair, signEncBinding, type RosterEntry, type SignedRoster, type SignFn } from '../../src/browser/relay-crypto';
import { signDeviceCapability, verifyRoster } from '../../src/browser/roster-crypto';
import { mayServeMessage } from '../../src/browser/history-sync';
import { messageAudience, rosterServeRule } from '../../src/browser/history-roster';
import { admissionsPaused, buildNextHostRoster } from '../browser-agent';

async function makeDevice(memberId: string) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
  const signPub = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const enc = await generateEncKeyPair(false);
  const sign: SignFn = async value => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  return { id: await deviceId(signPub), signPub, sign, encPub: await exportRawPublicKey(enc.publicKey), memberId };
}
type Dev = Awaited<ReturnType<typeof makeDevice>>;
const recordOf = async (room: string, d: Dev) => ({ id: d.id, memberId: d.memberId, publicKey: d.signPub, label: 'device', admittedAt: 1, enc: d.encPub, encVersion: 1,
  encSig: await signEncBinding(d.sign, { room, deviceId: d.id, enc: d.encPub, encVersion: 1 }),
  cap: await signDeviceCapability(d.sign, { room, deviceId: d.id, enc: d.encPub, encVersion: 1, at: 1 }) });

test('a device removed and admitted again: a fresh time past the floor, a new join, nothing from while it was out, a second removal due for its own key turn; admissionsPaused', async () => {
  const room = crypto.randomUUID(), H = 'member-H', A = 'member-A', M = 'member-M';
  const host = await makeDevice(H), a = await makeDevice(A), d = await makeDevice(M);
  const [rh, ra, rd] = [await recordOf(room, host), await recordOf(room, a), await recordOf(room, d)];
  const status = (devices: unknown[], former: unknown[] = []) => ({ roomId: room, title: 'R', epoch: 'e', hostOnline: true, deviceId: host.id, memberId: H, ownerId: H,
    members: [{ id: H, name: 'H', role: 'human', joinedAt: 1 }, { id: A, name: 'A', role: 'human', joinedAt: 1 }, { id: M, name: 'M', role: 'human', joinedAt: 1 }],
    devices, formerDevices: former } as unknown as RoomStatus);
  const sign = (v: unknown) => host.sign(v);
  const T = Date.UTC(2026, 11, 6);
  const step = async (s: RoomStatus, cur: SignedRoster | undefined, now: number, certified: (x: { id: string }) => boolean = () => false, removals: { id: string; at: number }[] = []) => {
    const r = (await buildNextHostRoster(s, host.id, cur, sign, now, undefined, certified, undefined, removals as never))!;
    expect((await verifyRoster(r, { roomId: room, ...(cur ? { previous: cur } : {}) } as never)).ok).toBe(true);
    return r;
  };
  // v1: first roster, all three listed.
  const v1 = await step(status([rh, ra, rd]), undefined, T, () => true);
  // v2: the host removes D (M's only device): M departs.
  const v2 = await step(status([rh, ra], [{ id: d.id, memberId: M, publicKey: d.signPub }]), v1, T + 60_000, () => false, [{ id: d.id, at: T + 60_000 }]);
  const firstRemoval = v2.body.removed.find(r => r.id === d.id)!;
  expect(v1.body.devices.length).toBe(3);
  expect(firstRemoval.memberId).toBe(M);
  expect(v2.body.memberJoins!.find(j => j.id === M)!.left).toBeDefined();
  // A members-only message A writes against v2 (M not in the room).
  const msg = { packet: { body: { id: 'm1', visibility: 'members', memberId: A, deviceId: a.id, at: T + 70_000, ...messageAudience(status([rh, ra]), v2) } }, receivedAt: T + 70_001 } as never;
  // v3: the host admits D again (certified: its own decision on that key since the removal).
  const v3 = await step(status([rh, ra, rd]), v2, T + 30_000 /* clock behind */, x => x.id === d.id);
  const dAt = v3.body.devices.find(x => x.id === d.id)!.admittedAt!;
  const mJoin = v3.body.memberJoins!.find(j => j.id === M)!;
  const floor = Math.max(...v2.body.devices.map(x => x.admittedAt!), ...v2.body.memberJoins!.map(j => Math.max(j.at, j.left?.at ?? 0)));
  const served = mayServeMessage(msg, d.id, status([rh, ra, rd]), H, v3, { selfDeviceId: host.id, rosterRule: rosterServeRule });
  // v4: removed again: a removal with a new at.
  const v4 = await step(status([rh, ra], [{ id: d.id, memberId: M, publicKey: d.signPub }]), v3, T + 120_000, () => false, [{ id: d.id, at: T + 120_000 }]);
  const secondRemoval = v4.body.removed.find(r => r.id === d.id)!;
  const turned = new Set([`${d.id}|${firstRemoval.at}`]);
  const due = keyRotationDue(v4.body.removed, undefined, { hasRotatedRevoked: () => true, hasTurnedForRemoval: (id, at) => turned.has(`${id}|${at}`) });
  expect(dAt).toBeGreaterThan(floor);
  expect(mJoin.left).toBeUndefined();
  expect(mJoin.at).toBe(dAt);
  expect(served).toBe(false);
  expect(secondRemoval.at).not.toBe(firstRemoval.at);
  expect(due.revoked.length + due.retired.length).toBe(1);
  // admissionsPaused, the one rule.
  const legacy = { ...v1, body: { ...v1.body, devices: v1.body.devices.map(({ cap: _c, admittedAt: _a, ...e }) => e) } } as SignedRoster;
  expect([admissionsPaused(legacy), admissionsPaused(v4), admissionsPaused(undefined)]).toEqual([true, false, false]);
});
