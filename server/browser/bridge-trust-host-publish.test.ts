/**
 * Host bridge roster publication, unsent queue durability across restarts, removal/readmission ordering,
 * handoff hold clearing, history toggle persistence, and share-box tests (split from bridge-trust-host.test.ts).
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoomStatus } from '../../src/browser/protocol';
import type { RelayClient } from '../../src/browser/relay-client';
import { encryptRelayEnvelope, hashRosterBody, type RelayEnvelope, type SignedRoster } from '../../src/browser/relay-crypto';
import { withAdmission } from '../../src/browser/roster-publish';
import { DEVICE_SHARE, shareMembers } from '../../src/browser/roster-workspace';
import { rosterKnown, verifyRoster } from '../../src/browser/roster-crypto';
import { TrustedDevices } from '../../src/browser/roster-trust';
import {
  admissionsPaused, HISTORY_WANTED_FILE, localRemovalsFor, pageTrust, readLocalAdmissions, readLocalRemovals,
  recordLocalAdmission, recordLocalRemoval, ROSTER_REFRESH_MS,
} from '../browser-agent';
import {
  cleanupTrust, deviceAbove, entryOf, fakeRelay, hostedRoom, legacyOf, listed, lowestAgent, oneRosterPerVersion,
  startBridge, stepBy, stops, tempDir, transferredRoom, until,
} from './bridge-trust-kit';

afterEach(cleanupTrust);

test('a host bridge adopts the roster it signs at once, sends the same one again while the service fails it or answers with the old one, and never signs that version twice (PoC r4 fork)', async () => {
  const room = await hostedRoom();
  // A clock that moves on with every reading, so each pass is past the 2 s between publishes.
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, room.status, { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => run.published.length >= 4, 'the renewal sent several times');
  // Adopted when signed: the history has it, the service does not.
  const v2 = run.published[0]!;
  expect(v2.body.version).toBe(2);
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(v2.signature);
  expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
  await until(() => run.logs.some(line => line.includes('is not accepting this room\'s device list from this bridge')), 'the status line');
  // Due again meanwhile: no renewal is signed while v2 waits.
  clock += ROSTER_REFRESH_MS + 60_000;
  room.svc.mode = 'old';
  const at = run.published.length;
  await until(() => run.published.length >= at + 3, 'more deliveries');
  expect(await oneRosterPerVersion(run.published)).toBe(true);
  expect(run.published.every(r => r.signature === v2.signature)).toBe(true);
  room.svc.mode = 'take';
  await until(() => room.svc.stored.signature === v2.signature, 'the service takes v2');
  await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'the record cleared');
  // Taken, it renews again on its own schedule, chained on what it adopted.
  clock += ROSTER_REFRESH_MS + 60_000;
  await until(() => room.svc.stored.body.version === 3, 'the next renewal taken');
  expect(room.svc.kept.map(r => r.body.version)).toEqual([1, 2, 3]);
  expect(await oneRosterPerVersion(run.published)).toBe(true);
}, 60_000);

test('a runner restarted between signing a roster and delivering it adopts it again from the room folder and sends that one, never another under its version', async () => {
  const room = await hostedRoom();
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, room.status, { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => run.published.length >= 1, 'the renewal signed');
  const v2 = run.published[0]!;
  for (const stop of stops.splice(0)) await stop();
  // Stopped before the history was written: only the record of what it signed has v2.
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([room.v1]));
  const again = startBridge(room.bridge, room.status, { now: () => (clock += 250) }, { publish: room.publish });
  await until(() => again.published.length >= 2, 'v2 sent again');
  expect(again.published.every(r => r.signature === v2.signature)).toBe(true);
  expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(v2.signature);
  room.svc.mode = 'take';
  await until(() => room.svc.stored.signature === v2.signature, 'the service takes v2');
  expect(await oneRosterPerVersion([...run.published, ...again.published])).toBe(true);
}, 60_000);

test('a companion the host admits while the service refuses its rosters is trusted by the host at once, chained on the unsent roster, and reaches the members only when the service takes both in order', async () => {
  const room = await hostedRoom();
  // Alex's companion device, which the host admitted from its page (its request carried Alex's statement).
  const companion = await deviceAbove(room.self.id, room.alex.memberId), companionEntry = await entryOf(room.roomId, companion);
  let listCompanion = false;
  const status = (): RoomStatus => {
    const s = room.status();
    return listCompanion ? { ...s, devices: [...s.devices!, { ...listed(companion, 's-companion'),
      enc: companionEntry.enc, encVersion: companionEntry.encVersion, encSig: companionEntry.encSig, cap: companionEntry.cap }] } : s;
  };
  const shown = () => { try { return JSON.parse(readFileSync(join(room.bridge.dir, 'status.json'), 'utf8')) as RoomStatus; } catch { return undefined; } };
  let clock = Date.now() + ROSTER_REFRESH_MS + 60_000;
  const run = startBridge(room.bridge, status, { now: () => (clock += 250) }, { publish: room.publish });
  // The service refuses the renewal: v2 waits unsent.
  await until(() => run.published.length >= 1, 'the renewal signed');
  const v2 = run.published[0]!;
  expect(v2.body.version).toBe(2);
  // Now the host admits the companion, the service lists it, and it keeps refusing every roster write.
  recordLocalAdmission(room.bridge.dir, { id: companion.id, publicKey: companion.signPub }, { bound: true, asHost: true }, { memberId: room.alex.memberId, role: 'human' });
  listCompanion = true;
  const unsent = () => { try { return JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')) as SignedRoster[]; } catch { return []; } };
  await until(() => unsent().length === 2, 'the roster that lists the companion signed and kept unsent');
  const v3 = unsent()[1]!;
  expect(unsent()[0]!.signature).toBe(v2.signature);
  // Signed on top of the unsent v2, never on what the service holds, and adopted at once: the host trusts the companion.
  expect(v3.body.version).toBe(3);
  expect(v3.body.prev).toBe(await hashRosterBody(v2.body));
  expect(v3.body.devices.map(d => d.id)).toContain(companion.id);
  // Kept first, then adopted: the history has it once the adoption ends.
  await until(() => room.bridge.rosterHistory().at(-1)?.signature === v3.signature, 'v3 adopted');
  await until(() => !!shown()?.trust && (shown()!.devices ?? []).some(d => d.id === companion.id) && !shown()!.trust!.unconfirmed.includes(companion.id), 'the host\'s page trusts the companion');
  // Delivered in order: while the service refuses v2, v3 is never sent ahead of it.
  await until(() => run.logs.some(line => line.includes('roster version 2 and 1 after it')), 'the status line');
  expect(run.published.every(r => r.body.version === 2)).toBe(true);
  // Meanwhile the service still serves v1: a member's device (Alex's) holding it shows the companion as waiting for the
  // host, and the companion itself waits to be listed. Nothing is taken on the service's word.
  expect(room.svc.stored.body.version).toBe(1);
  const served = { ...status(), memberId: room.alex.memberId }, atV1 = new TrustedDevices(room.v1, []);
  expect(pageTrust(served, atV1, room.alex.id)?.unconfirmed).toEqual([companion.id]);
  expect(pageTrust(served, atV1, companion.id)).toMatchObject({ waiting: true });
  // The service takes them: v2, then v3, in order, and the record of unsent rosters clears.
  room.svc.mode = 'take';
  await until(() => room.svc.stored.body.version === 3, 'the service takes v3');
  expect(room.svc.kept.map(r => r.body.version)).toEqual([1, 2, 3]);
  expect(room.svc.stored.signature).toBe(v3.signature);
  await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'the record cleared');
  expect(await oneRosterPerVersion(run.published)).toBe(true);
  // A member's device verifies the chain from v1 in order, and then trusts the companion.
  const step2 = await verifyRoster(room.svc.kept[1]!, { roomId: room.roomId, previous: room.v1, expectedHostPin: room.self.id });
  const step3 = await verifyRoster(room.svc.kept[2]!, { roomId: room.roomId, previous: room.svc.kept[1]!, expectedHostPin: room.self.id });
  expect([step2.ok, step3.ok]).toEqual([true, true]);
  expect(pageTrust(served, new TrustedDevices(v3, []), room.alex.id)?.unconfirmed).toEqual([]);
  const page = pageTrust(served, new TrustedDevices(v3, []), companion.id);
  expect(page).not.toHaveProperty('waiting');
  const admission = v3.body.devices.find(entry => entry.id === companion.id)?.admittedAt;
  expect(admission).toBeGreaterThan(0);
  expect(page?.deviceAdmissions?.[companion.id]).toBe(admission);
  expect(pageTrust(served, atV1, room.alex.id)?.deviceAdmissions?.[companion.id]).toBeUndefined();
}, 60_000);

test('a host bridge\'s own removal changes whom it sends to at once, while the service fails the roster and drops the device from its list (PoC r4 host removal)', async () => {
  const room = await hostedRoom({ gone: true });
  const { relay, enqueued } = fakeRelay();
  (room.bridge as unknown as { createRelayClient: () => Promise<RelayClient> }).createRelayClient = async () => relay;
  const run = startBridge(room.bridge, room.status, {}, { publish: room.publish });
  room.say('before the removal');
  await until(() => enqueued.some(e => e.kind === 'message'), 'the first message');
  expect(enqueued.find(e => e.kind === 'message')!.recipients).toContain(room.gone.id);
  // The page asks the local API to remove the device; the service drops it from its list but fails every roster-publish.
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  room.svc.listGone = false;
  await until(() => run.published.some(r => r.body.removed.some(e => e.id === room.gone.id)), 'the removal signed');
  await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 2, 'the removal adopted');
  const sent = enqueued.length;
  room.say('after the removal');
  await until(() => enqueued.slice(sent).some(e => e.kind === 'message'), 'the second message');
  expect(enqueued.slice(sent).filter(e => e.kind === 'message').every(e => !e.recipients.includes(room.gone.id))).toBe(true);
  expect(room.svc.stored.signature).toBe(room.v1.signature);
  await until(() => run.logs.some(line => line.includes('is not accepting this room\'s device list from this bridge')), 'the status line');
}, 60_000);

for (const restart of [false, true]) {
  test(`upgrade: a host bridge adopts its first marked roster while the service refuses it, signs the next change on top of it with the times it signed, and the service takes both in order${restart ? ', across a restart between signing and delivery' : ''}`, async () => {
    const signedAt = Date.now() - 60_000;
    const room = await hostedRoom({ gone: true, legacy: signedAt });
    // The service's join times: the desk's before the legacy roster, Alex's after it (capped at the roster's date).
    let joined: Record<string, number> = { [room.deskMember]: 5000, [room.alexMember]: signedAt + 600_000 };
    const status = (): RoomStatus => { const s = room.status(); return { ...s, members: (s.members ?? []).map(m => ({ ...m, joinedAt: joined[m.id] })) } as RoomStatus; };
    // The devices that show no capability statement yet wait (RosterBody.waiting), with their times.
    const times = (r: SignedRoster) => Object.fromEntries([...r.body.devices, ...(r.body.waiting ?? [])].map(d => [d.id, d.admittedAt]));
    const run = startBridge(room.bridge, status, {}, { publish: room.publish });
    await until(() => run.published.length >= 1, 'the first marked roster signed');
    const v2 = run.published[0]!;
    expect(v2.body).toMatchObject({ version: 2, hv: 1, prev: await hashRosterBody(room.v1.body) });
    expect(typeof v2.head).toBe('string');
    expect(times(v2)).toEqual({ [room.self.id]: 5000, [room.alex.id]: signedAt, [room.gone.id]: signedAt });
    expect((await verifyRoster(v2, { roomId: room.roomId, previous: room.v1, legacy: true })).ok).toBe(true);
    // Adopted when signed, kept as unsent; the service still has the legacy roster.
    await until(() => room.bridge.rosterHistory().at(-1)!.signature === v2.signature, 'v2 adopted');
    expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.signature)).toEqual([v2.signature]);
    expect(room.svc.stored.signature).toBe(room.v1.signature);
    let sent = run.published;
    if (restart) {
      for (const stop of stops.splice(0)) await stop();
      // Stopped before the history was written: only the record of what it signed has v2.
      writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([room.v1]));
      const again = startBridge(room.bridge, status, {}, { publish: room.publish });
      await until(() => again.published.length >= 1, 'v2 sent again');
      expect(room.bridge.rosterHistory().at(-1)!.signature).toBe(v2.signature);
      sent = again.published;
    }
    // The service now reports other join times: v2 is sent as signed.
    joined = { [room.deskMember]: 1, [room.alexMember]: 1 };
    const at = sent.length;
    await until(() => sent.length >= at + 2, 'more deliveries');
    expect(sent.every(r => r.signature === v2.signature)).toBe(true);
    // A removal while v2 is unsent: signed on top of it, v2's times carried.
    recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, v2);
    room.svc.listGone = false;
    // Adopted at once; the service gets it only after v2, which it still refuses.
    await until(() => room.bridge.rosterHistory().at(-1)!.body.version === 3, 'the removal signed and adopted');
    const v3 = room.bridge.rosterHistory().at(-1)!;
    expect(sent.every(r => r.signature === v2.signature)).toBe(true);
    expect(v3.body).toMatchObject({ hv: 1, prev: await hashRosterBody(v2.body) });
    expect(times(v3)).toEqual({ [room.self.id]: 5000, [room.alex.id]: signedAt });
    expect(JSON.parse(readFileSync(join(room.bridge.dir, 'roster-unpublished.json'), 'utf8')).map((r: SignedRoster) => r.body.version)).toEqual([2, 3]);
    // The service takes them in order, as signed.
    room.svc.mode = 'take';
    await until(() => room.svc.stored.signature === v3.signature, 'the service takes v3');
    expect(room.svc.kept.map(r => r.signature)).toEqual([room.v1.signature, v2.signature, v3.signature]);
    await until(() => !existsSync(join(room.bridge.dir, 'roster-unpublished.json')), 'the record cleared');
    expect(await oneRosterPerVersion([...run.published, ...sent])).toBe(true);
  }, 60_000);
}

test('upgrade: a host bridge passes the rosters it keeps, so a member a kept roster leaves out joins no earlier than that roster', async () => {
  const signedAt = Date.now() - 60_000;
  const room = await hostedRoom({ legacy: signedAt });
  const by = { id: room.self.id, sign: (v: unknown) => room.bridge.sign(v) };
  // Kept rosters from before admission times: Alex is listed from the second on.
  const [deskEntry, alexEntry] = [room.v1.body.devices.find(d => d.id === room.self.id)!, room.v1.body.devices.find(d => d.id === room.alex.id)!];
  const k1 = await legacyOf(room.roomId, by, [deskEntry], 1, signedAt - 120_000);
  const k2 = await legacyOf(room.roomId, by, [deskEntry, alexEntry], 2, signedAt, k1);
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([k1, k2]));
  room.svc.stored = k2;
  room.svc.kept = [k1, k2];
  expect(room.bridge.rosterHistory().map(r => r.body.version)).toEqual([1, 2]);
  // The service backdates both members.
  const status = (): RoomStatus => { const s = room.status(); return { ...s, members: (s.members ?? []).map(m => ({ ...m, joinedAt: 1 })) } as RoomStatus; };
  const run = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => run.published.length >= 1, 'the first roster with times');
  const v3 = run.published[0]!;
  expect(v3.body.version).toBe(3);
  // Alex shows no capability statement here, so it waits (RosterBody.waiting) with the time it is stamped.
  expect(Object.fromEntries(rosterKnown(v3.body).map(d => [d.id, d.admittedAt]))).toEqual({ [room.self.id]: 1, [room.alex.id]: signedAt - 120_000 });
  expect((await verifyRoster(v3, { roomId: room.roomId, previous: k2, legacy: true })).ok).toBe(true);
}, 60_000);

test('upgrade: a host bridge whose kept rosters cannot be read signs no first roster with times, rather than the service\'s join times unbounded from below', async () => {
  const signedAt = Date.now() - 60_000;
  const room = await hostedRoom({ legacy: signedAt });
  room.svc.mode = 'take';
  // Held from the start by its own removals record (unreadable), so it signs nothing until that reads again.
  writeFileSync(join(room.bridge.dir, 'removals.json'), '{not a list');
  // The service backdates both members.
  const status = (): RoomStatus => { const s = room.status(); return { ...s, members: (s.members ?? []).map(m => ({ ...m, joinedAt: 1 })) } as RoomStatus; };
  const run = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => run.logs.some(line => line.includes('removals.json')), 'held on its removals');
  // Meanwhile the rosters it keeps (the legacy one it resumed at) are lost to a corrupt file; then the hold lifts.
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), '{not json');
  writeFileSync(join(room.bridge.dir, 'removals.json'), '[]');
  await until(() => run.logs.some(line => line.includes('the rosters it keeps cannot be read')), 'the refusal said');
  await Bun.sleep(300);
  expect(run.published).toEqual([]);
  expect(room.svc.stored.signature).toBe(room.v1.signature);
  // Readable again: the first roster with times is signed, bounded by the kept roster as on any upgrade.
  writeFileSync(join(room.bridge.dir, 'roster-history.json'), JSON.stringify([room.v1]));
  await until(() => run.published.length >= 1, 'the first roster with times');
  expect(run.published[0]!.body.version).toBe(2);
}, 60_000);

// A removal and a later admission of the same device, both the host's own decisions: the device comes back with a fresh
// admission time and the removal ends, and a restart neither removes it again nor gives it its old time back. With
// `legacy`, the removal is signed in the first roster with times, the one that ends the upgrade wait.
for (const legacy of [true, false]) {
  test(`a host bridge that removes a device and admits it again lists it with a fresh time, ends the removal, and keeps both across a restart${legacy ? ' (removal signed in the roster that ends the upgrade wait)' : ''}`, async () => {
    const signedAt = Date.now() - 60_000;
    const room = await hostedRoom({ gone: true, ...(legacy ? { legacy: signedAt } : {}) });
    room.svc.mode = 'take';
    expect(admissionsPaused(room.v1)).toBe(legacy);
    // The service lists the device throughout, its capability statement shown: its listing never undoes the removal.
    const goneEntry = await entryOf(room.roomId, room.gone);
    const status = (): RoomStatus => { const s = room.status(); return { ...s, devices: (s.devices ?? []).map(d => (d.id === room.gone.id ? { ...d, cap: goneEntry.cap } : d)) } as RoomStatus; };
    let skew = 0;
    const clock = { now: () => Date.now() + skew };
    const listed = (r: SignedRoster) => r.body.devices.find(d => d.id === room.gone.id);
    recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
    const run = startBridge(room.bridge, status, clock, { publish: room.publish });
    await until(() => run.published.some(r => r.body.removed.some(e => e.id === room.gone.id)), 'the removal signed');
    const v2 = run.published.find(r => r.body.removed.some(e => e.id === room.gone.id))!;
    const removedAt = v2.body.removed.find(e => e.id === room.gone.id)!.at;
    expect(v2.body.version).toBe(2);
    expect(rosterKnown(v2.body).some(d => d.id === room.gone.id)).toBe(false);
    expect(admissionsPaused(v2)).toBe(false);
    // The host admits the device again, after the removal.
    await Bun.sleep(5);
    recordLocalAdmission(room.bridge.dir, { id: room.gone.id, publicKey: goneEntry.sign }, { bound: true, decided: true }, { memberId: room.alexMember, role: 'human' });
    await until(() => run.published.some(r => !!listed(r)), 'the device listed again');
    const v3 = run.published.find(r => !!listed(r))!;
    const at = listed(v3)!.admittedAt!;
    expect(at).toBeGreaterThan(removedAt);
    expect(at).toBeGreaterThan(Math.max(...rosterKnown(v2.body).map(d => d.admittedAt ?? 0)));
    expect(v3.body.removed.some(e => e.id === room.gone.id)).toBe(false);
    // Taken up: the removal it reversed ends, and the admission is dropped.
    await until(() => readLocalRemovals(room.bridge.dir).length === 0 && readLocalAdmissions(room.bridge.dir).length === 0, 'the removal ended');
    // Restarted, and due to renew: the device stays listed with the time it was given again, and nothing removes it.
    for (const stop of stops.splice(0)) await stop();
    skew += ROSTER_REFRESH_MS + 60_000;
    const again = startBridge(room.bridge, status, clock, { publish: room.publish });
    await until(() => again.published.some(r => r.body.version > v3.body.version), 'a renewal after the restart');
    const v4 = again.published.find(r => r.body.version > v3.body.version)!;
    expect(listed(v4)?.admittedAt).toBe(at);
    expect(v4.body.removed.some(e => e.id === room.gone.id)).toBe(false);
    expect(localRemovalsFor(room.bridge.dir, room.self.id)).toEqual([]);
  }, 60_000);
}

// Round 10: the readmission recorded while the bridge is stopped, after the removal was signed and with the host's clock
// set back an hour meanwhile; the bridge restarts before any roster lists the device again.
test('a host bridge restarted between a readmission and the next roster lists the device again with a fresh time and ends the removal, a clock set back in between notwithstanding', async () => {
  const room = await hostedRoom({ gone: true });
  room.svc.mode = 'take';
  const goneEntry = await entryOf(room.roomId, room.gone);
  const status = (): RoomStatus => { const s = room.status(); return { ...s, devices: (s.devices ?? []).map(d => (d.id === room.gone.id ? { ...d, cap: goneEntry.cap } : d)) } as RoomStatus; };
  const listed = (r: SignedRoster) => r.body.devices.find(d => d.id === room.gone.id);
  recordLocalRemoval(room.bridge.dir, room.self.id, { deviceId: room.gone.id }, room.v1);
  const run = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => run.published.some(r => r.body.removed.some(e => e.id === room.gone.id)), 'the removal signed');
  const v2 = run.published.find(r => r.body.removed.some(e => e.id === room.gone.id))!;
  const removedAt = v2.body.removed.find(e => e.id === room.gone.id)!.at;
  for (const stop of stops.splice(0)) await stop();
  // Stopped: the host admits the device again, its clock an hour behind the removal's.
  recordLocalAdmission(room.bridge.dir, { id: room.gone.id, publicKey: goneEntry.sign }, { bound: true, decided: true }, { memberId: room.alexMember, role: 'human' }, Date.now() - 3_600_000, v2);
  expect(localRemovalsFor(room.bridge.dir, room.self.id)).toEqual([]);
  const again = startBridge(room.bridge, status, {}, { publish: room.publish });
  await until(() => again.published.some(r => !!listed(r)), 'the device listed again after the restart');
  const v3 = again.published.find(r => !!listed(r))!;
  expect(listed(v3)!.admittedAt!).toBeGreaterThan(removedAt);
  expect(v3.body.removed.some(e => e.id === room.gone.id)).toBe(false);
  await until(() => readLocalRemovals(room.bridge.dir).length === 0 && readLocalAdmissions(room.bridge.dir).length === 0, 'the removal ended');
}, 60_000);

test('a hold the former host proved past its handoff ends when the bridge takes the handoff: it is proved again under the new host', async () => {
  const bridge = await lowestAgent(crypto.randomUUID(), false);
  const room = await transferredRoom(bridge);
  bridge.recordVerifiedRoster(room.v1);
  const { relay } = fakeRelay();
  let onEnvelope: ((envelope: RelayEnvelope, meta: { cursor?: number }) => unknown) | undefined;
  (bridge as unknown as { createRelayClient: (o: { onEnvelope: typeof onEnvelope }) => Promise<RelayClient> }).createRelayClient = async o => { onEnvelope = o.onEnvelope; return relay; };
  let served = room.v1;
  const run = startBridge(bridge, () => room.status(served));
  await until(() => !!onEnvelope, 'the relay');
  // The former host signs a head for a version 5 it has no authority over after v2.
  const forged = await stepBy(room.roomId, room.host, room.host, room.v1.body.devices, room.v4);
  const botEntry = room.v1.body.devices.find(d => d.id === room.self.id)!;
  await onEnvelope!(await encryptRelayEnvelope({ kind: 'some-later-kind' }, {
    room: room.roomId, from: room.host.id, id: crypto.randomUUID(), seq: 1, rosterVersion: 5, rosterHash: await hashRosterBody(forged.body), rosterHead: forged.head,
    lane: 'primary', recipients: [botEntry], sign: room.host.sign,
  }), { cursor: 3 });
  await until(() => run.logs.some(line => line.includes('holds room roster version 5, newer than this bridge\'s version 1')), 'held on the claim');
  expect(JSON.parse(readFileSync(join(bridge.dir, 'roster-hold.json'), 'utf8'))).toMatchObject({ behind: { claim: { v: 5 } } });
  // The service serves the handoff: taken, and the claim, which does not prove under Alex, no longer holds.
  served = room.v2;
  await until(() => bridge.rosterHistory().at(-1)?.body.version === 2, 'the handoff taken');
  await until(() => !existsSync(join(bridge.dir, 'roster-hold.json')), 'the hold dropped');
}, 60_000);

test('what the person asked for on the host bridge\'s page while a pass was signing lands in the next roster, across a runner restart too: history on, then off', async () => {
  const room = await hostedRoom();
  room.svc.mode = 'take';
  const asked = (file: string, value: Record<string, unknown>) => writeFileSync(join(room.bridge.dir, file), JSON.stringify(value));
  const stored = () => room.svc.stored;
  // Asked against the roster before v1 (v0): a pass already signing then signed v1 without it.
  asked(HISTORY_WANTED_FILE, { on: true, rosterVersion: 0 });
  startBridge(room.bridge, room.status, {}, { publish: room.publish });
  await until(() => stored().body.version === 2, 'history on signed');
  expect(stored().body.historyForNewcomers).toBe(true);
  await until(() => !existsSync(join(room.bridge.dir, HISTORY_WANTED_FILE)), 'the request done with');
  await stops.pop()!();
  // The runner stopped while history off was asked against v1, the roster before the one it signed last.
  asked(HISTORY_WANTED_FILE, { on: false, rosterVersion: 1 });
  startBridge(room.bridge, room.status, {}, { publish: room.publish });
  await until(() => stored().body.version === 3, 'history off signed');
  expect(stored().body.historyForNewcomers).toBeUndefined();
  expect(stored().body.memberJoins!.every(j => j.workspace === true)).toBe(true);
  await until(() => !existsSync(join(room.bridge.dir, HISTORY_WANTED_FILE)), 'the request done with');
}, 60_000);

test('a device admitted again without the share box keeps no earlier share, on the browser host and the bridge alike', () => {
  // The host ticks the share for device D as one member, then admits D again, as member P, without the tick.
  const D = { id: 'd'.repeat(64), publicKey: 'pk-d' }, P = '11111111-1111-4111-8111-111111111111';
  const host = { host: true, bound: false, memberId: 'host' };
  const first = withAdmission([], { device: D, decided: true, member: { role: 'human' }, workspace: true }, { ...host, at: 1 })!;
  expect(first[0]!.workspace).toBe(true);
  const second = withAdmission(first, { device: D, decided: true, member: { role: 'human', memberId: P } }, { ...host, at: 2 })!;
  expect(second).toHaveLength(1);
  expect(second[0]!.member).toEqual({ role: 'human', memberId: P });
  expect(second[0]!.workspace).toBeUndefined();
  // Nothing then shares the workspace with P by the device.
  const byDevice = second.flatMap(v => v.workspace && v.device ? [DEVICE_SHARE + v.device.id] : []);
  expect([...shareMembers(byDevice, [{ id: D.id, memberId: P }])]).toEqual([]);
  // The same member again without the tick drops it too; with the tick it comes back.
  const sameAgain = withAdmission(first, { device: D, decided: true, member: { role: 'human' } }, { ...host, at: 3 })!;
  expect(sameAgain[0]!.workspace).toBeUndefined();
  expect(withAdmission(sameAgain, { device: D, decided: true, member: { role: 'human' }, workspace: true }, { ...host, at: 4 })![0]!.workspace).toBe(true);

  // The bridge host's record follows the newest admission the same way.
  const dir = tempDir();
  recordLocalAdmission(dir, D, { bound: false, decided: true }, { role: 'human' }, Date.now(), undefined, { workspace: true });
  expect(readLocalAdmissions(dir)[0]!.workspace).toBe(true);
  recordLocalAdmission(dir, D, { bound: false, decided: true }, { role: 'human', memberId: P }, Date.now());
  expect(readLocalAdmissions(dir)).toHaveLength(1);
  expect(readLocalAdmissions(dir)[0]!.workspace).toBeUndefined();
});
