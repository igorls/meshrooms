import { withAdmission } from './roster-publish';
import { describe, expect, test } from 'bun:test';
import type { MemberJoin } from './relay-crypto';
import { DEVICE_SHARE, deviceHasWorkspace, hasWorkspace, shareDone, shareMembers, withWorkspace, workspaceGate, workspaceView } from './roster-workspace';

const [H, A, N, P] = ['host-member', 'a-member', 'newcomer', 'person-agent'];
const roster = (joins: MemberJoin[] | undefined, history = false) => ({
  body: {
    host: 'h-dev', historyForNewcomers: history ? (true as const) : undefined,
    devices: [{ id: 'h-dev', memberId: H }, { id: 'a-dev', memberId: A }, { id: 'n-dev', memberId: N }, { id: 'n-phone', memberId: N }, { id: 'p-dev', memberId: P }] as never,
    ...(joins ? { memberJoins: joins } : {}),
  },
});
const joins = (...flagged: string[]): MemberJoin[] => [H, A, N, P].map((id, i) => ({ id, at: 100 * (i + 1), ...(flagged.includes(id) ? { workspace: true as const } : {}) }));

describe('who has the workspace (roster-workspace.ts)', () => {
  test('history on, or a roster from older code, opens it to every member; otherwise the host and flagged members', () => {
    expect(hasWorkspace(roster(joins(), true), N)).toBe(true);
    expect(hasWorkspace(roster(undefined), N)).toBe(true);
    expect(hasWorkspace(roster(joins()), H)).toBe(true);
    expect(hasWorkspace(roster(joins(A)), A)).toBe(true);
    expect(hasWorkspace(roster(joins(A)), N)).toBe(false);
    expect(hasWorkspace(roster(joins(A)), undefined)).toBe(false);
  });

  test('the record starts with every member flagged: a new room, or the first roster after an upgrade (every member the legacy roster lists)', () => {
    const first = withWorkspace(undefined, joins(), false);
    expect(first.every(j => j.workspace)).toBe(true);
    const legacy = { body: { devices: [H, A, N, P].map(memberId => ({ memberId })) } };
    expect(withWorkspace(legacy, joins(), false).every(j => j.workspace)).toBe(true);
  });

  test('admitted with history off and no tick: nothing; ticked or shared later: flagged, and kept after', () => {
    const before = { body: { memberJoins: joins(H, A).filter(j => j.id !== N && j.id !== P) } };
    const next = withWorkspace(before, joins(), false);
    expect(next.filter(j => j.workspace).map(j => j.id)).toEqual([H, A]);
    const shared = withWorkspace(before, joins(), false, new Set([N]));
    expect(shared.filter(j => j.workspace).map(j => j.id)).toEqual([H, A, N]);
    // An agent is its own member: its operator's tick does not cover it.
    expect(shared.find(j => j.id === P)?.workspace).toBeUndefined();
    const later = withWorkspace({ body: { memberJoins: shared } }, joins(), false);
    expect(later.find(j => j.id === N)?.workspace).toBe(true);
  });

  test('history off, on, off: every member listed when it turns off keeps the workspace', () => {
    const offFirst = { body: { memberJoins: joins(H, A) } };
    expect(hasWorkspace(roster(joins(H, A)), N)).toBe(false);
    // On: everyone has it, flags unchanged.
    const on = withWorkspace(offFirst, joins(), true);
    expect(hasWorkspace(roster(on, true), N)).toBe(true);
    // Off again: the members of that moment are flagged.
    const off = withWorkspace({ body: { memberJoins: on, historyForNewcomers: true } }, joins(), false);
    expect(off.every(j => j.workspace)).toBe(true);
  });

  test('per member: every device of a flagged member has it; a new membership after leaving starts without it', () => {
    const r = roster(joins(H, N));
    expect(hasWorkspace(r, (r.body.devices as unknown as { id: string; memberId: string }[]).find(d => d.id === 'n-phone')!.memberId)).toBe(true);
    const rejoined = joins(H).map(j => (j.id === N ? { ...j, at: 9999 } : j));
    expect(withWorkspace({ body: { memberJoins: joins(H, N) } }, rejoined, false).find(j => j.id === N)?.workspace).toBeUndefined();
  });
});

describe('the workspace flag when history turns off (review round 4, finding 3)', () => {
  const X = 'admitted-with-history-off';
  test('a member admitted in the same roster that turns history off gets the workspace only by the host’s share', () => {
    const current = { body: { memberJoins: [{ id: H, at: 100 }, { id: A, at: 200 }], historyForNewcomers: true as const } };
    const next = withWorkspace(current, [{ id: H, at: 100 }, { id: A, at: 200 }, { id: X, at: 2000 }], false);
    expect(next.filter(j => j.workspace).map(j => j.id)).toEqual([H, A]);
    const signed = { body: { host: 'h-dev', devices: [{ id: 'h-dev', memberId: H }, { id: 'a-dev', memberId: A }, { id: 'x-dev', memberId: X }] as never, memberJoins: next } };
    expect(hasWorkspace(signed, X)).toBe(false);
    // With the host's tick, it does.
    expect(withWorkspace(current, [{ id: H, at: 100 }, { id: X, at: 2000 }], false, new Set([X])).find(j => j.id === X)!.workspace).toBe(true);
    // A member who came back under a new join in that roster is a newcomer too.
    expect(withWorkspace(current, [{ id: A, at: 3000 }], false)[0]!.workspace).toBeUndefined();
  });

  test('the first roster that records members (an upgrade) gives it to the members of the roster before only', () => {
    const legacy = { body: { devices: [{ memberId: H }, { memberId: A }] } };
    const next = withWorkspace(legacy, [{ id: H, at: 100 }, { id: A, at: 200 }, { id: X, at: 2000 }], false);
    expect(next.filter(j => j.workspace).map(j => j.id)).toEqual([H, A]);
    // A room's first roster ever: every member it lists was in the room before it had one.
    expect(withWorkspace(undefined, [{ id: H, at: 100 }, { id: X, at: 2000 }], false).every(j => j.workspace)).toBe(true);
  });
});

describe('which devices have the workspace (deviceHasWorkspace, workspaceView)', () => {
  test('the gate both sides judge by: the roster when there is one; with none, every device only for a judge never anchored', () => {
    const r = roster(joins(H, A));
    for (const anchored of [false, true]) {
      expect(workspaceGate(r, anchored, 'a-dev')).toBe(true);
      expect(workspaceGate(r, anchored, 'n-dev')).toBe(false);
    }
    // No roster ever held here: as before rosters, every device. Ever anchored (a pin, a kept anchor, rosters lost): none.
    expect(workspaceGate(undefined, false, 'n-dev')).toBe(true);
    expect(workspaceGate(undefined, true, 'a-dev')).toBe(false);
  });

  test('history off: only devices the roster lists under a member with it; an unlisted or removed device waits', () => {
    const r = { body: { ...roster(joins(H, A)).body, removed: [{ id: 'a-old' }] } };
    expect(deviceHasWorkspace(r, 'h-dev')).toBe(true);
    expect(deviceHasWorkspace(r, 'a-dev')).toBe(true);
    expect(deviceHasWorkspace(r, 'n-dev')).toBe(false);
    expect(deviceHasWorkspace(r, 'n-phone')).toBe(false);
    // Certified by a member who has it, but not listed by the host's roster yet: it waits too.
    expect(deviceHasWorkspace(r, 'a-tablet')).toBe(false);
    expect(deviceHasWorkspace(r, 'a-old')).toBe(false);
    // The member a holder knows the device under must be the one the roster lists it under.
    expect(deviceHasWorkspace(r, 'a-dev', N)).toBe(false);
    expect(deviceHasWorkspace(r, 'a-dev', A)).toBe(true);
    // No verified roster: nothing.
    expect(deviceHasWorkspace(undefined, 'h-dev')).toBe(false);
  });

  test('history on, or a roster from older code: every device it does not remove, as before', () => {
    expect(deviceHasWorkspace(roster(joins(), true), 'a-tablet')).toBe(true);
    expect(deviceHasWorkspace(roster(undefined), 'n-dev')).toBe(true);
    expect(deviceHasWorkspace({ body: { ...roster(joins(), true).body, removed: [{ id: 'n-dev' }] } }, 'n-dev')).toBe(false);
  });

  test('a page says "not shared with you yet" to a device without it, and lists the members without it to the host', () => {
    const r = roster(joins(H, A));
    expect(workspaceView(r, 'n-dev')).toEqual({ noWorkspace: true, withoutWorkspace: [N, P] });
    expect(workspaceView(r, 'h-dev')).toEqual({ withoutWorkspace: [N, P] });
    expect(workspaceView(roster(joins(H, A), true), 'n-dev')).toEqual({});
    expect(workspaceView(undefined, 'n-dev')).toEqual({});
    // A member who left is not listed as waiting for it.
    const left = roster(joins(H, A).map(j => (j.id === P ? { ...j, left: { version: 2, at: 1000 } } : j)));
    expect(workspaceView(left, 'h-dev')).toEqual({ withoutWorkspace: [N] });
  });
});

describe('shares the host asked for (shareMembers, shareDone)', () => {
  const devices = [{ id: 'n-dev', memberId: N }, { id: 'p-dev', memberId: P }];
  test('a tick at admission names the device: it becomes its member once the roster lists the device', () => {
    expect([...shareMembers([A, `${DEVICE_SHARE}n-dev`, `${DEVICE_SHARE}x-dev`], devices)]).toEqual([A, N]);
  });

  test('a share is done once the member has it or left; one by device once its device is listed under a member with it, or removed', () => {
    const r = { body: { ...roster(joins(H, N)).body, removed: [{ id: 'gone-dev' }] } };
    expect(shareDone(r, N)).toBe(true);
    expect(shareDone(r, A)).toBe(false);
    expect(shareDone(r, `${DEVICE_SHARE}n-phone`)).toBe(true);
    expect(shareDone(r, `${DEVICE_SHARE}p-dev`)).toBe(false);
    expect(shareDone(r, `${DEVICE_SHARE}not-yet-listed`)).toBe(false);
    expect(shareDone(r, `${DEVICE_SHARE}gone-dev`)).toBe(true);
    const left = roster(joins(H).map(j => (j.id === A ? { ...j, left: { version: 2, at: 1000 } } : j)));
    expect(shareDone(left, A)).toBe(true);
  });
});

test('confirming a pending admission preserves its explicit workspace choice until a new decision', () => {
  const device = { id: 'a'.repeat(64), publicKey: 'key' }, member = { memberId: A, role: 'human' as const };
  const fromHost = { host: true, asHost: true, bound: false, at: 1000, memberId: H };
  const pending = withAdmission([], { device, member, decided: true, workspace: true }, fromHost)!;
  expect(pending[0]?.workspace).toBe(true);
  expect(withAdmission(pending, { device, member }, { ...fromHost, at: 2000 })).toBeUndefined();
  const changed = withAdmission(pending, { device, member, decided: true }, { ...fromHost, at: 3000 });
  expect(changed?.[0]).toMatchObject({ member, decided: true, at: 3000 });
  expect(changed?.[0]?.workspace).toBeUndefined();
});
