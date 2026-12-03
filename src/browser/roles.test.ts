import { describe, expect, test } from 'bun:test';
import {
  AGENT_ROLES,
  DEFAULT_CURATOR_SETTING,
  ROLE_LEASE_RENEW_RATIO,
  ROLE_LEASE_TTL_MS,
  ROLE_MODES,
  activeRoleLease,
  curatorSettingOf,
  eligibleCuratorIds,
  isAgentRole,
  isCuratorVacant,
  isRoleMode,
  isStrictUuid,
  validCuratorSetting,
  type RoleLease,
  type RoleOptIn,
} from './roles';

const AGENT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const HOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const T0 = 1_700_000_000_000;

describe('roles shared types, validators, and read-time UI helpers', () => {
  test('validates strict UUIDs, role catalog, modes, and CuratorSetting', () => {
    expect(isStrictUuid(AGENT_A)).toBe(true);
    expect(isStrictUuid('-'.repeat(36))).toBe(false);
    expect(isStrictUuid(AGENT_A.toUpperCase())).toBe(false);
    expect(isStrictUuid('not-a-uuid')).toBe(false);

    for (const r of AGENT_ROLES) expect(isAgentRole(r)).toBe(true);
    expect(isAgentRole('unknown')).toBe(false);
    for (const m of ROLE_MODES) expect(isRoleMode(m)).toBe(true);
    expect(isRoleMode('pinned')).toBe(false);

    expect(validCuratorSetting({ mode: 'off' })).toBe(true);
    expect(validCuratorSetting({ mode: 'auto' })).toBe(true);
    expect(validCuratorSetting({ mode: 'manual', memberId: AGENT_A })).toBe(true);
    expect(validCuratorSetting({ mode: 'manual' })).toBe(false);
    expect(validCuratorSetting({ mode: 'manual', memberId: '-'.repeat(36) })).toBe(false);
    expect(validCuratorSetting({ mode: 'auto', memberId: AGENT_A })).toBe(false);
    expect(validCuratorSetting({ mode: 'off', memberId: AGENT_A })).toBe(false);
    expect(validCuratorSetting(null)).toBe(false);
    expect(curatorSettingOf(undefined)).toEqual(DEFAULT_CURATOR_SETTING);
    expect(ROLE_LEASE_TTL_MS).toBe(300_000);
    expect(ROLE_LEASE_RENEW_RATIO).toBe(0.5);
  });

  test('activeRoleLease, eligibleCuratorIds, and isCuratorVacant compute accurate read-time UI state', () => {
    const members = [
      { id: HOST, role: 'human' as const },
      { id: AGENT_B, role: 'agent' as const },
      { id: AGENT_A, role: 'agent' as const },
    ];
    const optIns: RoleOptIn[] = [
      { role: 'curator', memberId: AGENT_A, optedIn: true, updatedBy: HOST, at: T0 },
      { role: 'curator', memberId: AGENT_B, optedIn: false, updatedBy: HOST, at: T0 },
    ];
    const leases: RoleLease[] = [
      { role: 'curator', memberId: AGENT_A, epoch: 1, at: T0, until: T0 + ROLE_LEASE_TTL_MS },
    ];

    expect(eligibleCuratorIds(members, optIns, { mode: 'off' })).toEqual([]);
    expect(eligibleCuratorIds(members, optIns, { mode: 'auto' })).toEqual([AGENT_A]);
    expect(eligibleCuratorIds(members, optIns, { mode: 'manual', memberId: AGENT_B })).toEqual([AGENT_B]);
    expect(eligibleCuratorIds(members, optIns, { mode: 'manual', memberId: HOST })).toEqual([]);

    expect(activeRoleLease(leases, 'curator', T0 + 1000)?.memberId).toBe(AGENT_A);
    expect(activeRoleLease(leases, 'curator', T0 + ROLE_LEASE_TTL_MS)).toBeNull();
    expect(activeRoleLease(leases, 'scribe', T0 + 1000)).toBeNull();

    expect(isCuratorVacant({ settings: { curator: { mode: 'off' } }, roleLeases: [] }, T0)).toBe(false);
    expect(isCuratorVacant({ settings: { curator: { mode: 'auto' } }, roleLeases: leases }, T0 + 1000)).toBe(false);
    expect(isCuratorVacant({ settings: { curator: { mode: 'auto' } }, roleLeases: leases }, T0 + ROLE_LEASE_TTL_MS)).toBe(true);
    expect(isCuratorVacant({ settings: { curator: { mode: 'manual', memberId: AGENT_A } }, roleLeases: [] }, T0)).toBe(true);
  });
});
