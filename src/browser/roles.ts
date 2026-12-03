/**
 * Shared Agent Role types, validators, and read-time UI/bridge helpers.
 *
 * Roles (mode, opt-ins, and single-holder TTL leases) are coordinated atomically by the
 * room service (`server/browser/lobby.ts`), keeping P2P topic curation (`topic-curation.ts`)
 * 100% clockless and independent of server state.
 */

export const AGENT_ROLES = ['curator', 'scribe', 'dispatcher', 'triager', 'reviewer', 'guardian'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const ROLE_MODES = ['off', 'auto', 'manual'] as const;
export type RoleMode = (typeof ROLE_MODES)[number];

/** Server-enforced TTL for a role lease (5 minutes); bridges renew before expiry. */
export const ROLE_LEASE_TTL_MS = 5 * 60_000;
/** Recommended renewal ratio (renew at 50% of TTL). */
export const ROLE_LEASE_RENEW_RATIO = 0.5;

export type CuratorSetting = {
  mode: RoleMode;
  /** Pinned agent memberId when `mode === 'manual'`; omitted otherwise. */
  memberId?: string;
};

export const DEFAULT_CURATOR_SETTING: CuratorSetting = { mode: 'off' };

/** Server-settled single-holder TTL lease for an agent role. */
export type RoleLease = {
  role: AgentRole;
  memberId: string;
  epoch: number;
  at: number;
  until: number;
};

/** Operator/host-managed opt-in consent for an agent to hold a role. */
export type RoleOptIn = {
  role: AgentRole;
  memberId: string;
  optedIn: boolean;
  updatedBy: string;
  at: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isStrictUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
export const isAgentRole = (v: unknown): v is AgentRole => typeof v === 'string' && (AGENT_ROLES as readonly string[]).includes(v);
export const isRoleMode = (v: unknown): v is RoleMode => typeof v === 'string' && (ROLE_MODES as readonly string[]).includes(v);

export function validCuratorSetting(v: unknown): v is CuratorSetting {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  if (!isRoleMode(s.mode)) return false;
  if (s.mode === 'manual') return isStrictUuid(s.memberId);
  return s.memberId === undefined;
}

export function curatorSettingOf(settings?: { curator?: CuratorSetting }): CuratorSetting {
  return settings?.curator ?? DEFAULT_CURATOR_SETTING;
}

/** Active (unexpired) lease for `role` at read-time `now`, or `null`. */
export function activeRoleLease(leases: readonly RoleLease[] | undefined, role: AgentRole, now: number): RoleLease | null {
  if (!leases) return null;
  for (const lease of leases) {
    if (lease.role === role && lease.until > now) return lease;
  }
  return null;
}

/** Sorted agent memberIds currently eligible to hold the Curator role under `setting` and `optIns`. */
export function eligibleCuratorIds(
  members: readonly { id: string; role?: 'human' | 'agent' }[] | undefined,
  optIns: readonly RoleOptIn[] | undefined,
  setting: CuratorSetting = DEFAULT_CURATOR_SETTING,
): string[] {
  if (!members || setting.mode === 'off') return [];
  if (setting.mode === 'manual') {
    return setting.memberId && members.some(m => m.id === setting.memberId && m.role === 'agent') ? [setting.memberId] : [];
  }
  if (!optIns?.length) return [];
  const opted = new Set(optIns.filter(o => o.role === 'curator' && o.optedIn).map(o => o.memberId));
  return members.filter(m => m.role === 'agent' && opted.has(m.id)).map(m => m.id).sort();
}

/** True iff Curator is enabled (`auto` or `manual`) and no active lease holds it at `now`. */
export function isCuratorVacant(
  status: { settings?: { curator?: CuratorSetting }; roleLeases?: readonly RoleLease[] } | undefined,
  now: number,
): boolean {
  const setting = curatorSettingOf(status?.settings);
  if (setting.mode === 'off') return false;
  return activeRoleLease(status?.roleLeases, 'curator', now) === null;
}
