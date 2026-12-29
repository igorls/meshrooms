/**
 * The key and member that verify a signed record in a room with a verified host-signed roster (roster-trust.ts): only
 * what the roster and the rosters kept before it say. Reached through roster-check.ts, so the room page loads it with
 * the other roster checks, out of the first page load; a device holds a verified roster only once those are loaded.
 */
import { canDeviceAdminRoster, rosterKnown } from './roster-crypto';
import type { SignedRoster } from './relay-crypto';
import type { FormerDevice } from './protocol';
import type { TrustedDevices } from './roster-trust';

/** Whether a kept roster listed `id` (with key `sign`) under `memberId` until after `at`: the next roster to list it otherwise is dated later. */
function heldMemberAt(chain: readonly SignedRoster[], id: string, sign: string, memberId: string, at: number): boolean {
  const start = chain.findIndex(r => r.body.devices.some(d => d.id === id && d.sign === sign && d.memberId === memberId));
  if (start < 0) return false;
  const until = chain.slice(start + 1).find(r => !r.body.devices.some(d => d.id === id && d.memberId === memberId));
  return !until || at <= until.body.at;
}

/** A removed device as a signer of what it signed while in the room: its key, its member, and until when. */
export type FormerSigner = { id: string; publicKey: string; memberId: string; role?: 'human' | 'agent'; retiredAt: number; revoked: boolean };

/**
 * The device `roster` (verified) records as removed, as a signer of what it signed before it left, revoked or not; nothing
 * for a device it does not record as removed, whatever `formerDevices` says. Which device, and until when, come from the
 * roster (`removed`); the key and member from the newest roster this device verified and kept that listed it (`history`,
 * `roster` included).
 *
 * - A device the kept rosters knew only as waiting for a capability (RosterBody.waiting) was never trusted, so it signs
 *   nothing. One they listed and then kept waiting signs only what it dated up to the first kept roster that no longer
 *   listed it.
 * - Only for a device no kept roster knows (it left before this device joined) does the key come from the service's
 *   former-device record (`formerDevices`, screened: its id is the hash of its key), its `retiredAt` bounding the time
 *   too when earlier, and its `revoked` counting as well. Its member and role are the ones the roster's removal entry
 *   signed (`memberId`, `person`), or none (an empty member, with the least role, `'agent'`) for an entry from before
 *   removals carried one: never the member or role the service names.
 */
export function formerSigner(input: {
  roster: SignedRoster;
  history: readonly SignedRoster[];
  formerDevices?: readonly FormerDevice[];
  deviceId: unknown;
}): FormerSigner | undefined {
  const { roster, deviceId } = input;
  if (typeof deviceId !== 'string') return undefined;
  const removed = roster.body.removed.find(r => r.id === deviceId);
  if (!removed) return undefined;
  const chain = [...input.history.filter(r => r.body.room === roster.body.room && r.body.version < roster.body.version), roster]
    .sort((a, b) => a.body.version - b.body.version);
  for (let i = chain.length - 1; i >= 0; i--) {
    const listed = chain[i]!.body.devices.find(d => d.id === deviceId);
    if (!listed) continue;
    const next = chain[i + 1];
    const waitedAfter = !!next?.body.waiting?.some(d => d.id === deviceId);
    const retiredAt = waitedAfter ? Math.min(removed.at, next!.body.at) : removed.at;
    return { id: deviceId, publicKey: listed.sign, memberId: listed.memberId, role: listed.role, retiredAt, revoked: removed.revoked };
  }
  if (chain.some(r => rosterKnown(r.body).some(d => d.id === deviceId))) return undefined;
  const former = input.formerDevices?.find(d => d.id === deviceId);
  if (!former || typeof former.publicKey !== 'string') return undefined;
  const retiredAt = former.retiredAt !== undefined ? Math.min(removed.at, former.retiredAt) : removed.at;
  return { id: deviceId, publicKey: former.publicKey, memberId: removed.memberId ?? '', role: removed.memberId && removed.person ? 'human' : 'agent',
    retiredAt, revoked: removed.revoked || !!former.revoked };
}

/**
 * The key and member that verify a signed record from `deviceId`, dated `at` by its signer, in a room with a verified
 * roster: only what the roster and the rosters kept before it (`history`) say, over WebRTC as over the relay.
 *
 * - A device the roster lists (or a certified one) signs as the member the roster gives it. As another member
 *   (`expectedMemberId`) only if a kept roster listed it under that member, and the record is dated before the first
 *   roster that no longer did: the room service's `priorMembers` count for nothing.
 * - A device the roster removed without revoking it signs what it dated up to its removal, as `formerSigner` gives it.
 *   A device the roster does not name as removed, or keeps waiting for a capability, signs nothing, whatever
 *   `formerDevices` says.
 * - A revoked device signs nothing more.
 */
export function rosterSigner(input: {
  trust: TrustedDevices;
  roster: SignedRoster;
  history: readonly SignedRoster[];
  formerDevices?: readonly FormerDevice[];
  deviceId: unknown;
  at: unknown;
  expectedMemberId?: unknown;
}): { publicKey: string; memberId: string } | undefined {
  const { trust, roster, deviceId, at, expectedMemberId } = input;
  if (typeof deviceId !== 'string') return undefined;
  const chain = [...input.history.filter(r => r.body.version < roster.body.version), roster].sort((a, b) => a.body.version - b.body.version);
  const prior = (sign: string, memberId: string) => typeof expectedMemberId === 'string' && expectedMemberId !== memberId && typeof at === 'number'
    && heldMemberAt(chain, deviceId, sign, expectedMemberId, at) ? expectedMemberId : memberId;
  const active = trust.get(deviceId);
  if (active) return { publicKey: active.sign, memberId: prior(active.sign, active.memberId) };
  const former = formerSigner(input);
  if (!former || former.revoked || typeof at !== 'number' || at > former.retiredAt) return undefined;
  const kept = chain.some(r => r.body.devices.some(d => d.id === deviceId));
  return { publicKey: former.publicKey, memberId: kept ? prior(former.publicKey, former.memberId) : former.memberId };
}

/** One uninterrupted host tenure `[fromVersion, toVersion]` from a room's verified roster chain. */
export type PriorHostTenure = {
  signPublicKey: string;
  fromVersion: number;
  toVersion: number;
};

/** Verified prior host & admin tenures and the roster versions where active tenures began. */
export type VerifiedHostChain = {
  trustedPriorHosts?: Record<string, PriorHostTenure[]>;
  currentHostFromVersion: number;
  trustedPriorAdmins?: Record<string, PriorHostTenure[]>;
  currentAdminFromVersion?: Record<string, number>;
};

/**
 * Extracts every former host's verified signing key and roster-version tenure bounds `[fromVersion, toVersion]`
 * from the verified roster chain (`history` + `roster`), plus `currentHostFromVersion` where `roster.body.host`'s
 * current uninterrupted tenure began, and likewise verified historical & active tenures for room admin devices
 * (`canDeviceAdminRoster`) for VFS epoch >= 2 verification. Each host transfer step `v_N (host A) -> v_{N+1}
 * (host B, signed by A)` partitions authority disjointly: `A` up to `v_N`, `B` from `v_{N+1}` onward.
 */
export function verifiedPriorHosts(input: {
  roster: SignedRoster;
  history: readonly SignedRoster[];
}): VerifiedHostChain {
  const { roster } = input;
  const byVersion = new Map<number, SignedRoster>();
  for (const r of input.history) {
    if (r.body.room === roster.body.room && r.body.version < roster.body.version) {
      byVersion.set(r.body.version, r);
    }
  }
  byVersion.set(roster.body.version, roster);
  const chain = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version);
  const first = chain[0]!;
  let runHost = first.body.host;
  let runSign = first.body.devices.find(d => d.id === runHost)?.sign;
  let runFrom = 1;
  const prior: Record<string, PriorHostTenure[]> = {};

  const activeAdminRuns = new Map<string, { sign: string; fromVersion: number }>();
  const priorAdmins: Record<string, PriorHostTenure[]> = {};
  const eligibleAdminsOf = (r: SignedRoster): Map<string, string> => {
    const out = new Map<string, string>();
    if (!r.body.admins?.length) return out;
    for (const d of r.body.devices) {
      if (canDeviceAdminRoster(r.body, d.id)) out.set(d.id, d.sign);
    }
    return out;
  };
  for (const [devId, sign] of eligibleAdminsOf(first)) {
    activeAdminRuns.set(devId, { sign, fromVersion: first.body.version });
  }

  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1]!, curr = chain[i]!;
    if (curr.body.host !== runHost) {
      if (runSign) {
        (prior[runHost] ??= []).push({
          signPublicKey: runSign,
          fromVersion: runFrom,
          toVersion: prev.body.version,
        });
      }
      runHost = curr.body.host;
      runSign = curr.body.devices.find(d => d.id === runHost)?.sign;
      runFrom = curr.body.version;
    } else if (!runSign) {
      runSign = curr.body.devices.find(d => d.id === runHost)?.sign;
    }

    const currAdmins = eligibleAdminsOf(curr);
    for (const [devId, run] of [...activeAdminRuns]) {
      const nextSign = currAdmins.get(devId);
      if (!nextSign || nextSign !== run.sign) {
        (priorAdmins[devId] ??= []).push({
          signPublicKey: run.sign,
          fromVersion: run.fromVersion,
          toVersion: prev.body.version,
        });
        activeAdminRuns.delete(devId);
      }
    }
    for (const [devId, sign] of currAdmins) {
      if (!activeAdminRuns.has(devId)) {
        activeAdminRuns.set(devId, { sign, fromVersion: curr.body.version });
      }
    }
  }

  const currentAdminFromVersion: Record<string, number> = {};
  for (const [devId, run] of activeAdminRuns) {
    currentAdminFromVersion[devId] = run.fromVersion;
  }

  return {
    ...(Object.keys(prior).length > 0 ? { trustedPriorHosts: prior } : {}),
    currentHostFromVersion: runFrom,
    ...(Object.keys(priorAdmins).length > 0 ? { trustedPriorAdmins: priorAdmins } : {}),
    ...(Object.keys(currentAdminFromVersion).length > 0 ? { currentAdminFromVersion } : {}),
  };
}
