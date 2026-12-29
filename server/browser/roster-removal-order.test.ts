// A host bridge's removals against its admissions (server/browser-agent.ts): the order of the host's decisions decides,
// never its clock. A removal drops the admissions made before it; an admission is dated after every removal it follows;
// and a readmission ends the removal once the roster knows the device, listed or kept waiting for a capability.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ADMISSIONS_FILE, LOCAL_REMOVALS_FILE, localRemovalsFor, readLocalAdmissions, readLocalAgents, readLocalRemovals, recordLocalAdmission, recordLocalAgent, recordLocalRemoval, settleLocalAdmissions } from '../browser-agent';

const member = { memberId: 'member-M', role: 'human' as const };
const self = 'a'.repeat(64), D = 'd'.repeat(64), E = 'e'.repeat(64), other = 'b'.repeat(64);
const T = Date.UTC(2026, 11, 1);
const HOUR = 3_600_000, DAY = 24 * HOUR;
const dirOf = () => mkdtempSync(join(tmpdir(), 'removal-order-'));
const removalIds = (dir: string) => localRemovalsFor(dir, self).map(r => r.id);
/** A roster this host signed: D listed, kept waiting for a capability, or not known at all. */
const rosterWith = (d: 'listed' | 'waiting' | 'unknown', sign = 'kd', removed: { id: string; at: number; revoked: boolean }[] = []) => ({
  signature: 's', head: 'h', body: { v: 1, hv: 1, room: 'r', version: 9, prev: '', at: T + 2000, host: self, removed,
    devices: [{ id: self, memberId: 'member-H', role: 'human', sign: 'kh', admittedAt: 1 }, ...(d === 'listed' ? [{ id: D, memberId: 'member-M', role: 'human', sign, admittedAt: T + 1500 }] : [])],
    ...(d === 'waiting' ? { waiting: [{ id: D, memberId: 'member-M', role: 'human', sign, admittedAt: T + 1500 }] } : {}) },
}) as never;
const status = { roomId: 'r', devices: [], members: [] } as never;

test('an admission dated by a clock running ahead does not outlast a removal the host decides after it (r10-2a)', () => {
  const dir = dirOf();
  recordLocalAdmission(dir, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + HOUR);
  recordLocalAgent(dir, { id: D, publicKey: 'kd' }, { operatorId: 'member-H' }, T + HOUR);
  recordLocalRemoval(dir, self, { deviceId: D }, undefined, T + 60_000);
  expect(removalIds(dir)).toEqual([D]);
  expect(readLocalAdmissions(dir)).toEqual([]);
  expect(readLocalAgents(dir)).toEqual([]);
  // A roster that still lists D (signed before the removal) ends nothing.
  settleLocalAdmissions(dir, rosterWith('listed'), status);
  expect(removalIds(dir)).toEqual([D]);
});

test('a removal drops the admissions of its devices by id alone, whatever else they carry, and keeps every other record as it was', () => {
  const dir = dirOf();
  // Records as another release may write them, with fields this one does not know.
  const otherRecord = { id: E, publicKey: 'ke', at: T, bound: true, asHost: true, decided: true, member, note: 'kept' };
  writeFileSync(join(dir, LOCAL_ADMISSIONS_FILE), JSON.stringify([{ id: D, publicKey: 'kd', at: T, bound: true, asHost: true, decided: true, member }, otherRecord]));
  recordLocalRemoval(dir, self, { deviceId: D }, undefined, T + 1000);
  expect(JSON.parse(readFileSync(join(dir, LOCAL_ADMISSIONS_FILE), 'utf8'))).toEqual([otherRecord]);
  expect(removalIds(dir)).toEqual([D]);
});

test('a member removed whole drops the admissions of each of its devices; readmitting one brings back that one only', () => {
  const dir = dirOf();
  recordLocalAdmission(dir, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + HOUR);
  recordLocalAdmission(dir, { id: E, publicKey: 'ke' }, { bound: true, decided: true }, member, T + HOUR);
  recordLocalAdmission(dir, { id: other, publicKey: 'ko' }, { bound: true, decided: true }, { memberId: 'member-O', role: 'human' }, T + HOUR);
  recordLocalRemoval(dir, self, { memberId: 'member-M' }, undefined, T);
  expect(removalIds(dir).sort()).toEqual([D, E]);
  expect(readLocalAdmissions(dir).map(a => a.id)).toEqual([other]);
  recordLocalAdmission(dir, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + 2000);
  expect(removalIds(dir)).toEqual([E]);
});

test('a readmission after a clock set back is dated after the removal, and brings the device back (r10-2b)', () => {
  const dir = dirOf();
  recordLocalRemoval(dir, self, { deviceId: D }, undefined, T);
  recordLocalAdmission(dir, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T - HOUR + 60_000);
  expect(readLocalAdmissions(dir).map(a => a.at)).toEqual([T + 1]);
  expect(removalIds(dir)).toEqual([]);
  // After the removal the roster names too, even when the host's own record of it is gone.
  const dir2 = dirOf();
  recordLocalAdmission(dir2, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T - HOUR, rosterWith('unknown', 'kd', [{ id: D, at: T, revoked: true }]), { workspace: true });
  expect(readLocalAdmissions(dir2)).toMatchObject([{ at: T + 1, workspace: true }]);
  // A clock that reads later than every removal dates it as it reads.
  const dir3 = dirOf();
  recordLocalRemoval(dir3, self, { deviceId: D }, undefined, T);
  recordLocalAdmission(dir3, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + 5000);
  expect(readLocalAdmissions(dir3).map(a => a.at)).toEqual([T + 5000]);
});

test('a readmitted device the roster keeps waiting ends its removal at once, so the admission record lapsing removes nothing again (r10-5)', () => {
  const dir = dirOf();
  recordLocalRemoval(dir, self, { deviceId: D }, undefined, T);
  recordLocalAdmission(dir, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + 1000);
  settleLocalAdmissions(dir, rosterWith('waiting'), status);
  expect(readLocalRemovals(dir)).toEqual([]);
  // Its admission stays while it waits (the roster lists it once it presents a capability).
  expect(readLocalAdmissions(dir).map(a => a.id)).toEqual([D]);
  // Fifteen days on, another admission drops D's record (14 days): D's old removal does not come back.
  recordLocalAdmission(dir, { id: other, publicKey: 'ko' }, { bound: true, decided: true }, member, T + 15 * DAY);
  expect(readLocalAdmissions(dir).map(a => a.id)).toEqual([other]);
  expect(removalIds(dir)).toEqual([]);
});

test('a waiting device ends no removal without an admission after it, under another key, or with the roster naming a removal since', () => {
  // No readmission: a roster signed before the removal still knows D.
  const dir = dirOf();
  recordLocalRemoval(dir, self, { deviceId: D }, undefined, T);
  settleLocalAdmissions(dir, rosterWith('waiting'), status);
  expect(removalIds(dir)).toEqual([D]);
  // Readmitted under one key, the roster keeps another waiting.
  const dir2 = dirOf();
  recordLocalRemoval(dir2, self, { deviceId: D }, undefined, T);
  recordLocalAdmission(dir2, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + 1000);
  settleLocalAdmissions(dir2, rosterWith('waiting', 'other-key'), status);
  expect(JSON.parse(readFileSync(join(dir2, LOCAL_REMOVALS_FILE), 'utf8')).map((r: { id: string }) => r.id)).toEqual([D]);
  // Readmitted, but the roster names a removal of D since the admission: the admission goes, the removal stays.
  const dir3 = dirOf();
  recordLocalRemoval(dir3, self, { deviceId: D }, undefined, T);
  recordLocalAdmission(dir3, { id: D, publicKey: 'kd' }, { bound: true, decided: true }, member, T + 1000);
  settleLocalAdmissions(dir3, rosterWith('waiting', 'kd', [{ id: D, at: T + 1500, revoked: true }]), status);
  expect(readLocalRemovals(dir3).map(r => r.id)).toEqual([D]);
  expect(readLocalAdmissions(dir3)).toEqual([]);
});
