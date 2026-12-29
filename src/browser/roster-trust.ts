/**
 * Which devices a room's member trusts, and what it takes from the room service.
 *
 * The room service lists the room's devices, and relays the host-signed roster and the certificates devices sign for
 * one another. It is trusted to take trust away (it can always stop carrying a room) but, once a device holds a
 * verified host-signed roster for the room, never to add any:
 *
 * - A device record is used only when its id is the SHA-256 of its signing key (roster-check.ts `screenServiceDevices`).
 * - The devices this device trusts are the roster's, plus devices a roster device certified against that very roster
 *   (roster-check.ts `acceptDelegations`, roster-crypto.ts verifyDelegatedRosterEntry). Nothing else is a recipient or a sender of room
 *   traffic: no WebRTC peer, no relay envelope, no document key.
 * - The newest roster this device has verified is its anchor: an older roster, or another one under the same version,
 *   is refused (`compareToAnchor`), across reloads too.
 *
 * A device with no roster for the room (the host never published one, or the service has no relay) trusts the service's
 * device list as before; only the first rule holds there.
 *
 * The checks that verify what the service sends (device records, certificates, kept and missed rosters) are in
 * roster-check.ts, and the signer of a record in a room with a verified roster in roster-signer.ts; the room page loads
 * both on first use.
 */
import {
  hasCapability, hashRosterBody, isValidRosterTransferList, type RosterBody, type RosterEntry, type RosterTransfer, type SignedRoster,
} from './relay-crypto';
export { MAX_CLAIM_TRANSFERS, isRosterTransfer, isValidRosterTransferList, type RosterTransfer } from './relay-crypto';
import type { BrowserDevice, RoomStatus } from './protocol';

/**
 * How old a verified roster may get before a device stops using it: the backstop for a roster the room service holds
 * back and nobody tells the device about (roster gossip, `judgeClaim`, is the first defence). Past it, a device whose
 * roster another device hosts holds every send on every transport, opens no new connection, grants no document key and
 * takes nothing new from its peers, until a newer roster verifies. The one place this window is set: browsers, agent
 * bridges and one-shot agent commands all read it from here. Seven days, not the 15 minutes before it, by decision: the
 * short window stopped a room 15 minutes after its host's device went offline; gossip is the first defence, the window
 * is the bound.
 */
export const ROSTER_STALE_MS = 7 * 24 * 60 * 60_000;
/** How far ahead of this device's clock a roster may be dated: one dated later is refused. */
export const ROSTER_MAX_AHEAD_MS = 10 * 60_000;
/** A roster catch-up that failed (roster-check.ts catchUpToRoster) is tried again this long after, at the earliest. */
export const ROSTER_CATCH_UP_RETRY_MS = 30_000;
/** A claim whose head does not verify starts at most one catch-up from the room service per claiming device this often. */
export const ROSTER_UNPROVEN_CATCH_UP_MS = 10 * 60_000;
/** At most this many verified rosters are kept per room (the newest; a host transfer's roster with the one before it). */
export const MAX_LOCAL_ROSTER_HISTORY = 64;

/**
 * Trims a version-sorted roster history to at most `max` entries while pinning host-handoff boundary
 * pairs `(v_N, v_{N+1})` (up to `max - 2` slots, always leaving room for the newest tip pair):
 * 1. Explicit `priorityVersions` (e.g. an older tenure just backfilled on demand) are pinned first.
 * 2. Pre-gap handoff boundary pairs already retained across an earlier compaction gap are pinned next so
 *    previously recovered older tenures survive reloads (including unpublished-roster merges) and refreshes.
 * 3. Remaining slots pin the most recent handoff boundary pairs from newest to oldest, then newest refreshes.
 */
/** Whether two sorted admin ID lists are equal. */
export function adminsEqual(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Whether an admin-signed step `prev -> curr` introduced at least one new active non-delegated human device belonging
 * to an admin member listed in `curr.body.admins`. Preserving such step pairs across catch-up and history compaction
 * ensures `resumeRosterAnchor` and `verifiedPriorHosts` still verify a tail signed by that companion admin device.
 */
export function addedActiveAdminDevice(prev: SignedRoster, curr: SignedRoster): boolean {
  if (curr.body.by === undefined || !curr.body.admins?.length) return false;
  const adminSet = new Set(curr.body.admins);
  const prevActiveAdminIds = new Set(
    prev.body.devices.filter(d => adminSet.has(d.memberId) && d.role === 'human' && !d.cert).map(d => d.id),
  );
  return curr.body.devices.some(
    d => adminSet.has(d.memberId) && d.role === 'human' && !d.cert && !prevActiveAdminIds.has(d.id),
  );
}

/**
 * Whether a pending CAS roster candidate `candidate` (built on `prev`) represents an explicit host `set-admins`
 * promotion or demotion and must therefore be delivered via atomic `set-admins` rather than `roster-publish`.
 * Routine host publishes that only drop an admin who no longer has any active non-delegated human device in
 * `candidate.body.devices` (departed, removed, or moved to `waiting`) return `false` and route to `roster-publish`.
 */
export function isSetAdminsCasCandidate(prev: SignedRoster | undefined, candidate: SignedRoster): boolean {
  if (!prev || candidate.body.by !== undefined || candidate.body.tv !== undefined || candidate.transfer !== undefined) {
    return false;
  }
  const prevHostMemberId = prev.body.devices.find(d => d.id === prev.body.host)?.memberId;
  const nextHostMemberId = candidate.body.devices.find(d => d.id === candidate.body.host)?.memberId;
  if (!prevHostMemberId || nextHostMemberId !== prevHostMemberId) return false;
  const prevAdmins = prev.body.admins ?? [];
  const nextAdmins = candidate.body.admins ?? [];
  if (adminsEqual(prevAdmins, nextAdmins)) return false;
  return nextAdmins.some(a => !prevAdmins.includes(a))
    || prevAdmins.some(a => !nextAdmins.includes(a) && candidate.body.devices.some(d => d.memberId === a && d.role === 'human' && !d.cert));
}

export function trimRosterHistoryPreservingHandoffs(
  sorted: readonly SignedRoster[],
  max = MAX_LOCAL_ROSTER_HISTORY,
  priorityVersions?: ReadonlySet<number>,
): SignedRoster[] {
  if (sorted.length <= max) return [...sorted];
  if (max <= 0) return [];
  const cap = max >= 4 ? max - 2 : max;
  const reservedHalf = Math.max(2, Math.floor(cap / 2));
  const pinned = new Set<number>();

  if (priorityVersions && priorityVersions.size > 0) {
    for (const r of sorted) {
      if (pinned.size >= reservedHalf) break;
      if (priorityVersions.has(r.body.version)) pinned.add(r.body.version);
    }
  }

  // Detect compaction gaps (`sorted[k + 1].version > sorted[k].version + 1`): any compact pre-gap island,
  // oldest anchor, or handoff boundary before/across the final contiguous tail was explicitly preserved
  // across an earlier trim and stays pinned (within `reservedHalf`).
  let tailStart = sorted.length - 1;
  while (tailStart > 0 && sorted[tailStart]!.body.version === sorted[tailStart - 1]!.body.version + 1) {
    tailStart--;
  }
  if (tailStart > 0) {
    if (tailStart <= 8) {
      for (let i = 0; i < tailStart && pinned.size < reservedHalf; i++) {
        pinned.add(sorted[i]!.body.version);
      }
    } else if (pinned.size < reservedHalf) {
      pinned.add(sorted[0]!.body.version);
    }
    for (let i = 1; i <= tailStart; i++) {
      if (sorted[i]!.body.host !== sorted[i - 1]!.body.host) {
        const prevV = sorted[i - 1]!.body.version;
        const currV = sorted[i]!.body.version;
        const add = (pinned.has(prevV) ? 0 : 1) + (pinned.has(currV) ? 0 : 1);
        if (pinned.size + add > reservedHalf) break;
        pinned.add(prevV);
        pinned.add(currV);
      }
    }
  }

  for (let i = sorted.length - 1; i >= 1; i--) {
    if (sorted[i]!.body.host !== sorted[i - 1]!.body.host) {
      const currV = sorted[i]!.body.version;
      const prevV = sorted[i - 1]!.body.version;
      const add = (pinned.has(currV) ? 0 : 1) + (pinned.has(prevV) ? 0 : 1);
      if (pinned.size + add > cap) break;
      pinned.add(currV);
      pinned.add(prevV);
    }
  }
  // If the newest roster is admin-signed (`body.by`), also pin the latest self-signed host roster
  // (`body.by === undefined && body.tv === undefined`) and any admin-signed step pair that first introduced a new
  // active non-delegated human device for an admin member, so reloading after >64 admin publishes (including across a
  // `tv: 1` transfer or a newly linked admin companion device signing the tail) still verifies cleanly in `resumeRosterAnchor`.
  if (sorted[sorted.length - 1]!.body.by !== undefined) {
    let hostBaseIdx = -1;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (sorted[i]!.body.by === undefined && sorted[i]!.body.tv === undefined) {
        hostBaseIdx = i;
        const hostV = sorted[i]!.body.version;
        if (!pinned.has(hostV) && pinned.size < cap) pinned.add(hostV);
        break;
      }
    }
    if (hostBaseIdx >= 0) {
      for (let i = sorted.length - 1; i > hostBaseIdx; i--) {
        const curr = sorted[i]!, prev = sorted[i - 1]!;
        if (!addedActiveAdminDevice(prev, curr)) continue;
        const currV = curr.body.version, prevV = prev.body.version;
        const add = (pinned.has(currV) ? 0 : 1) + (pinned.has(prevV) ? 0 : 1);
        if (pinned.size + add > cap) break;
        pinned.add(currV);
        pinned.add(prevV);
      }
    }
  }
  // Also preserve admin list transitions (promotion/demotion boundaries) within remaining cap so `verifiedPriorHosts`
  // keeps historical admin tenures for VFS epoch verification even past >64 subsequent publishes.
  for (let i = sorted.length - 1; i >= 1; i--) {
    if (!adminsEqual(sorted[i]!.body.admins, sorted[i - 1]!.body.admins)) {
      const currV = sorted[i]!.body.version;
      const prevV = sorted[i - 1]!.body.version;
      const add = (pinned.has(currV) ? 0 : 1) + (pinned.has(prevV) ? 0 : 1);
      if (pinned.size + add > cap) break;
      pinned.add(currV);
      pinned.add(prevV);
    }
  }
  if (pinned.size === 0) return sorted.slice(-max);
  const kept = new Set<number>();
  for (let i = sorted.length - 1; i >= 0 && kept.size < max; i--) {
    const v = sorted[i]!.body.version;
    if (pinned.has(v) || kept.size + pinned.size < max) {
      kept.add(v);
      pinned.delete(v);
    }
  }
  return sorted.filter(r => kept.has(r.body.version));
}
/**
 * How many deliveries of a roster the host signed the room service refused in a row before the host says so (its page's
 * trust notice, a bridge's status line): a roster the service has not taken yet, past a moment's outage.
 */
export const UNPUBLISHED_NOTICE_AFTER = 3;
/**
 * Short debounce before a secondary host device claims `body.host` via CAS failover or an admin device co-publishes
 * routine changes when the current `prev.host` device is visibly online (has an active presence session and is not
 * being removed), avoiding pointless ping-pong while still allowing immediate publishing whenever `prev.host` is
 * offline or removed.
 */
export const HOST_FAILOVER_ONLINE_DEBOUNCE_MS = 10_000;
/**
 * Keep-alive refresh interval for an eligible admin when the host is offline (6 hours). Keeps the room well inside
 * `ROSTER_STALE_MS` (7 days) while keeping the last host-signed roster inside the 64-entry local history cache for weeks.
 */
export const ROSTER_ADMIN_REFRESH_MS = 6 * 60 * 60_000;
/**
 * Whether an error from `roster-publish` indicates a CAS conflict (`409 stale-roster`), meaning another authorized host
 * device already published a newer roster and this device should catch up and rebase rather than treat it as an outage.
 */
export function isStaleRosterError(error: unknown): boolean {
  const e = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  if (e?.code === 'stale-roster' || e?.status === 409) return true;
  const message = typeof e?.message === 'string' ? e.message : '';
  return /^A newer roster was already published\./.test(message);
}

/**
 * Returns the `prevBody.devices` entry for `targetDeviceId` iff that device is authorized to publish roster `N+1`
 * claiming `body.host = targetDeviceId` via same-member multi-device host failover (#363):
 * - strictly listed in `prevBody.devices` (never `waiting`, never only delegated),
 * - belongs to the same member as `prevBody.host`,
 * - `role === 'human'` (strictly rejects agents),
 * - non-delegated (`!d.cert`),
 * - not listed in `prevBody.removed`,
 * - carries a valid capability at or above `REQUIRED_DEVICE_CAPABILITY` whenever `prevBody.host` carries one.
 */
export function canDeviceFailoverHost(prevBody: RosterBody, targetDeviceId: string): RosterEntry | undefined {
  if (targetDeviceId === prevBody.host) return undefined;
  const prevHostEntry = prevBody.devices.find(d => d.id === prevBody.host);
  if (!prevHostEntry || prevHostEntry.cert || prevHostEntry.role !== 'human') return undefined;
  if (prevBody.removed.some(r => r.id === targetDeviceId)) return undefined;
  const claimant = prevBody.devices.find(d => d.id === targetDeviceId);
  if (!claimant || claimant.cert || claimant.role !== 'human') return undefined;
  if (claimant.memberId !== prevHostEntry.memberId) return undefined;
  if (prevHostEntry.cap !== undefined && !hasCapability(claimant)) return undefined;
  return claimant;
}

/** Whether `targetDeviceId` is either the current roster host or an eligible same-member failover host in `body`. */
export const isEligibleHostPublisher = (body: RosterBody, targetDeviceId: string): boolean =>
  body.host === targetDeviceId || canDeviceFailoverHost(body, targetDeviceId) !== undefined;

/** Whether `body` lists another eligible non-delegated human host device besides `selfDeviceId`. */
export const hasOtherFailoverHost = (body: RosterBody, selfDeviceId: string): boolean =>
  body.devices.some(d => d.id !== selfDeviceId && isEligibleHostPublisher(body, d.id));

/** The member ID of the roster's cryptographic host device (`body.host`), if listed in `body.devices`. */
export const rosterHostMember = (body: Pick<RosterBody, 'host' | 'devices'>): string | undefined =>
  body.devices.find(d => d.id === body.host)?.memberId;

/** Whether `memberId` is cryptographically listed as a room admin in `body.admins` (never the host member). */
export const isRoomAdminMember = (body: Pick<RosterBody, 'host' | 'devices' | 'admins'>, memberId: string | undefined): boolean => {
  if (!memberId || !body.admins?.length) return false;
  const hostMember = rosterHostMember(body);
  return memberId !== hostMember && body.admins.includes(memberId);
};

/**
 * Returns the `prevBody.devices` entry for `targetDeviceId` iff that device is authorized to co-sign roster `N+1`
 * as a room admin (`by = targetDeviceId`, keeping `body.host === prevBody.host`):
 * - not `prevBody.host` itself,
 * - strictly listed in `prevBody.devices` (never `waiting`, never only delegated),
 * - non-delegated (`!d.cert`), `role === 'human'` (strictly rejects agents),
 * - not listed in `prevBody.removed`,
 * - its `memberId` is in `prevBody.admins` and is NOT `rosterHostMember(prevBody)`,
 * - carries a valid capability at or above `REQUIRED_DEVICE_CAPABILITY` whenever `prevBody.host` carries one.
 */
export function canDeviceAdminRoster(prevBody: RosterBody, targetDeviceId: string): RosterEntry | undefined {
  if (targetDeviceId === prevBody.host || !prevBody.admins?.length) return undefined;
  const prevHostEntry = prevBody.devices.find(d => d.id === prevBody.host);
  if (!prevHostEntry || prevHostEntry.cert || prevHostEntry.role !== 'human') return undefined;
  if (prevBody.removed.some(r => r.id === targetDeviceId)) return undefined;
  const claimant = prevBody.devices.find(d => d.id === targetDeviceId);
  if (!claimant || claimant.cert || claimant.role !== 'human') return undefined;
  if (claimant.memberId === prevHostEntry.memberId) return undefined;
  if (!prevBody.admins.includes(claimant.memberId)) return undefined;
  if (prevHostEntry.cap !== undefined && !hasCapability(claimant)) return undefined;
  return claimant;
}

/** Whether `targetDeviceId` can sign the next roster as host, failover host, or room admin. */
export const isEligibleRosterPublisher = (body: RosterBody, targetDeviceId: string): boolean =>
  isEligibleHostPublisher(body, targetDeviceId) || canDeviceAdminRoster(body, targetDeviceId) !== undefined;

/** Whether `body` lists any other device besides `selfDeviceId` that can sign the next roster (failover host or admin). */
export const hasOtherRosterPublisher = (body: RosterBody, selfDeviceId: string): boolean =>
  body.devices.some(d => d.id !== selfDeviceId && isEligibleRosterPublisher(body, d.id));

/**
 * Signing public keys authorized by `roster` to sign the next roster head directly: the current host device plus any
 * non-delegated human device of the same host member eligible for multi-device host failover.
 */
export function authorizedHostSignKeys(roster: SignedRoster): string[] {
  const hostEntry = roster.body.devices.find(d => d.id === roster.body.host);
  if (!hostEntry) return [];
  const keys = [hostEntry.sign];
  for (const d of roster.body.devices) {
    if (d.id !== hostEntry.id && canDeviceFailoverHost(roster.body, d.id) && !keys.includes(d.sign)) {
      keys.push(d.sign);
    }
  }
  return keys;
}

/**
 * All signing public keys authorized by `roster` to sign the next roster head directly: the host, any eligible
 * same-member failover host devices, and any eligible non-delegated human devices of `roster.body.admins`.
 */
export function authorizedRosterSignKeys(roster: SignedRoster): string[] {
  const keys = authorizedHostSignKeys(roster);
  if (!roster.body.admins?.length) return keys;
  for (const d of roster.body.devices) {
    if (canDeviceAdminRoster(roster.body, d.id) && !keys.includes(d.sign)) {
      keys.push(d.sign);
    }
  }
  return keys;
}

/**
 * Capability gate for publishing an admin-signed roster (`body.by !== undefined`) in live v2 rooms:
 * returns true iff `options.force` is set, OR `selfId` itself and every other active admitted device in `status.devices`
 * not excluded by `options.removedIds` advertise `roomAdmins: true` (preventing legacy v2-only peers from being split).
 */
export function roomSupportsAdmins(
  status: Pick<RoomStatus, 'devices'>,
  selfId: string,
  options: { removedIds?: ReadonlySet<string>; force?: boolean } = {},
): boolean {
  if (options.force) return true;
  const devices = status.devices;
  if (!devices?.length) return false;
  const selfDev = devices.find(d => d.id === selfId);
  if (!selfDev?.roomAdmins) return false;
  for (const d of devices) {
    if (d.id === selfId || options.removedIds?.has(d.id)) continue;
    if (!d.roomAdmins) return false;
  }
  return true;
}

/**
 * Capability gate for publishing a same-member host failover roster (`signer !== prevBody.host`) in live v2 rooms:
 * returns true iff `options.force` is set, OR `selfId` itself and every other active admitted device in `status.devices`
 * not excluded by `options.removedIds` advertise `hostFailover: true` (preventing legacy v2-only peers from being split).
 */
export function roomSupportsHostFailover(
  status: Pick<RoomStatus, 'devices'>,
  selfId: string,
  options: { removedIds?: ReadonlySet<string>; force?: boolean } = {},
): boolean {
  if (options.force) return true;
  const devices = status.devices;
  if (!devices?.length) return false;
  const selfDev = devices.find(d => d.id === selfId);
  if (!selfDev?.hostFailover) return false;
  for (const d of devices) {
    if (d.id === selfId || options.removedIds?.has(d.id)) continue;
    if (!d.hostFailover) return false;
  }
  return true;
}

/**
 * The roster a device says it holds, inside material it signs (its peer hello, its relay envelopes): the version, the
 * hash of its body, and `s`, the roster's head (relay-crypto.ts SignedRoster.head), which only the host's key makes. The
 * room service cannot forge it, and cannot hide it without cutting that device off. A device that sends it can say
 * anything, so a claim counts only when its head verifies under the host of the roster the receiver holds
 * (roster-check.ts proveClaim): any listed device can relay the host's word, none can make it up.
 */
export type RosterClaim = { v: number; h: string; s: string; t?: RosterTransfer[] };
/** No roster held: version 0, no hash, no head. */
export const NO_ROSTER_CLAIM: RosterClaim = { v: 0, h: '', s: '' };
export const isRosterClaim = (value: unknown): value is RosterClaim => typeof value === 'object' && value !== null
  && Number.isSafeInteger((value as RosterClaim).v) && (value as RosterClaim).v >= 0 && typeof (value as RosterClaim).h === 'string'
  && typeof (value as RosterClaim).s === 'string' && (value as RosterClaim).s.length <= 88
  && ((value as RosterClaim).v === 0
    ? (value as RosterClaim).h === '' && (value as RosterClaim).s === '' && (value as RosterClaim).t === undefined
    : /^[0-9a-f]{64}$/.test((value as RosterClaim).h)
      && ((value as RosterClaim).t === undefined || isValidRosterTransferList((value as RosterClaim).t, (value as RosterClaim).v)));
/**
 * Where a device's claim stands against this device's own roster (`own`): the same; newer (`behind`: once its head is
 * proven, catch up to it, holding sends until the chain to it verifies); the same version under another hash (`fork`:
 * once proven, keep the anchor and hold); or `older` (the other device is behind, and learns from this device's own
 * claim). Nothing for a claim of no roster, or one that is not a claim. The head is checked apart (proveClaim).
 */
export function judgeClaim(own: Pick<RosterClaim, 'v' | 'h'>, claim: unknown): 'same' | 'behind' | 'fork' | 'older' | undefined {
  if (!isRosterClaim(claim) || claim.v === 0) return undefined;
  if (claim.v > own.v) return 'behind';
  if (claim.v < own.v) return 'older';
  return claim.h === own.h ? 'same' : 'fork';
}

/**
 * A device the room's host asked the room service to remove, and when (by this host's clock): its next rosters leave it
 * out and name it as removed whatever the service answers, until the host admits it again (roster-publish.ts). `member`:
 * the member whose removal took the device out, if the host removed a member: no certificate brings in a device of that
 * member, or of an agent it operates, while the removal holds (TrustedDevices).
 */
export type LocalRemoval = { id: string; at: number; member?: string };
export const MAX_LOCAL_REMOVALS = 256;
export const isLocalRemoval = (v: unknown): v is LocalRemoval => !!v && typeof v === 'object'
  && typeof (v as LocalRemoval).id === 'string' && /^[0-9a-f]{64}$/.test((v as LocalRemoval).id) && Number.isFinite((v as LocalRemoval).at)
  && ((v as LocalRemoval).member === undefined || (typeof (v as LocalRemoval).member === 'string' && (v as LocalRemoval).member!.length > 0 && (v as LocalRemoval).member!.length <= 128));
/** What a host's removals keep out of its trust (TrustedDevices): the devices, and the members removed whole. */
export type Exclusions = { ids: ReadonlySet<string>; members: ReadonlySet<string> };
export const NO_EXCLUSIONS: Exclusions = { ids: new Set(), members: new Set() };
/**
 * Whether a host's removals keep `entry` out: the device itself, a device certified by one removed, or a certified device
 * of a member removed whole (or of an agent such a member operates). A device the roster lists is out only by its id.
 */
export const excludesEntry = (excluded: Exclusions, entry: Pick<RosterEntry, 'id' | 'memberId' | 'operatorId' | 'cert'>) =>
  excluded.ids.has(entry.id) || (!!entry.cert && (excluded.ids.has(entry.cert.by) || excluded.members.has(entry.memberId) || (!!entry.operatorId && excluded.members.has(entry.operatorId))));
/** The exclusions of the removals that hold (`removals`, already without the ones this host admitted again since). */
export const exclusionsOf = (removals: readonly LocalRemoval[], self: string): Exclusions => ({
  ids: new Set(removals.filter(r => r.id !== self).map(r => r.id)),
  members: new Set(removals.flatMap(r => r.member ? [r.member] : [])),
});

/**
 * Where a browser keeps that it made a room (written when it asks the room service to, before the answer): only such a
 * device starts the room's first roster, whatever the service says of who owns it.
 */
export const createdRoomKey = (deviceId: string, roomId: string) => `room-created:${deviceId}:${roomId}`;

/**
 * The devices this device trusts in a room: with a verified roster, its devices and the certified ones accepted for
 * it; `anchored` says whether there is such a roster (or a host pin that requires one), so that nothing else counts.
 * Only entries carrying a capability at or above the required level count (relay-crypto.ts, hasCapability): a device
 * that has not shown it runs this release's checks is sent nothing, served nothing and not talked to.
 */
export class TrustedDevices {
  readonly entries: readonly RosterEntry[];
  private readonly byId: ReadonlyMap<string, RosterEntry>;
  /**
   * `excluded`: what this device, as the room's host, asked to remove (LocalRemoval): out of its trust from the moment it
   * asked, whether or not a roster naming the removal is signed yet. The devices themselves, every device one of them
   * certified, and every certified device of a member it removed whole (or of an agent such a member operates). Only
   * entries with a capability statement at the required level count (hasCapability).
   */
  constructor(readonly roster: SignedRoster | undefined, readonly delegated: readonly RosterEntry[] = [], readonly pinned = false, readonly excluded: Exclusions = NO_EXCLUSIONS) {
    const map = new Map<string, RosterEntry>();
    const { ids } = excluded;
    for (const d of roster?.body.devices ?? []) if (!ids.has(d.id) && hasCapability(d)) map.set(d.id, d);
    if (roster) for (const d of delegated) if (!map.has(d.id) && hasCapability(d) && !excludesEntry(excluded, d)) map.set(d.id, d);
    this.byId = map;
    this.entries = [...map.values()];
  }
  /** Whether the service's device list no longer counts: there is a verified roster, or a host pin waiting for one. */
  get anchored(): boolean { return !!this.roster || this.pinned; }
  get(id: unknown): RosterEntry | undefined { return typeof id === 'string' ? this.byId.get(id) : undefined; }
  /** Admission times signed by the host, for listed devices still trusted here. Certificates carry no admission time. */
  admissionTimes(): Record<string, number> | undefined {
    if (!this.roster) return undefined;
    const times: Record<string, number> = {};
    for (const entry of this.roster.body.devices) {
      if (this.get(entry.id) === entry && entry.admittedAt !== undefined) times[entry.id] = entry.admittedAt;
    }
    return times;
  }
  /**
   * Verified agent bindings (`memberId` and `operatorId`) signed by the host, for listed agent devices still trusted
   * here. Certificates carry no host signature yet and are omitted.
   */
  deviceOperators(): Record<string, { memberId: string; operatorId: string }> | undefined {
    if (!this.roster) return undefined;
    const operators: Record<string, { memberId: string; operatorId: string }> = {};
    for (const entry of this.roster.body.devices) {
      if (
        this.get(entry.id) === entry &&
        entry.role === 'agent' &&
        typeof entry.operatorId === 'string' &&
        entry.operatorId.length > 0 &&
        entry.operatorId !== entry.memberId
      ) {
        operators[entry.id] = { memberId: entry.memberId, operatorId: entry.operatorId };
      }
    }
    return operators;
  }
  /** Only a capable human device the host lists may vouch for another device. A certificate alone lets its holder participate. */
  listedHuman(id: string): RosterEntry | undefined {
    const entry = this.get(id);
    return entry?.role === 'human' && this.roster?.body.devices.some(d => d.id === id && d.sign === entry.sign && hasCapability(d)) ? entry : undefined;
  }
  has(id: unknown): boolean { return typeof id === 'string' && this.byId.has(id); }
  /** Whether `id` holds its place only by a certificate, until the host's next roster lists it. */
  isDelegated(id: unknown): boolean { return !!this.get(id)?.cert && !this.roster?.body.devices.some(d => d.id === id); }
  /**
   * Whether a device the service lists may be talked to: always without an anchor (the service's list is all there
   * is), and only when trusted with one.
   */
  admits(id: unknown): boolean { return !this.anchored || this.has(id); }
  /** Devices the service lists that this device does not trust, waiting for the host to confirm them. */
  unconfirmed(devices: readonly { id: string }[] | undefined, self?: string): string[] {
    if (!this.anchored) return [];
    return (devices ?? []).filter(d => d.id !== self && !this.has(d.id)).map(d => d.id);
  }
}

/**
 * The device a packet came from, as this device trusts it: with an anchor (a verified roster, or a host pin waiting for
 * one), the roster's entry or a certified one, whose key, member, role and operator are the roster's, never the room
 * service's; without one, the service's record. Over WebRTC as over the relay: the service's device list names the
 * member a WebRTC sender speaks for only in a room without an anchor.
 */
export function packetSender(trust: TrustedDevices, devices: readonly BrowserDevice[] | undefined, id: unknown):
  { id: string; publicKey: string; memberId: string; role?: 'human' | 'agent'; operatorId?: string } | undefined {
  if (trust.anchored) {
    const entry = trust.get(id);
    return entry ? { id: entry.id, publicKey: entry.sign, memberId: entry.memberId, role: entry.role, ...(entry.operatorId ? { operatorId: entry.operatorId } : {}) } : undefined;
  }
  return typeof id === 'string' ? devices?.find(d => d.id === id) : undefined;
}

/**
 * The room's members, its host and this device's own member as the roster gives them, for every decision that rests on
 * them (who is host, who operates an agent, whose vote counts, who this device is): with a verified roster, the host is
 * the member of the roster's host device, a member's role and operator are those of its entries (a member with a human
 * device is a person), this device is the member its own entry names, and a member the service lists that no trusted
 * device belongs to is `unconfirmed` (shown, and checked against by a device that admits it, but counted for nothing
 * that rests on who a member is: a decision's people, a vote, an operator). The room service's records stand only
 * where there is no roster, and for this device's own member while no roster lists it yet (it is trusted by nobody then).
 */
export function rosterMemberView<M extends { id: string; role?: 'human' | 'agent'; operatorId?: string; unconfirmed?: true }>(
  input: { memberId?: string; ownerId?: string; adminIds?: string[]; members?: M[] }, trust: TrustedDevices, self: string,
): { memberId?: string; ownerId?: string; adminIds?: string[]; members?: M[] } {
  const roster = trust.roster;
  if (!roster) {
    const adminIds = input.adminIds?.length ? [...input.adminIds] : undefined;
    return {
      ...(input.memberId ? { memberId: input.memberId } : {}),
      ...(input.ownerId ? { ownerId: input.ownerId } : {}),
      ...(adminIds ? { adminIds } : {}),
      ...(input.members ? { members: input.members } : {}),
    };
  }
  const byMember = new Map<string, { role: 'human' | 'agent'; operatorId?: string }>();
  for (const e of trust.entries) {
    const seen = byMember.get(e.memberId);
    if (e.role === 'human') byMember.set(e.memberId, { role: 'human' });
    else if (!seen) byMember.set(e.memberId, { role: 'agent', ...(e.operatorId ? { operatorId: e.operatorId } : {}) });
  }
  const hostMember = roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
  const selfMember = trust.get(self)?.memberId;
  const members = input.members?.map(m => {
    const held = byMember.get(m.id);
    // Unconfirmed, it keeps what the service says (a host or a linking person checks a new device against it, and
    // vouches decide) but nothing that rests on who a member is counts it.
    if (!held) return { ...m, unconfirmed: true as const };
    const { role: _role, operatorId: _operatorId, unconfirmed: _unconfirmed, ...rest } = m;
    return { ...rest, role: held.role, ...(held.operatorId ? { operatorId: held.operatorId } : {}) } as unknown as M;
  });
  const ownerId = hostMember ?? input.ownerId, memberId = selfMember ?? input.memberId;
  // Cryptographically verified admins come strictly from `roster.body.admins` (never coordinator `input.adminIds`).
  const adminIds = roster.body.admins?.length ? roster.body.admins.filter(id => id !== hostMember) : undefined;
  return {
    ...(members ? { members } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(adminIds?.length ? { adminIds } : {}),
    ...(memberId ? { memberId } : {}),
  };
}

/** The devices `next` removes that `previous` did not (all of its removals without a previous roster). */
export const newlyRemoved = (previous: SignedRoster | undefined, next: SignedRoster): string[] =>
  next.body.removed.filter(r => !previous?.body.removed.some(p => p.id === r.id)).map(r => r.id);

export type RosterVerdict = 'same' | 'older' | 'fork' | 'newer';

/**
 * How `incoming` relates to the newest roster this device verified (`current`, version `highest` at least): the same
 * one, an older one (a rollback: refused), another roster under the same version (a fork: refused), or a newer one to
 * verify against it.
 */
export async function compareToAnchor(incoming: SignedRoster, current: SignedRoster | undefined, highest: number): Promise<RosterVerdict> {
  const version = incoming.body.version;
  const top = Math.max(current?.body.version ?? 0, highest);
  if (version < top) return 'older';
  if (current && version === current.body.version) {
    if (incoming.signature === current.signature) return 'same';
    return await hashRosterBody(incoming.body) === await hashRosterBody(current.body) ? 'same' : 'fork';
  }
  if (version === top) return 'fork';
  return 'newer';
}

/**
 * The member a device was admitted as, as the admitting device saw or decided it: a known member (`memberId`), or a new
 * one (no `memberId`: a person or agent the admission itself makes), with its role and, for an agent, its operator.
 */
export type MemberBinding = { memberId?: string; role: 'human' | 'agent'; operatorId?: string };
export const isMemberBinding = (v: unknown): v is MemberBinding => !!v && typeof v === 'object'
  && ((v as MemberBinding).role === 'human' || (v as MemberBinding).role === 'agent')
  && ((v as MemberBinding).memberId === undefined || typeof (v as MemberBinding).memberId === 'string')
  && ((v as MemberBinding).operatorId === undefined || typeof (v as MemberBinding).operatorId === 'string');
/**
 * Whether the room service's current record of a device's member matches the admission: the same member, the same role
 * and the same operator. For a new member, a member no device of `roster` holds and no roster recorded before
 * (`memberJoins`): never the host's own member, any other member already in the room, or one that left. A device the service re-presents under another member, as a person instead of an
 * agent, or under another operator, does not match. Without a roster to check against, a new member's admission matches
 * no member at all: which members the room already has would be the service's word alone, so the admission waits for
 * a roster (the host's first one, or the one it builds on).
 */
export function bindingHolds(binding: MemberBinding, device: { memberId: string },
  members: readonly { id: string; role?: 'human' | 'agent'; operatorId?: string }[] | undefined,
  roster: { body: { devices: readonly { memberId: string }[]; waiting?: readonly { memberId: string }[]; memberJoins?: readonly { id: string }[] } } | undefined): boolean {
  const member = members?.find(m => m.id === device.memberId);
  if (!member) return false;
  if ((member.role === 'agent' ? 'agent' : 'human') !== binding.role) return false;
  if ((member.operatorId ?? '') !== (binding.operatorId ?? '')) return false;
  if (binding.memberId !== undefined) return device.memberId === binding.memberId;
  if (!roster) return false;
  return !roster.body.devices.some(d => d.memberId === device.memberId) && !roster.body.waiting?.some(d => d.memberId === device.memberId)
    && !roster.body.memberJoins?.some(j => j.id === device.memberId);
}
