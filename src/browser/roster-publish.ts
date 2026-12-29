/**
 * What a device admits and signs for its room: the admissions it records (withAdmission), the host's next roster, a
 * roster that hands the room to another host, and the certificates for admitted devices the roster does not list yet.
 * Only a device that admits someone, or hosts the room, ever runs this, so Peers loads it on first use, out of the first
 * page load. Peers decides when (its guards), and keeps and publishes what this returns.
 */
import type { BrowserPeers, Vouch } from './peers';
import { domainError, errorCodeOf, isDomainErrorCode } from './errors';
import { deviceId as deriveDeviceId, type BrowserDevice, type NewcomerMode, type RoomStatus } from './protocol';
import {
  DEVICE_CAPABILITY_LEVEL, MAX_ROOM_ADMINS, MAX_ROSTER_MEMBERS, MAX_ROSTER_TIME, canonicalJson, hashRosterBody, removedMemberOf, signRoster, verifyEncBinding,
  type DeviceCapability, type MemberAdk, type RemovedRosterEntry, type RosterBody, type RosterEntry, type SignFn, type SignedRoster,
} from './relay-crypto';
import { isValidMemberAdkShape, rosterKnown, signDelegatedEntry, signDeviceCapability, splitByCapability, verifyDeviceCapability, verifyMemberAdk, verifyRoster } from './roster-crypto';
import {
  bindingHolds, canDeviceAdminRoster, canDeviceFailoverHost, hasOtherFailoverHost, HOST_FAILOVER_ONLINE_DEBOUNCE_MS, isEligibleHostPublisher, isMemberBinding, isSetAdminsCasCandidate, isStaleRosterError,
  MAX_LOCAL_ROSTER_HISTORY, ROSTER_ADMIN_REFRESH_MS, roomSupportsAdmins, roomSupportsHostFailover, ROSTER_MAX_AHEAD_MS, rosterHostMember, type LocalRemoval, type MemberBinding, type TrustedDevices,
} from './roster-trust';
import { freshAdmissionTime, hostClockWarning, nextMemberJoins, rosterSignedAt, stampAdmissions } from './roster-stamp';
import { DEVICE_SHARE, shareMembers, withWorkspace, deviceHasWorkspace } from './roster-workspace';
import { newcomerFields, newcomerMode, withEarlier } from './roster-newcomers';
import { pruneRemovedEntries, type MemberCertLimiter } from './roster-bounds';
import { memberJoinedAt } from './history-sync';
import { identity, isPlainObject, sign, signDeviceEncKey } from './storage';
import { JOIN_KEY } from './join-proof';
import { answerFields } from './answer-fields';

/**
 * What the host compared its last roster against, so an unchanged room is not compared again on every status:
 * `sameDevices` says nothing there called for a roster, under `onlyMembership` as it was then.
 */
export type RosterCheck = { rosterSig: string; devicesSig: string; removedSig: string; vouchesSig: string; trustSig: string; sameDevices: boolean; onlyMembership: boolean };

/** A device's place in the room, as a roster gives it: who it is and as whom. What a membership change changes. */
const placeOf = (e: RosterEntry) => `${e.id}|${e.sign}|${e.memberId}|${e.role}|${e.operatorId ?? ''}`;
/** A roster entry without what only the room service reports of it (`wakeable`), which never calls for a roster. */
const signedOf = ({ wakeable: _, ...entry }: RosterEntry) => entry;

type ListedDevice = { id: string; publicKey: string; memberId: string };

const MAX_VOUCHES = 64;
/** An agent link is good for 15 minutes; an agent that used it may wait for the host up to 10 more. */
const AGENT_LINK_VOUCH_MS = 30 * 60_000;

/** A kept admission (Peers.load), in the shape this device saves one. */
export const isVouch = (v: unknown): v is Vouch => isPlainObject(v) && typeof v.at === 'number' && Number.isFinite(v.at)
  && (v.device === undefined || (isPlainObject(v.device) && typeof v.device.id === 'string' && typeof v.device.publicKey === 'string'))
  && (v.agentLink === undefined || (isPlainObject(v.agentLink) && typeof v.agentLink.until === 'number'
    && (v.agentLink.name === undefined || typeof v.agentLink.name === 'string')
    && (v.agentLink.replaceMemberId === undefined || typeof v.agentLink.replaceMemberId === 'string')
    && (v.agentLink.key === undefined || (typeof v.agentLink.key === 'string' && JOIN_KEY.test(v.agentLink.key)))))
  && (v.decided === undefined || v.decided === true)
  && (v.bound === undefined || v.bound === true)
  && (v.asHost === undefined || v.asHost === true)
  && (v.member === undefined || isMemberBinding(v.member))
  && (v.workspace === undefined || v.workspace === true)
  && (v.history === undefined || v.history === true)
  && (v.device !== undefined || v.agentLink !== undefined);

/** An admission this device made (Peers.vouch): a join request it admitted, a device it linked, or an agent link. */
export type Admission =
  | { device: { id: string; publicKey: string; joinProof?: string }; decided?: true; bound?: true; member?: MemberBinding; workspace?: true; history?: true }
  | { agentLink: { name?: string; replaceMemberId?: string; key?: string }; workspace?: true; history?: true };

/**
 * `vouches` with `admission` recorded, or nothing when it does not count or changes nothing. The host's own decision
 * stands on the key the room service named (and is shown as such); anyone else's admission counts only for a key this
 * device checked itself (`bound`), or an agent link that carries a secret: a person's certificate for a key the service
 * named would let the service add a device of its choosing under that person while the host is away. A device admitted
 * again keeps what its earlier admission held (decided, bound), under the member the newest one gives it. One made while
 * this device's verified roster named its member the host (`asHost`) says so (Vouch.asHost).
 * The latest admission supplies the workspace and earlier-history choices.
 */
export function withAdmission(vouches: readonly Vouch[], admission: Admission, by: { host: boolean; asHost?: boolean; bound: boolean; at: number; memberId: string | undefined }): Vouch[] | undefined {
  const { host, bound, at } = by;
  const asHost = host && !!by.asHost;
  let vouch: Vouch;
  if ('device' in admission) {
    if (!host && !bound) return undefined;
    // Without a member given, a device this person linked: one of their own, as a person.
    const member: MemberBinding | undefined = admission.member ?? (by.memberId ? { memberId: by.memberId, role: 'human' } : undefined);
    if (!member) return undefined;
    // A decision counts only on the host's devices: nothing else lets a removed device back in (nextHostRoster).
    vouch = { at, device: { id: admission.device.id, publicKey: admission.device.publicKey }, member, ...(admission.decided && host ? { decided: true as const } : {}), ...(bound ? { bound: true as const } : {}), ...(asHost ? { asHost: true as const } : {}) };
  } else {
    if (!host && !admission.agentLink.key) return undefined;
    vouch = { at, agentLink: { ...admission.agentLink, until: at + AGENT_LINK_VOUCH_MS }, ...(asHost ? { asHost: true as const } : {}) };
  }
  // The workspace ticked at admission: only the host's (it signs the roster that shares it).
  if (admission.workspace && host) vouch.workspace = true;
  // So with the room's earlier history (roster-newcomers.ts).
  if (admission.history && host) vouch.history = true;
  let kept = vouches;
  const same = vouch.device && vouches.find(v => v.device?.id === vouch.device!.id && v.device.publicKey === vouch.device!.publicKey);
  if (same) {
    // The newest admission says which member the device is (a decision, a link or a confirmation, each the person's).
    const sameMember = canonicalJson(same.member ?? null) === canonicalJson(vouch.member ?? null);
    // Confirming a device already admitted under this binding preserves the pending decision and its workspace consent.
    if (sameMember && same.decided && !vouch.decided) return undefined;
    // The workspace tick is the newest admission's alone, as on the bridge (browser-agent.ts recordLocal): a device
    // admitted again without it does not keep an earlier admission's share, whichever member it now is.
    if (sameMember && (same.decided || !vouch.decided) && (same.bound || !vouch.bound) && (same.asHost || !vouch.asHost) && !!same.workspace === !!vouch.workspace && !!same.history === !!vouch.history) return undefined;
    if (sameMember) vouch = { ...vouch, ...(same.decided ? { decided: true as const } : {}), ...(same.bound ? { bound: true as const } : {}), ...(same.asHost ? { asHost: true as const } : {}) };
    kept = vouches.filter(v => v !== same);
  }
  return [...kept, vouch].slice(-MAX_VOUCHES);
}

/** Refuses a confirmation from the members list unless this device is the host its verified roster names (Peers.confirmDevices). */
export function confirmingHost(host: boolean): void {
  if (!host) throw domainError('device-confirm-not-host', 'Only the host confirms a device.');
}

/**
 * The device the host confirms by hand (Peers.confirmDevices) when it is still as the person was shown it: listed by the
 * service under the key shown, not trusted yet, not removed by `roster`, under the known member shown (as the person or
 * agent shown), and with an id that is its key's hash. Otherwise nothing.
 */
export async function confirmable(shown: { id: string; publicKey: string; member: MemberBinding }, roster: SignedRoster | undefined,
  status: RoomStatus | undefined, trust: TrustedDevices): Promise<{ id: string; publicKey: string } | undefined> {
  const dev = status?.devices?.find(d => d.id === shown.id);
  if (!dev || dev.publicKey !== shown.publicKey || roster?.body.removed.some(r => r.id === dev.id) || trust.has(dev.id)) return undefined;
  // Under the member it was shown under (a known one), as the person or agent it was shown as.
  if (shown.member.memberId === undefined || !bindingHolds(shown.member, dev, status?.members, roster)) return undefined;
  if (await deriveDeviceId(dev.publicKey) !== dev.id) return undefined;
  return { id: dev.id, publicKey: dev.publicKey };
}

/**
 * The host's next roster for `status`, signed, when the room's devices or removals changed since `current` (or it is
 * due again, `refreshMs` after it was signed), with the comparison it made (`check`, kept for the next status). Nothing when this device would not be in
 * it, or nothing changed. The devices it lists are those of the roster before, under the member, role and operator it
 * gave them, plus the devices this device admitted (`vouches`); a device the roster revoked comes back only on a
 * decision made since.
 *
 * What the room service alone reports never calls for a roster by itself: a device's `wakeable` flag is carried on the
 * next roster signed for another reason (a membership change, a renewal), and a trusted device's encryption key changes
 * only to a binding that device signed under a newer version than the one this host trusts (an older or equal one the
 * service shows again is not a change). A removal the service reports counts only for a device this host trusts.
 * With `onlyMembership` (rosters wait for the service to take them), only a change of who is in the room, or of a
 * removal, is signed: not a renewal, not a new encryption key.
 */
export async function nextHostRoster(input: {
  roomId: string;
  deviceId: string;
  now: number;
  status: RoomStatus;
  current: SignedRoster | undefined;
  /** The rosters this device keeps (roster-stamp.ts stampAdmissions bounds the service's times at an upgrade by them). */
  kept?: readonly SignedRoster[];
  /** How often the host renews its roster even when nothing changed. */
  refreshMs: number;
  lastCheck: RosterCheck | undefined;
  trust: () => TrustedDevices;
  vouches: () => readonly Vouch[];
  vouchHolds: (v: Vouch, dev: ListedDevice, status: RoomStatus) => boolean;
  savePinnedVouches: () => Promise<void>;
  /** Devices this host asked the room service to remove (roster-trust.ts LocalRemoval): out whatever the service lists. */
  localRemovals?: readonly LocalRemoval[];
  /** Sign only a membership change (who is in the room, or a removal), while rosters wait for the room service. */
  onlyMembership?: boolean;
  /** Devices this host trusted under a roster it held (a certificate's included): a removal the service reports for one counts. */
  trustedBefore?: ReadonlySet<string>;
  encBindingCache: Map<string, boolean>;
  stats: { encVerify: number; canonicalCompare: number };
  /** This device's capability statement for its current encryption key (signed once per key by the caller). */
  ownCapability: () => Promise<DeviceCapability>;
  /** Capability statements checked before, so a status poll does not check every one again. */
  capCache?: Map<string, boolean>;
  /**
   * What new members can see as this device, the host, was asked to set it (roster-newcomers.ts); otherwise the roster
   * before's, and only what is sent after they join in a first roster. The room service's copy never decides it.
   */
  history?: NewcomerMode;
  /** Members the host chose to share the workspace with (roster-workspace.ts), at admission or later. */
  share?: ReadonlySet<string>;
  /** Maximum removal entries to retain in `RosterBody.removed` (default `MAX_ROSTER_REMOVED`). */
  maxRemoved?: number;
  /** Whether this host's keyring already completed a key turn for the removal entry. */
  isRemovedTurned?: (entry: RemovedRosterEntry) => boolean;
  /** Whether every current workspace holder has installed the key turn for the removal entry. */
  allHoldersInstalledRemoval?: (entry: RemovedRosterEntry) => boolean;
  /** Whether this host holds an active VFS or canvas revocation cutoff for `deviceId`. */
  hasRemovalCutoff?: (deviceId: string) => boolean;
  /** Whether this host's keyring already turned for a prior removal of `deviceId` (stops pruned formerDevices from re-entering). */
  wasDeviceTurned?: (deviceId: string) => boolean;
  /** Device ids pruned from `removed` by this host, so `status.formerDevices` never re-adds them. */
  prunedRemoved?: Set<string>;
  /** Signing function for the next roster (defaults to this browser device's `storage.sign`). */
  signFn?: SignFn;
  /**
   * When true, compare the would-be roster contents against `current` even when `current.body.host !== deviceId`
   * (same-member multi-device failover), so nothing is signed when nothing changed and `current` is fresh.
   */
  allowFailover?: boolean;
  /**
   * When true, sign as an eligible room admin (`body.by = deviceId`, keeping `body.host === current.body.host` and
   * `body.admins === current.body.admins`, preserving every existing host/admin device and ADK verbatim).
   */
  asAdmin?: boolean;
  /**
   * Optional hook invoked right before signing when a change/refresh IS due: returning true defers signing (used by
   * online-host failover/admin debounce so a co-publisher avoids pointless ping-pong while `prev.host` is online).
   */
  shouldDefer?: () => boolean;
}): Promise<{ roster?: SignedRoster; check?: RosterCheck; deferred?: true }> {
  const { roomId, deviceId, now, status } = input;
  const currentRoster = input.current;
  const asAdmin = !!input.asAdmin;
  if (asAdmin && !currentRoster) return {};
  const compareCurrent = !!currentRoster && (currentRoster.body.host === deviceId || !!input.allowFailover || asAdmin);
  const protectedMembers = asAdmin && currentRoster
    ? new Set<string>([...(rosterHostMember(currentRoster.body) ? [rosterHostMember(currentRoster.body)!] : []), ...(currentRoster.body.admins ?? [])])
    : undefined;
  const adminSelfMemberId = asAdmin && currentRoster
    ? currentRoster.body.devices.find(d => d.id === deviceId)?.memberId
    : undefined;
  const prevProtectedActive = new Map<string, RosterEntry>();
  const prevProtectedWaiting = new Map<string, RosterEntry>();
  if (protectedMembers && currentRoster) {
    for (const d of currentRoster.body.devices) {
      if (protectedMembers.has(d.memberId)) prevProtectedActive.set(d.id, d);
    }
    for (const d of currentRoster.body.waiting ?? []) {
      if (protectedMembers.has(d.memberId)) prevProtectedWaiting.set(d.id, d);
    }
  }
  // Nothing to do when the room's devices and removals are as the host last compared them, and the roster is not due.
  const devicesSig = (status.devices || []).map(d => {
    const m = status.members?.find(member => member.id === d.memberId);
    return `${d.id}|${d.publicKey}|${d.enc ?? ''}|${d.encVersion ?? ''}|${d.encSig ?? ''}|${d.memberId}|${d.wakeable ? 1 : 0}|${m?.role ?? ''}|${m?.operatorId ?? ''}|${d.cap ? `${d.cap.level}:${d.cap.at}:${d.cap.sig}` : ''}`;
  }).join('\n') + (status.memberAdks?.length ? `\n#adks\n${status.memberAdks.map(a => `${a.memberId}|${a.adk}|${a.by}|${a.sig}`).join('\n')}` : '');
  const localRemovals = input.localRemovals ?? [];
  const removedSig = [...(status.formerDevices || []).map(f => `${f.id}|${f.retiredAt ?? ''}|${f.revoked ? 1 : 0}`), ...localRemovals.map(r => `local|${r.id}|${r.at}`)].join('\n');
  const vouchesSig = input.vouches().map(v => `${v.at}|${v.device?.id ?? ''}|${v.device?.publicKey ?? ''}|${v.decided ? 1 : 0}|${v.bound ? 1 : 0}|${v.workspace ? 1 : 0}|${v.history ? 1 : 0}`).join('\n');
  const trustSig = input.trust().entries.map(e => `${e.id}|${e.sign}|${e.memberId}|${e.role}|${e.operatorId ?? ''}`).join('\n');
  // A roster signed ahead of this clock (a host clock that ran ahead) is replaced too, so its `at` comes back.
  const stale = !currentRoster || now - currentRoster.body.at >= input.refreshMs || currentRoster.body.at - now > ROSTER_MAX_AHEAD_MS;
  const onlyMembership = !!input.onlyMembership;
  const last = input.lastCheck;
  const mode = input.history ?? newcomerMode(currentRoster);
  // Shares asked for later, and those ticked at an admission this device made, by the device until it is listed.
  const share = new Set([...input.share ?? [], ...input.vouches().flatMap(v => v.workspace && v.device ? [DEVICE_SHARE + v.device.id] : [])]);
  const historySame = !!currentRoster && newcomerMode(currentRoster) === mode
    // A share is pending while the member is in the room without the workspace (one who departed has none to share); one
    // asked for by device, once the roster lists the device (until then its listing brings the next roster anyway).
    && ![...shareMembers(share, currentRoster.body.devices)].some(id => currentRoster.body.memberJoins?.some(j => j.id === id && !j.left && !j.workspace));
  if (compareCurrent && historySame && last && last.rosterSig === currentRoster.signature
    && last.devicesSig === devicesSig && last.removedSig === removedSig && last.vouchesSig === vouchesSig && last.trustSig === trustSig
    && last.onlyMembership === onlyMembership && last.sameDevices && !stale) return {};
  const entries: RosterEntry[] = [];
  if (protectedMembers) {
    // Admin co-publishers preserve every existing host and admin device entry verbatim (never removing or altering).
    for (const prevDev of prevProtectedActive.values()) entries.push(prevDev);
    for (const prevDev of prevProtectedWaiting.values()) entries.push(prevDev);
  }
  for (const dev of status.devices || []) {
    if (prevProtectedActive.has(dev.id) || prevProtectedWaiting.has(dev.id)) continue;
    // A device this host trusts keeps the encryption key it trusts it with, unless the device signed a binding under a
    // newer version: a binding the service shows again (an older one, or the same one signed again) changes nothing.
    const trusted = input.trust().get(dev.id);
    const trustedEnc = trusted && trusted.sign === dev.publicKey && trusted.enc && trusted.encVersion && trusted.encSig
      ? { enc: trusted.enc, encVersion: trusted.encVersion, encSig: trusted.encSig } : undefined;
    let enc: { enc: string; encVersion: number; encSig: string } | undefined;
    if (dev.enc && dev.encVersion && dev.encSig && (!trustedEnc || dev.encVersion > trustedEnc.encVersion)) {
      const encCacheKey = `${dev.id}|${dev.enc}|${dev.encVersion}|${dev.encSig}|${dev.publicKey}`;
      let okWild = input.encBindingCache.get(encCacheKey);
      if (okWild === undefined) {
        input.stats.encVerify++;
        const okRoom = await verifyEncBinding(dev.publicKey, { room: roomId, deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
        okWild = okRoom || await verifyEncBinding(dev.publicKey, { room: '*', deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
        if (input.encBindingCache.size >= 512) input.encBindingCache.clear();
        input.encBindingCache.set(encCacheKey, okWild);
      }
      if (okWild) enc = { enc: dev.enc, encVersion: dev.encVersion, encSig: dev.encSig };
    }
    enc ??= trustedEnc;
    if (!enc) continue;
    // A device the roster removed, revoked or not, is listed again only when the host decided on its request again, from
    // this device, since the removal: the service listing it once more, or naming it in a link's answer, does not undo a
    // removal. Whether a removal was a revocation is never asked here: a service that reports a revoked device as one
    // that left changes nothing.
    const removedOnceAt = currentRoster?.body.removed.find(r => r.id === dev.id)?.at;
    if (removedOnceAt !== undefined && !input.vouches().some(v => v.decided && v.device?.id === dev.id && v.device.publicKey === dev.publicKey && v.at > removedOnceAt)) continue;
    // Likewise a device this host asked the service to remove, whether or not the service did.
    const askedAt = localRemovals.find(r => r.id === dev.id)?.at;
    if (askedAt !== undefined && dev.id !== deviceId && !input.vouches().some(v => v.decided && v.device?.id === dev.id && v.device.publicKey === dev.publicKey && v.at > askedAt)) continue;
    // A device the roster did not list before comes in on an admission of this device's own (vouch) or on a
    // certificate this device accepted (another device of the host's, or the person or operator it belongs to,
    // checked its key): the room service listing a device adds none. The first roster lists what the service
    // reports, which is the trust it starts from.
    // A device this device already trusts (the roster lists it, or a certificate it accepted does) keeps the member,
    // role and operator the roster or certificate gives it, whatever the service lists it under now. A new one comes
    // in only under the member it was admitted as (vouchHolds), and one the roster removed only on an admission made
    // since. Only the first roster, and this device itself, take the service's record.
    // Devices the roster lists or keeps waiting for a capability keep their binding; others as a certificate gives it.
    const known = (currentRoster ? rosterKnown(currentRoster.body).find(e => e.id === dev.id) : undefined) ?? input.trust().get(dev.id);
    const removedAt = currentRoster?.body.removed.find(r => r.id === dev.id)?.at;
    let binding: { memberId: string; role: 'human' | 'agent'; operatorId?: string } | undefined;
    if (known && known.sign === dev.publicKey && removedAt === undefined) binding = { memberId: known.memberId, role: known.role, ...(known.operatorId ? { operatorId: known.operatorId } : {}) };
    else if (dev.id === deviceId || input.vouches().some(v => (removedAt === undefined || v.at > removedAt) && input.vouchHolds(v, dev, status))) {
      const member = status.members?.find(m => m.id === dev.memberId);
      binding = { memberId: dev.memberId, role: member?.role === 'agent' ? 'agent' : 'human', ...(member?.operatorId ? { operatorId: member.operatorId } : {}) };
    }
    if (!binding) continue;
    // An admin may never add a new device under the host member or another admin member.
    if (protectedMembers && protectedMembers.has(binding.memberId) && binding.memberId !== adminSelfMemberId) continue;
    await input.savePinnedVouches();
    entries.push({
      id: dev.id,
      sign: dev.publicKey,
      ...enc,
      ...binding,
      ...(dev.wakeable ? { wakeable: true as const } : {}),
    });
  }
  if (!entries.some(e => e.id === deviceId)) return {};
  entries.sort((a, b) => a.id.localeCompare(b.id));
  // Admission times: carried from the roster before, the host's clock for a device it lists now for the first time,
  // the service's time only for the first roster and the first one that carries them (roster-stamp.ts).
  const clockWarning = hostClockWarning(currentRoster, now);
  if (clockWarning) console.warn(clockWarning);
  if (!(now < MAX_ROSTER_TIME)) return {};
  const stamped = stampAdmissions(entries, { current: currentRoster, now, serviceTime: e => memberJoinedAt(status, e.memberId), kept: input.kept ?? [] });
  // The member record never drops anyone: once it is full, a new member stays out (nextMemberJoins). A member left with
  // no device departs in this roster, and a device listed under its id later starts a new membership.
  const ownerMemberId = asAdmin && currentRoster
    ? rosterHostMember(currentRoster.body)
    : (stamped.find(e => e.id === deviceId)?.memberId ?? status.ownerId);
  const recorded = stamped.some(e => e.admittedAt !== undefined)
    ? nextMemberJoins(currentRoster, stamped, ownerMemberId, { at: freshAdmissionTime(currentRoster, now) }) : undefined;
  if (recorded) {
    recorded.memberJoins = withWorkspace(currentRoster, recorded.memberJoins, mode === 'since', shareMembers(share, recorded.entries));
    // Read now, with the devices this roster adds: an admission's tick counts in the roster that takes it up, or never.
    const earlier = input.vouches().flatMap(v => v.history && v.device ? [DEVICE_SHARE + v.device.id] : []);
    recorded.memberJoins = withEarlier(currentRoster, recorded.memberJoins, shareMembers(earlier, recorded.entries));
  }
  if (recorded?.refused.length) console.warn(`The roster records ${MAX_ROSTER_MEMBERS} members, its most: not listing new member(s) ${recorded.refused.map(id => id.slice(0, 8)).join(', ')}.`);
  entries.splice(0, entries.length, ...(recorded?.entries ?? stamped));
  if (!entries.some(e => e.id === deviceId)) return {};
  // Capabilities (relay-crypto.ts, DeviceCapability): this device's own, signed here; another's as its record relays
  // it, checked against its key. A device without one at the required level waits (RosterBody.waiting) with its time
  // and member kept, and is listed again, without a new admission, once it presents one.
  const ownCap = await input.ownCapability();
  const nonProtectedEntries = protectedMembers
    ? entries.filter(e => !prevProtectedActive.has(e.id) && !prevProtectedWaiting.has(e.id))
    : entries;
  const split = await splitByCapability(nonProtectedEntries, {
    roomId, current: currentRoster, ...(input.capCache ? { cache: input.capCache } : {}),
    offered: id => (id === deviceId ? ownCap : status.devices?.find(d => d.id === id)?.cap),
  });
  if (protectedMembers) {
    split.devices = [...split.devices, ...prevProtectedActive.values()].sort((a, b) => a.id.localeCompare(b.id));
    split.waiting = [...split.waiting, ...prevProtectedWaiting.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  if (!split.devices.some(e => e.id === deviceId)) return {};

  const activeIds = new Set(entries.map(e => e.id));
  const removedMap = new Map<string, RemovedRosterEntry>();
  for (const prev of currentRoster?.body.removed || []) {
    if (!activeIds.has(prev.id)) removedMap.set(prev.id, prev);
  }
  for (const former of status.formerDevices || []) {
    // Only for a device this host trusts or admitted, or one a roster named removed: a removal the service reports for an id it
    // made up would otherwise be a change the service alone calls for. The first roster takes what the service reports.
    const listedInCurrent = !!currentRoster && rosterKnown(currentRoster.body).some(d => d.id === former.id);
    const activeTrust = input.trust().has(former.id);
    const vouched = input.vouches().some(v => v.device?.id === former.id);
    // A device whose removal was already turned and pruned from `removed` is not re-added from `formerDevices` unless
    // it was listed again since (listedInCurrent / activeTrust / vouched).
    const alreadyPruned = !removedMap.has(former.id) && !listedInCurrent && !activeTrust && !vouched
      && (!!input.prunedRemoved?.has(former.id) || !!input.wasDeviceTurned?.(former.id));
    const knownHere = !alreadyPruned && (!currentRoster || removedMap.has(former.id) || listedInCurrent || activeTrust
      || !!input.trustedBefore?.has(former.id) || vouched);
    if (!activeIds.has(former.id) && knownHere) {
      // The time of a removal is this host's own, from the first roster it records it in, and kept after: never the
      // service's `retiredAt`, which a service could backdate to before an admission and so undo the removal. A removal
      // the roster made a revocation stays one.
      const kept = removedMap.get(former.id);
      removedMap.set(former.id, {
        id: former.id,
        at: kept?.at ?? now,
        revoked: !!former.revoked || !!kept?.revoked,
        // Round 10: a removal this host names first carries `cut` (its key turn signs the removal's cutoff); kept after.
        ...(!kept || kept.cut ? { cut: true as const } : {}),
        // Its member as this host's roster (listed or waiting) or trust gave it, never the service's former-device record.
        ...(kept ? removedMemberOf(kept.memberId ? { memberId: kept.memberId, role: kept.person ? 'human' : 'agent' } : undefined)
          : removedMemberOf((currentRoster ? rosterKnown(currentRoster.body) : []).find(d => d.id === former.id) ?? input.trust().get(former.id))),
      });
    }
  }
  // A removal this host/admin asked for is named as one (a revocation: the device signs nothing more) whatever the service says.
  for (const asked of localRemovals) {
    if (activeIds.has(asked.id) || asked.id === deviceId) continue;
    const kept = removedMap.get(asked.id);
    const listedEntry = (currentRoster ? rosterKnown(currentRoster.body) : []).find(d => d.id === asked.id) ?? input.trust().get(asked.id);
    const memberId = kept?.memberId ?? listedEntry?.memberId;
    if (protectedMembers && memberId && protectedMembers.has(memberId)) continue;
    const member = kept?.memberId ? removedMemberOf({ memberId: kept.memberId, role: kept.person ? 'human' : 'agent' })
      : removedMemberOf(listedEntry);
    removedMap.set(asked.id, { id: asked.id, at: kept?.at ?? Math.min(asked.at, now), revoked: true, ...(!kept || kept.cut ? { cut: true as const } : {}), ...member });
  }
  // Bound the signed `removed` list: keep unturned removals, active local removals, and entries still listed by the
  // service or awaiting holder installs first; evict oldest settled entries once over MAX_ROSTER_REMOVED (#422).
  const pinnedRemovedIds = new Set<string>();
  for (const asked of localRemovals) pinnedRemovedIds.add(asked.id);
  for (const dev of status.devices || []) {
    if (!activeIds.has(dev.id)) pinnedRemovedIds.add(dev.id);
  }
  const { kept: removed, pruned: prunedEntries } = pruneRemovedEntries([...removedMap.values()], {
    ...(input.maxRemoved !== undefined ? { maxRemoved: input.maxRemoved } : {}),
    ...(input.isRemovedTurned ? { isTurned: input.isRemovedTurned } : {}),
    ...(input.allHoldersInstalledRemoval ? { allHoldersInstalled: input.allHoldersInstalledRemoval } : {}),
    ...(input.hasRemovalCutoff ? { hasCutoff: input.hasRemovalCutoff } : {}),
    pinnedIds: pinnedRemovedIds,
  });
  if (input.prunedRemoved && prunedEntries.length > 0) {
    if (input.prunedRemoved.size > 4096) input.prunedRemoved.clear();
    for (const p of prunedEntries) input.prunedRemoved.add(p.id);
  }

  // Collect verified member ADKs: carry forward existing ADKs only while their signing device (`by`) is still an
  // active human device of that member (so every roster stays independently verifiable by newcomers), and fold newly
  // signed ADKs from `status.memberAdks` verified against a listed human device of that member.
  const activeHumanDevices = new Map(split.devices.filter(d => d.role === 'human').map(d => [d.id, d]));
  const adkMap = new Map<string, MemberAdk>();
  for (const prev of currentRoster?.body.memberAdks ?? []) {
    const byDev = activeHumanDevices.get(prev.by);
    if (byDev && byDev.memberId === prev.memberId) adkMap.set(prev.memberId, prev);
  }
  for (const candidate of status.memberAdks ?? []) {
    if (!isValidMemberAdkShape(candidate)) continue;
    if (protectedMembers && protectedMembers.has(candidate.memberId) && candidate.memberId !== adminSelfMemberId) continue;
    if (protectedMembers && adkMap.has(candidate.memberId)) continue;
    const byDev = activeHumanDevices.get(candidate.by);
    if (!byDev || byDev.memberId !== candidate.memberId) continue;
    const prev = adkMap.get(candidate.memberId);
    if (prev && prev.adk === candidate.adk && prev.by === candidate.by && prev.sig === candidate.sig) continue;
    if (await verifyMemberAdk(byDev.sign, roomId, candidate)) {
      adkMap.set(candidate.memberId, { memberId: candidate.memberId, adk: candidate.adk, by: candidate.by, sig: candidate.sig });
    }
  }
  const memberAdks = [...adkMap.values()].sort((a, b) => a.memberId.localeCompare(b.memberId));

  // Room admins: preserved verbatim on admin-signed rosters; on host-signed rosters, carried forward while filtering
  // out the host member or any admin whose last non-delegated human device departed/was removed.
  const nextHostDeviceId = asAdmin && currentRoster ? currentRoster.body.host : deviceId;
  const nextHostMemberId = split.devices.find(d => d.id === nextHostDeviceId)?.memberId;
  const carriedAdmins = asAdmin
    ? (currentRoster?.body.admins?.length ? [...currentRoster.body.admins] : undefined)
    : (() => {
        const prev = currentRoster?.body.admins;
        if (!prev?.length) return undefined;
        const kept = prev.filter(id => id !== nextHostMemberId && split.devices.some(d => d.memberId === id && d.role === 'human' && !d.cert));
        return kept.length ? kept : undefined;
      })();

  let sameDevices = false;
  let check: RosterCheck | undefined;
  if (compareCurrent) {
    if (last
      && last.rosterSig === currentRoster.signature
      && last.devicesSig === devicesSig
      && last.removedSig === removedSig
      && last.vouchesSig === vouchesSig
      && last.trustSig === trustSig
      && last.onlyMembership === onlyMembership) {
      sameDevices = last.sameDevices;
    } else {
      input.stats.canonicalCompare++;
      // Who is in the room (listed or waiting for a capability), the removals and the member record, call for a roster;
      // a new encryption key or capability statement too unless `onlyMembership`; `wakeable` never does (it rides on
      // the next one).
      const sameMembership = currentRoster.body.devices.map(placeOf).join('\n') === split.devices.map(placeOf).join('\n')
        && (currentRoster.body.waiting ?? []).map(placeOf).join('\n') === split.waiting.map(placeOf).join('\n')
        && canonicalJson(currentRoster.body.removed) === canonicalJson(removed)
        && canonicalJson(currentRoster.body.memberJoins ?? null) === canonicalJson(recorded?.memberJoins ?? null)
        && canonicalJson(currentRoster.body.memberAdks ?? null) === canonicalJson(memberAdks.length ? memberAdks : null)
        && canonicalJson(currentRoster.body.admins ?? null) === canonicalJson(carriedAdmins ?? null);
      sameDevices = sameMembership && (onlyMembership || (canonicalJson(currentRoster.body.devices.map(signedOf)) === canonicalJson(split.devices.map(signedOf))
        && canonicalJson((currentRoster.body.waiting ?? []).map(signedOf)) === canonicalJson(split.waiting.map(signedOf))));
      check = { rosterSig: currentRoster.signature, devicesSig, removedSig, vouchesSig, trustSig, sameDevices, onlyMembership };
    }
  }
  if (sameDevices && historySame && !stale) return check ? { check } : {};
  if (input.shouldDefer?.()) return { ...(check ? { check } : {}), deferred: true };

  const body: RosterBody = {
    v: 1,
    room: roomId,
    version: (currentRoster?.body.version ?? 0) + 1,
    prev: currentRoster ? await hashRosterBody(currentRoster.body) : '',
    // This device's clock, even behind the roster before: admission times, not `at`, carry the order.
    at: rosterSignedAt(now),
    host: nextHostDeviceId,
    devices: split.devices,
    removed,
    ...(recorded ? { memberJoins: recorded.memberJoins } : {}),
    ...(split.waiting.length ? { waiting: split.waiting } : {}),
    ...newcomerFields(currentRoster, mode, now),
    ...(memberAdks.length ? { memberAdks } : {}),
    ...(carriedAdmins?.length ? { admins: carriedAdmins } : {}),
  };
  const roster = await signRoster(body, input.signFn ?? sign, asAdmin ? { by: deviceId } : undefined);
  return { roster, ...(check ? { check } : {}) };
}

/**
 * Picks the best eligible target device of `targetMemberId` from `current` for a host transfer:
 * MUST be an active non-delegated (`!d.cert`) human (`d.role === 'human'`) entry in `current.body.devices`.
 * Prefers a device present in `statusDevices` that is online (`session`), capable (`cap`), and failover-ready.
 */
export function pickHostTransferTarget(
  current: SignedRoster,
  targetMemberId: string,
  statusDevices?: readonly (Pick<BrowserDevice, 'id' | 'memberId' | 'hostFailover'> & { session?: string; online?: boolean })[],
): RosterEntry | undefined {
  const candidates = current.body.devices.filter(
    d => d.memberId === targetMemberId && d.role === 'human' && !d.cert,
  );
  if (!candidates.length) return undefined;
  const liveById = new Map((statusDevices ?? []).map(d => [d.id, d]));
  const present = statusDevices
    ? candidates.filter(d => {
      const live = liveById.get(d.id);
      return !!live && live.memberId === targetMemberId;
    })
    : candidates;
  if (statusDevices && !present.length) return undefined;
  const pool = present.length ? present : candidates;
  const score = (d: RosterEntry): number => {
    const live = liveById.get(d.id);
    const online = Boolean(live?.session || live?.online);
    return (online ? 4 : 0) + (d.cap ? 2 : 0) + (live?.hostFailover ? 1 : 0);
  };
  return [...pool].sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))[0];
}

/** Roster version N+1 of `current`, signed by `newHostDeviceId` (same host member), claiming host via #363/#494 failover. */
export async function hostFailoverRoster(
  roomId: string,
  current: SignedRoster,
  newHostDeviceId: string,
  now: number,
  signFn: SignFn = sign,
): Promise<SignedRoster> {
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version: current.body.version + 1,
    prev: await hashRosterBody(current.body),
    at: rosterSignedAt(now),
    host: newHostDeviceId,
    devices: current.body.devices,
    removed: current.body.removed,
    ...(current.body.memberJoins ? { memberJoins: current.body.memberJoins } : {}),
    ...(current.body.waiting?.length ? { waiting: current.body.waiting } : {}),
    ...newcomerFields(current, newcomerMode(current), now),
    ...(current.body.memberAdks?.length ? { memberAdks: current.body.memberAdks } : {}),
    ...(current.body.admins?.length ? { admins: current.body.admins } : {}),
  };
  return signRoster(body, signFn);
}

/** Roster version N+1 of `current`, signed by this device (its host), handing the room to `newHostDeviceId`. */
export async function hostTransferRoster(
  roomId: string,
  current: SignedRoster,
  newHostDeviceId: string,
  now: number,
  signFn: SignFn = sign,
): Promise<SignedRoster> {
  const newHostMemberId = current.body.devices.find(d => d.id === newHostDeviceId)?.memberId;
  const nextAdmins = current.body.admins?.filter(id => id !== newHostMemberId);
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version: current.body.version + 1,
    prev: await hashRosterBody(current.body),
    at: rosterSignedAt(now),
    host: newHostDeviceId,
    devices: current.body.devices,
    removed: current.body.removed,
    ...(current.body.memberJoins ? { memberJoins: current.body.memberJoins } : {}),
    ...(current.body.waiting?.length ? { waiting: current.body.waiting } : {}),
    ...newcomerFields(current, newcomerMode(current), now),
    ...(current.body.memberAdks?.length ? { memberAdks: current.body.memberAdks } : {}),
    ...(nextAdmins?.length ? { admins: nextAdmins } : {}),
  };
  return signRoster(body, signFn, { transfer: true });
}

/** Roster version N+1 of `current`, signed by its host, setting `body.admins` to `adminIds` (omitted when empty). */
export async function setAdminsRoster(
  roomId: string,
  current: SignedRoster,
  adminIds: readonly string[],
  now: number,
  signFn: SignFn = sign,
): Promise<SignedRoster> {
  const sorted = [...adminIds].sort();
  const body: RosterBody = {
    v: 1,
    room: roomId,
    version: current.body.version + 1,
    prev: await hashRosterBody(current.body),
    at: rosterSignedAt(now),
    host: current.body.host,
    devices: current.body.devices,
    removed: current.body.removed,
    ...(current.body.memberJoins ? { memberJoins: current.body.memberJoins } : {}),
    ...(current.body.waiting?.length ? { waiting: current.body.waiting } : {}),
    ...newcomerFields(current, newcomerMode(current), now),
    ...(current.body.memberAdks?.length ? { memberAdks: current.body.memberAdks } : {}),
    ...(sorted.length ? { admins: sorted } : {}),
  };
  return signRoster(body, signFn);
}

/** How long a device keeps certifying an admission the host's roster has not taken up yet. */
const VOUCH_TTL_MS = 14 * 24 * 3_600_000;

/**
 * Certifies the devices this device admitted (`vouches`) that the host's roster does not list yet, against that roster,
 * and hands each certificate over (`deliver`) for the room service to carry. First an agent link is matched to the agent
 * that proves it holds the link's secret, and admissions the roster took up, or that lapsed, are dropped (`setVouches`).
 * Only a human device the roster itself lists certifies: the host's devices any device they admitted, anyone else only
 * keys it checked itself (`bound`), and only its own devices and agents. `live` says whether to go on: the page still
 * runs and the roster is still the one verified.
 */
export async function certifyAdmitted(input: {
  roomId: string;
  deviceId: string;
  roster: SignedRoster;
  status: RoomStatus;
  now: number;
  vouches: () => Vouch[];
  setVouches: (kept: Vouch[]) => void;
  saveVouches: () => Promise<void>;
  proves: (key: string | undefined, publicKey: string, proof: string | undefined) => Promise<boolean>;
  live: () => boolean;
  trust: () => TrustedDevices;
  vouchHolds: (v: Vouch, dev: ListedDevice, status: RoomStatus) => boolean;
  savePinnedVouches: () => Promise<void>;
  certified: Set<string>;
  signFn: SignFn;
  deliver: (entry: RosterEntry) => Promise<unknown>;
  /**
   * Ends the removals this device recorded before an admission the roster took up (`noteRemoval`), and stores that,
   * before the admission is dropped: the admission was what kept them from applying, and a removal decision is applied
   * once. A removal recorded after the admission stays.
   */
  endRemovalsBefore?: (admitted: ReadonlyArray<{ id: string; at: number }>) => Promise<void>;
  /** Optional per-member limiter on distinct device certifications over time for non-host certifiers (#422). */
  certLimiter?: MemberCertLimiter;
}): Promise<void> {
  const { roomId, roster, status, now, certified } = input;
  const self = roster.body.devices.find(d => d.id === input.deviceId);
  let changed = false;
  // An agent link is matched to the agent of this person's whose key proves it holds the link's secret (join-proof.ts):
  // never by name or time, which the room service controls. A link without a secret (made before links had one)
  // matches nothing, and its agent waits for the host.
  for (const v of input.vouches()) {
    if (!v.agentLink?.key || v.device) continue;
    const link = v.agentLink;
    for (const d of status.devices ?? []) {
      const member = status.members?.find(m => m.id === d.memberId);
      if (!member || member.role !== 'agent' || member.operatorId !== status.memberId) continue;
      if (link.replaceMemberId && member.id !== link.replaceMemberId) continue;
      if (input.vouches().some(o => o.device?.id === d.id)) continue;
      if (roster.body.devices.some(e => e.id === d.id) || roster.body.removed.some(e => e.id === d.id)) continue;
      if (!await input.proves(link.key, d.publicKey, d.joinProof)) continue;
      v.device = { id: d.id, publicKey: d.publicKey };
      v.member = { memberId: d.memberId, role: 'agent', operatorId: status.memberId! };
      v.bound = true;
      changed = true;
      break;
    }
  }
  // Taken up: the roster knows the device under the admitted key, listed or kept waiting for a capability, and names no
  // removal of it since the admission. A readmitted device that waits so ends its removal at once, rather than only while
  // its vouch outlives the waiting (VOUCH_TTL_MS). The host lists or keeps waiting only devices it listed before or
  // admitted itself, never one the room service lists; and only a decision dated after a removal ends it.
  const takenUp = input.vouches().flatMap(v => v.decided && v.device
    && rosterKnown(roster.body).some(d => d.id === v.device!.id && d.sign === v.device!.publicKey)
    && !roster.body.removed.some(r => r.id === v.device!.id && r.at >= v.at) ? [{ id: v.device.id, at: v.at }] : []);
  if (takenUp.length && input.endRemovalsBefore) {
    try { await input.endRemovalsBefore(takenUp); }
    catch { return; } // The admission still cancels the old removal. Keep it until a later status can save the cleanup.
  }
  const kept = input.vouches().filter(v => {
    if (now - v.at > VOUCH_TTL_MS) return false;
    if (!v.device) return v.agentLink!.until > now;
    // Kept while the roster does not list the device, unless it was removed after this admission.
    return !roster.body.devices.some(d => d.id === v.device!.id) && !roster.body.removed.some(r => r.id === v.device!.id && r.at >= v.at);
  });
  if (kept.length !== input.vouches().length) { input.setVouches(kept); changed = true; }
  if (changed) await input.saveVouches();
  const hostMember = roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
  if (!self || self.cert || self.role !== 'human') return;
  // The room service already holds a newer roster than this device verified: a certificate made now is behind it, and
  // the service would only refuse it. It is made once this device takes that roster (certificateLapsed).
  if (servedAhead(status, roster)) return;
  const host = self.memberId === hostMember;
  const isAdmin = Boolean(roster.body.admins?.includes(self.memberId));
  const privileged = host || isAdmin;
  if (!privileged && !input.vouches().some(v => v.bound && v.device)) return;
  const base = { version: roster.body.version, hash: await hashRosterBody(roster.body) };
  for (const v of input.vouches()) {
    if (!v.device || !input.live()) continue;
    const dev = status.devices?.find(d => d.id === v.device!.id && d.publicKey === v.device!.publicKey);
    if (!dev?.enc || !dev.encVersion || !dev.encSig || input.trust().has(dev.id)) continue;
    // A removed device comes back only in the host's next roster: no certificate stands for one (roster-crypto.ts).
    if (roster.body.removed.some(r => r.id === dev.id)) continue;
    // Only under the member it was admitted as: a device re-presented under another member, role or operator is not.
    if (!input.vouchHolds(v, dev, status)) continue;
    await input.savePinnedVouches();
    const member = status.members?.find(m => m.id === dev.memberId);
    // An admin may certify newcomers/regular members/own companions/agents, never devices claiming host or another admin.
    if (isAdmin && !host && (dev.memberId === hostMember || (dev.memberId !== self.memberId && roster.body.admins?.includes(dev.memberId)))) continue;
    // Someone who is neither host nor admin certifies only keys it checked itself, and only its own devices and agents.
    if (!privileged && (!v.bound || (dev.memberId !== self.memberId && !(member?.role === 'agent' && member.operatorId === self.memberId)))) continue;
    const role: 'human' | 'agent' = member?.role === 'agent' ? 'agent' : 'human';
    const done = `${dev.id}|${roster.body.version}|${dev.encSig}`;
    if (certified.has(done)) continue;
    // Per-member certification rate limit for non-host members (#422): keeps the vouch for retry after the window.
    if (!host && input.certLimiter && !input.certLimiter.allow(self.memberId, dev.id, now)) continue;
    const bound = await verifyEncBinding(dev.publicKey, { room: roomId, deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig)
      || await verifyEncBinding(dev.publicKey, { room: '*', deviceId: dev.id, enc: dev.enc, encVersion: dev.encVersion }, dev.encSig);
    if (!bound) continue;
    const entry: RosterEntry = {
      id: dev.id, sign: dev.publicKey, enc: dev.enc, encVersion: dev.encVersion, encSig: dev.encSig, memberId: dev.memberId, role,
      ...(member?.operatorId ? { operatorId: member.operatorId } : {}),
      ...(dev.wakeable ? { wakeable: true as const } : {}),
    };
    const cert = await signDelegatedEntry(input.signFn, roomId, entry, input.deviceId, base);
    if (!input.live()) return;
    try {
      await input.deliver({ ...entry, cert });
      if (!host && input.certLimiter) input.certLimiter.record(self.memberId, dev.id, now);
      certified.add(done);
      if (certified.size > 512) certified.clear();
    } catch (error) {
      // Lapsed (the host published a newer roster meanwhile): nothing went wrong, and nothing more goes under this
      // roster; the certificate is made again, once, against the roster this device takes next. Anything else is
      // retried on a later status.
      if (certificateLapsed(error)) { certified.add(done); return; }
    }
  }
}

/** Whether the room service's own roster (`status.roster`) is newer than `roster`, the one this device verified. */
const servedAhead = (status: RoomStatus, roster: SignedRoster) => {
  const served = (status.roster as { body?: { version?: unknown } } | undefined)?.body?.version;
  return typeof served === 'number' && served > roster.body.version;
};

/**
 * Whether the room service refused a certificate (`roster-delegate`) because it was made against a roster older than the
 * one the service holds: answered 400 "Delegated entry was made for roster version N, not M" (roster-crypto.ts) or 409
 * `stale-roster`. That is a certificate that lapsed, not an error.
 */
export function certificateLapsed(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (e?.code === 'stale-roster') return true;
  const message = typeof e?.message === 'string' ? e.message : '';
  return /^Delegated entry was made for roster version \d+, not \d+/.test(message) || /^A newer roster was already published\./.test(message);
}

/**
 * Keeps `queue` as the rosters this device signed that the room service has not taken yet (`roster-unpublished:`), in
 * memory only once written: a roster is kept before anything uses it, so a reload, or a tab that takes the room over,
 * finds it again (Peers.load) and never signs that version a second time. Throws when it cannot be written.
 */
async function keepUnpublished(p: BrowserPeers, queue: SignedRoster[]): Promise<void> {
  await p['put'](queue.length ? [[p['unpublishedKey'], queue]] : [], queue.length ? [] : [p['unpublishedKey']]);
  p['unpublished'] = queue;
  if (!queue.length) p['unpublishedTries'] = 0;
}

/** Drops the rosters the room service took (and every one before them): kept in memory even if the write fails. */
async function delivered(p: BrowserPeers, queue: SignedRoster[]): Promise<void> {
  if (queue.length === p['unpublished'].length) return;
  await keepUnpublished(p, queue).catch(() => {
    p['unpublished'] = queue;
    if (!queue.length) p['unpublishedTries'] = 0;
  });
}

/**
 * Whether `got`, what the room service answered or serves, shows it holds `step`, which this device signed: `step`
 * itself (its body, signature and head), a roster that verifies as the one after it (this device's next, or the new
 * host's after a handoff), or the very roster this device holds past it (taken on a chain it verified from `step`). A
 * version alone proves nothing: a service that only names a higher one has not taken anything.
 */
export async function holds(p: BrowserPeers, got: unknown, step: SignedRoster): Promise<boolean> {
  if (!isPlainObject(got) || !isPlainObject(got.body) || typeof got.body.version !== 'number' || typeof got.signature !== 'string') return false;
  const roster = got as SignedRoster, version = roster.body.version;
  try {
    if (version === step.body.version) return roster.signature === step.signature && roster.head === step.head && await hashRosterBody(roster.body) === await hashRosterBody(step.body);
    if (version === step.body.version + 1) return (await verifyRoster(roster, { roomId: p['roomId'], previous: step })).ok;
    const held = p['verifiedRoster'];
    return version > step.body.version && !!held && held.body.version === version && held.signature === roster.signature
      && await hashRosterBody(held.body) === await hashRosterBody(roster.body);
  } catch { return false; }
}

/**
 * Sends the rosters this device signed that the room service has not taken yet, in order, one at a time, until it has
 * them all or refuses one (counted in `unpublishedTries`, sent again on the next pass). Delivery only: what the service
 * answers is never adopted from here, the host adopted each one when it signed it. A roster the service already serves,
 * or has verifiably gone past (holds), is taken as delivered.
 */
async function deliverUnpublished(p: BrowserPeers, served: SignedRoster | undefined): Promise<void> {
  let queue = p['unpublished'];
  if (!queue.length) return;
  for (let i = queue.length - 1; served && i >= 0; i--) {
    if (!await holds(p, served, queue[i])) continue;
    await delivered(p, queue = queue.slice(i + 1));
    break;
  }
  for (const step of queue) {
    let answer: RoomStatus | undefined;
    try {
      answer = answerFields('roster-publish', { roster: step }, await p['api'].command('roster-publish', p['roomId'], { roster: step })) as RoomStatus;
    } catch {
      p['unpublishedTries']++;
      return;
    }
    // Taken only when the answer shows it (holds): one without a roster, with an older one, or with a version alone, is
    // refused, counted, and sent again (or found in what the service serves, on a later pass).
    if (!await holds(p, answer?.roster, step)) { p['unpublishedTries']++; return; }
    p['unpublishedTries'] = 0;
    await delivered(p, p['unpublished'].filter(r => r.body.version > step.body.version));
  }
}

/**
 * Signs `roster`, this device's next one, as its own: kept as not yet delivered (keepUnpublished) before anything uses
 * it, then adopted, as any roster is, through verifyIncomingRoster. The host is the authority for its own chain: what it
 * sends and whom it trusts change at once, whether or not the room service takes the roster. Never a second roster
 * under a version it signed: one kept, or one it accepted, already holds that version.
 */
async function adoptOwn(p: BrowserPeers, status: RoomStatus, roster: SignedRoster): Promise<boolean> {
  const queued = p['unpublished'];
  if (queued.some(r => r.body.version >= roster.body.version) || roster.body.version <= p['highestRosterVersion']) return false;
  await keepUnpublished(p, [...queued, roster]);
  await p['verifyIncomingRoster']({ ...status, roster });
  return true;
}

/**
 * Persists a multi-device CAS roster candidate (`roster-pending-cas:`) WITHOUT adopting it locally yet: this device
 * never signs a second conflicting roster under the same version if delivery fails or reloads, and never forks locally
 * if another eligible host device wins CAS (`409 stale-roster`).
 */
async function keepPendingCas(p: BrowserPeers, candidate: SignedRoster | undefined): Promise<void> {
  await p['put'](candidate ? [[p['pendingCasKey'], candidate]] : [], candidate ? [] : [p['pendingCasKey']]);
  p['pendingCas'] = candidate;
  if (!candidate) {
    p['pendingCasStaleAt'] = 0;
    p['unpublishedTries'] = 0;
  }
}

async function clearPendingCas(p: BrowserPeers): Promise<void> {
  if (!p['pendingCas']) return;
  await keepPendingCas(p, undefined).catch(() => {
    p['pendingCas'] = undefined;
    p['pendingCasStaleAt'] = 0;
    p['unpublishedTries'] = 0;
  });
}

/**
 * Whether an already-persisted `pendingCas` roster is the exact step we are about to send from `current` to
 * `targetHostDeviceId` (`transfer: true` for a signed `tv: 1` host transfer, `transfer: false` for same-member `#494`
 * failover). Reusing a matching `pendingCas` makes retries after ambiguous 5xx/network failures 100% idempotent
 * without ever signing a competing second roster at `current.body.version + 1` (preventing self-equivocation).
 */
export async function pendingCasMatchesStep(
  pending: SignedRoster | undefined,
  current: SignedRoster,
  targetHostDeviceId: string,
  options: { transfer: boolean },
): Promise<boolean> {
  if (!pending) return false;
  if (pending.body.room !== current.body.room) return false;
  if (pending.body.version !== current.body.version + 1) return false;
  if (pending.body.host !== targetHostDeviceId) return false;
  if (pending.body.by !== undefined) return false;
  if (options.transfer) {
    if (pending.body.tv !== 1 || typeof pending.transfer !== 'string') return false;
  } else {
    if (pending.body.tv !== undefined || pending.transfer !== undefined) return false;
  }
  return pending.body.prev === await hashRosterBody(current.body);
}

/**
 * Whether an already-persisted `pendingCas` roster is the exact host-signed `set-admins` step from `current`
 * setting `body.admins` to `adminIds`, so retries after ambiguous 5xx/network failures reuse it without self-equivocating.
 */
export async function pendingCasMatchesAdmins(
  pending: SignedRoster | undefined,
  current: SignedRoster,
  adminIds: readonly string[],
): Promise<boolean> {
  if (!pending) return false;
  if (pending.body.room !== current.body.room) return false;
  if (pending.body.version !== current.body.version + 1) return false;
  if (pending.body.host !== current.body.host) return false;
  if (pending.body.by !== undefined || pending.body.tv !== undefined || pending.transfer !== undefined) return false;
  const sorted = [...adminIds].sort();
  if (canonicalJson(pending.body.admins ?? []) !== canonicalJson(sorted)) return false;
  return pending.body.prev === await hashRosterBody(current.body);
}

/**
 * HTTP status codes for which the coordinator provably rejected the command before committing `room_rosters`, so
 * clearing `pendingCas` cannot cause a later retry to self-equivocate against a committed roster.
 */
export function isDefinitePreCommitRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 403 || status === 404 || status === 426;
}

/**
 * Delivers one CAS candidate to the coordinator: adopts it ONLY once the coordinator confirms it holds that roster
 * (`holds`), routes cross-member `tv: 1` handoffs via atomic `transfer-host` and same-member updates via
 * `roster-publish`, treats `409 stale-roster` as a benign CAS loss (waits for the winning roster on status so no local
 * fork occurs), clears `pendingCas` only on definite pre-commit 4xx refusals (`400`/`403`/`404`/`426`), and retains
 * the exact candidate across ambiguous 5xx/network/unconfirmed failures to prevent self-equivocation.
 * Returns `true` iff the coordinator confirmed and this device adopted the candidate.
 */
async function deliverPendingCas(p: BrowserPeers, status: RoomStatus, candidate: SignedRoster, now: number): Promise<boolean> {
  const anchor = p['rosterAnchor'];
  const prevHostMemberId = anchor?.body.devices.find(d => d.id === anchor.body.host)?.memberId;
  const nextHostEntry = candidate.body.devices.find(d => d.id === candidate.body.host);
  const isCrossMemberTransfer = Boolean(
    candidate.body.tv === 1
    && typeof candidate.transfer === 'string'
    && nextHostEntry
    && prevHostMemberId
    && nextHostEntry.memberId !== prevHostMemberId,
  );
  const nextAdmins = candidate.body.admins ?? [];
  const isSetAdmins = !isCrossMemberTransfer && isSetAdminsCasCandidate(anchor, candidate);
  let answer: RoomStatus | undefined;
  try {
    if (isCrossMemberTransfer) {
      const sent = {
        memberId: nextHostEntry!.memberId,
        roster: candidate,
        expectedPrevVersion: candidate.body.version - 1,
      };
      answer = answerFields('transfer-host', sent, await p['api'].command('transfer-host', p['roomId'], sent)) as RoomStatus;
    } else if (isSetAdmins) {
      const sent = {
        adminIds: nextAdmins,
        roster: candidate,
        expectedPrevVersion: candidate.body.version - 1,
      };
      answer = answerFields('set-admins', sent, await p['api'].command('set-admins', p['roomId'], sent)) as RoomStatus;
    } else {
      answer = answerFields('roster-publish', { roster: candidate }, await p['api'].command('roster-publish', p['roomId'], { roster: candidate })) as RoomStatus;
    }
  } catch (error) {
    if (isStaleRosterError(error)) {
      p['pendingCasStaleAt'] = now;
      p['failoverWait'] = undefined;
      return false;
    }
    if (isDefinitePreCommitRefusal(error)) {
      p['failoverWait'] = undefined;
      await clearPendingCas(p);
      return false;
    }
    p['unpublishedTries']++;
    return false;
  }
  if (!await holds(p, answer?.roster, candidate)) {
    p['unpublishedTries']++;
    return false;
  }
  p['failoverWait'] = undefined;
  await clearPendingCas(p);
  const confirmed = (answer?.roster as SignedRoster | undefined) ?? candidate;
  const nextStatus = isCrossMemberTransfer
    ? { ...status, ownerId: nextHostEntry!.memberId }
    : isSetAdmins
      ? { ...status, ...(nextAdmins.length ? { adminIds: nextAdmins } : { adminIds: undefined }) }
      : status;
  if (confirmed.body.version === candidate.body.version + 1) {
    await p['verifyIncomingRoster']({ ...nextStatus, roster: candidate });
  }
  await p['verifyIncomingRoster']({ ...nextStatus, roster: confirmed });
  return true;
}

/**
 * The host's roster pass, for BrowserPeers.maybePublishRoster, whose guards decide whether this device may sign (`sign`:
 * it hosts the roster it holds, `current`, may fail over as another non-delegated human device of the host member, or
 * may start a first one). Adopts any roster it signed and has not adopted yet (one kept before a reload), signs the next
 * one when the room changed or the last one is due for renewal (nextHostRoster), and delivers what the room service does
 * not have yet. In rooms with multiple failover-capable host devices, publishes via CAS-first (`pendingCas`) so a
 * concurrent `409 stale-roster` race converges cleanly without local forks or host ping-pong.
 */
export async function publishHostRoster(p: BrowserPeers, status: RoomStatus, now: number, current: SignedRoster | undefined, refreshMs: number, sign = true): Promise<void> {
  // The chain runs from the newest roster verified (rosterAnchor), one with devices waiting for a capability included.
  for (const step of p['unpublished']) {
    const held = p['rosterAnchor'];
    if (!held || step.body.version === held.body.version + 1) await p['verifyIncomingRoster']({ ...status, roster: step });
  }
  current = p['rosterAnchor'] ?? current;

  // Reconcile any persisted multi-device CAS candidate against the current anchor and served roster first.
  if (p['pendingCas']) {
    const pending = p['pendingCas'];
    if (current && pending.body.version <= current.body.version) {
      await clearPendingCas(p);
    } else if (current && pending.body.version === current.body.version + 1 && pending.body.prev !== await hashRosterBody(current.body)) {
      await clearPendingCas(p);
    } else if (status.roster && await holds(p, status.roster, pending)) {
      p['failoverWait'] = undefined;
      await clearPendingCas(p);
      if (status.roster.body.version === pending.body.version + 1) {
        await p['verifyIncomingRoster']({ ...status, roster: pending });
      }
      await p['verifyIncomingRoster'](status);
      current = p['rosterAnchor'] ?? current;
    }
  }

  const queued = p['unpublished'];
  if (queued.length) {
    // Drain any pre-existing single-host unpublished queue before starting a multi-device CAS candidate.
    if (sign && (!current || current.body.host === p['deviceId']) && !p['unpublishedLost'] && !p['removalsUnreadable'] && queued.length < MAX_LOCAL_ROSTER_HISTORY) {
      const next = await nextHostRoster({
        roomId: p['roomId'], deviceId: p['deviceId'], now, status, current, kept: p['rosterHistoryCache'], refreshMs: Infinity, onlyMembership: true,
        lastCheck: p['lastRosterCheck'],
        trust: () => p['trust'],
        vouches: () => p['vouches'],
        vouchHolds: (v, dev, s) => p['vouchHolds'](v, dev, s),
        savePinnedVouches: () => p['savePinnedVouches'](),
        localRemovals: p['localRemovals'],
        trustedBefore: p['trustedBefore'],
        encBindingCache: p['encBindingCache'],
        stats: p['rosterCheckStats'],
        ownCapability: () => {
          const self = status.devices!.find(d => d.id === p['deviceId'])!;
          return ownCapability(p, self.enc!, self.encVersion!);
        },
        capCache: p['capCache'],
        ...wanted(p, current),
        ...removalPruningHooks(p, current),
      });
      if (next.check) p['lastRosterCheck'] = next.check;
      if (next.roster) {
        p['lastRosterPublishAt'] = now;
        await adoptOwn(p, status, next.roster);
      }
    }
    p['lastRosterPublishAt'] = now;
    await deliverUnpublished(p, status.roster);
    return;
  }

  if (p['pendingCas']) {
    // After a 409 stale-roster, wait briefly for status to deliver the winning roster rather than hammering publish.
    if (p['pendingCasStaleAt'] > 0 && now - p['pendingCasStaleAt'] < HOST_FAILOVER_ONLINE_DEBOUNCE_MS) return;
    p['lastRosterPublishAt'] = now;
    await deliverPendingCas(p, status, p['pendingCas'], now);
    return;
  }

  const removedIds = p['removedHere'](current).ids;
  const failoverReady = !!current && roomSupportsHostFailover(status, p['deviceId'], { removedIds });
  const adminsReady = !!current && roomSupportsAdmins(status, p['deviceId'], { removedIds });
  const isCurrentHost = !current || current.body.host === p['deviceId'];
  const isFailoverClaim = !!current && !isCurrentHost && Boolean(canDeviceFailoverHost(current.body, p['deviceId']));
  const isAdminPublisher = !!current && !isCurrentHost && !isFailoverClaim && Boolean(canDeviceAdminRoster(current.body, p['deviceId']));
  const nonPrimaryBase = isFailoverClaim || isAdminPublisher ? current : undefined;
  const eligible = isCurrentHost || (isFailoverClaim && failoverReady) || (isAdminPublisher && adminsReady);
  const hasOtherAdminPublisher = !!current && Boolean(current.body.admins?.length)
    && current.body.devices.some(d => d.id !== p['deviceId'] && Boolean(canDeviceAdminRoster(current.body, d.id)));
  const multiDeviceCas = !!current && (
    (failoverReady && (isFailoverClaim || hasOtherFailoverHost(current.body, p['deviceId'])))
    || (adminsReady && (isAdminPublisher || hasOtherAdminPublisher))
  );

  // Nothing is signed while the removals this host/admin recorded cannot be read (removalsUnreadable): a roster could list a
  // device it removed again.
  if (sign && eligible && !p['unpublishedLost'] && !p['pendingCasLost'] && !p['removalsUnreadable']) {
    const prevHostDev = nonPrimaryBase ? status.devices?.find(d => d.id === nonPrimaryBase.body.host) : undefined;
    const prevHostGone = !!nonPrimaryBase && (
      !prevHostDev
      || (!isAdminPublisher && p['localRemovals'].some(r => r.id === nonPrimaryBase.body.host))
      || status.formerDevices?.some(f => f.id === nonPrimaryBase.body.host)
    );
    const prevHostOnline = !!nonPrimaryBase && !prevHostGone && !!prevHostDev?.session;
    const localAsk = wanted(p, current);
    const hasLocalOperatorAsk = localAsk.history !== undefined
      || !!localAsk.share?.size
      || (isAdminPublisher && (
        p['localRemovals'].some(r => rosterKnown(current!.body).some(d => d.id === r.id) || status.devices?.some(d => d.id === r.id))
        || p['vouches'].some(v => v.device && status.devices?.some(d => d.id === v.device!.id) && !rosterKnown(current!.body).some(d => d.id === v.device!.id))
      ));
    const effectiveRefreshMs = isAdminPublisher ? Math.max(refreshMs, ROSTER_ADMIN_REFRESH_MS) : refreshMs;
    const next = await nextHostRoster({
      roomId: p['roomId'], deviceId: p['deviceId'], now, status, current, kept: p['rosterHistoryCache'], refreshMs: effectiveRefreshMs, onlyMembership: false,
      lastCheck: p['lastRosterCheck'],
      trust: () => p['trust'],
      vouches: () => p['vouches'],
      vouchHolds: (v, dev, s) => p['vouchHolds'](v, dev, s),
      savePinnedVouches: () => p['savePinnedVouches'](),
      localRemovals: p['localRemovals'],
      trustedBefore: p['trustedBefore'],
      encBindingCache: p['encBindingCache'],
      stats: p['rosterCheckStats'],
      // Capabilities (relay-crypto.ts, DeviceCapability): this device's own, signed by it for its current key (the caller
      // checked that the service lists one); another's as its record relays it.
      ownCapability: () => {
        const self = status.devices!.find(d => d.id === p['deviceId'])!;
        return ownCapability(p, self.enc!, self.encVersion!);
      },
      capCache: p['capCache'],
      allowFailover: isFailoverClaim,
      asAdmin: isAdminPublisher,
      ...(nonPrimaryBase ? {
        shouldDefer: () => {
          if (!prevHostOnline || hasLocalOperatorAsk) {
            p['failoverWait'] = undefined;
            return false;
          }
          const wait = p['failoverWait'];
          if (!wait || wait.version !== nonPrimaryBase.body.version) {
            p['failoverWait'] = { version: nonPrimaryBase.body.version, since: now };
            return true;
          }
          return now - wait.since < HOST_FAILOVER_ONLINE_DEBOUNCE_MS;
        },
      } : {}),
      // What new members can see and the workspace shares, as this device, the host/admin, was asked to set them, stamped with
      // the roster they follow (BrowserPeers.historyWanted, workspaceShares; roster-gossip.ts carryAsked carries them on).
      ...localAsk,
      ...removalPruningHooks(p, current),
    });
    if (next.check) p['lastRosterCheck'] = next.check;
    if (!next.roster && !next.deferred) p['failoverWait'] = undefined;
    if (next.roster) {
      if (multiDeviceCas) {
        if (p['stopped'] || p['rosterAnchor'] !== current || next.roster.body.version <= p['highestRosterVersion']) return;
        p['lastRosterPublishAt'] = now;
        await keepPendingCas(p, next.roster);
        await deliverPendingCas(p, status, next.roster, now);
        return;
      }
      p['lastRosterPublishAt'] = now;
      await adoptOwn(p, status, next.roster);
    }
  }
  if (!p['unpublished'].length) return;
  p['lastRosterPublishAt'] = now;
  await deliverUnpublished(p, status.roster);
}

/**
 * What the host asked for after `current` (BrowserPeers.historyWanted, workspaceShares): a request stamped with another
 * roster is not signed here; carryAsked (roster-gossip.ts) restamps it when this device adopts a roster it signed.
 */
function wanted(p: BrowserPeers, current: SignedRoster | undefined): { history?: NewcomerMode; share?: ReadonlySet<string> } {
  const version = current?.body.version ?? 0, history = p['historyWanted'], shares = p['workspaceShares'];
  return {
    ...(history && history.version === version ? { history: history.mode } : {}),
    ...(shares && shares.version === version ? { share: shares.ids } : {}),
  };
}

/** Keyring-aware hooks for bounding `RosterBody.removed` without dropping unturned or un-installed removals (#422). */
function removalPruningHooks(p: BrowserPeers, current: SignedRoster | undefined) {
  const engine = p['vfsEngine'];
  const prunedRemoved = p['prunedRemovedIds'];
  if (!engine || engine.keyring.activeEpoch < 1) return { prunedRemoved };
  const kr = engine.keyring;
  const activeHolders = current
    ? current.body.devices.filter(d => d.id !== p['deviceId'] && deviceHasWorkspace(current, d.id))
    : [];
  return {
    prunedRemoved,
    isRemovedTurned: (entry: RemovedRosterEntry) =>
      kr.hasTurnedForRemoval(entry.id, entry.at) && (!entry.revoked || kr.hasRotatedRevoked(entry.id)),
    wasDeviceTurned: (id: string) => kr.hasRotatedRevoked(id) || kr.hasRotatedRetired(id),
    hasRemovalCutoff: (id: string) => !!kr.getRevocationCutoff(id) || engine.getCanvasRevocationCutoffs(id).length > 0,
    allHoldersInstalledRemoval: (entry: RemovedRosterEntry) => {
      if (activeHolders.length === 0) return true;
      const cutoffs = engine.getRevocationCutoffs(entry.id).filter(c => !c.unheld);
      const targetEpoch = cutoffs.length > 0 ? cutoffs[cutoffs.length - 1]!.epoch : kr.activeEpoch;
      return activeHolders.every(d => {
        const g = kr.getGrantedDevice(d.id);
        return !!g && g.epoch >= targetEpoch && g.encVersion === (d.encVersion ?? 1);
      });
    },
  };
}

/**
 * Signs and atomically publishes roster version N+1 handing host authority to `newHostDeviceId` (Section 5.2), strictly
 * CAS-first on ALL rooms (single-host AND multi-device): NEVER adopts locally before the coordinator confirms
 * `answer.roster`. Cross-member transfers submit `{ memberId, roster, expectedPrevVersion }` to atomic `transfer-host`;
 * same-member device handoffs submit `{ roster }` to `roster-publish`. Retains `pendingCas` across `409 stale-roster`
 * and ambiguous 5xx/network/unconfirmed failures (re-sending the exact signed `pendingCas` on same-target retry) and
 * clears `pendingCas` only on confirmed adoption or definite pre-commit 4xx refusals (`400`/`403`/`404`/`426`), so a
 * dropped HTTP response after coordinator commit can never cause cryptographic self-equivocation or a local fork.
 */
export async function publishHostTransfer(p: BrowserPeers, newHostDeviceId: string): Promise<SignedRoster> {
  for (let i = 0; i < 250 && p['publishingRoster'] && !p['stopped']; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (p['stopped']) throw domainError('host-transfer-unsent', 'The room closed before the host transfer could be published.');
  p['publishingRoster'] = true;
  try {
    let current = p['verifiedRoster'];
    const status = p['status'];
    if (!current || !status) throw domainError('host-transfer-no-roster', 'No verified roster available for host transfer.');

    // Reconcile any persisted pendingCas against the current anchor and served roster first so a settled prior attempt
    // (or a server-advanced anchor after 409 stale-roster) clears cleanly before validating or reusing pendingCas.
    if (p['pendingCas']) {
      const pending = p['pendingCas'];
      const anchor = p['rosterAnchor'];
      if (anchor && pending.body.version <= anchor.body.version) {
        await clearPendingCas(p);
      } else if (anchor && pending.body.version === anchor.body.version + 1 && pending.body.prev !== await hashRosterBody(anchor.body)) {
        await clearPendingCas(p);
      } else if (status.roster && await holds(p, status.roster, pending)) {
        const wasForTarget = await pendingCasMatchesStep(pending, current, newHostDeviceId, { transfer: true });
        p['failoverWait'] = undefined;
        await clearPendingCas(p);
        if (status.roster.body.version === pending.body.version + 1) {
          await p['verifyIncomingRoster']({ ...status, roster: pending });
        }
        await p['verifyIncomingRoster'](status);
        current = p['verifiedRoster'];
        if (!current) throw domainError('host-transfer-no-roster', 'No verified roster available for host transfer.');
        if (wasForTarget && current.body.version >= pending.body.version) return current;
      }
    }

    const isCurrentHost = current.body.host === p['deviceId'];
    const removedIds = p['removedHere'](current).ids;
    const canFailover = !isCurrentHost
      && Boolean(canDeviceFailoverHost(current.body, p['deviceId']))
      && roomSupportsHostFailover(status, p['deviceId'], { removedIds });
    if (!isCurrentHost && !canFailover) {
      throw domainError('host-transfer-not-host', 'Only the current host device can sign a host transfer.');
    }

    if (newHostDeviceId === current.body.host) {
      throw domainError('host-transfer-target-missing', 'That device is already the host.');
    }
    const initialTarget = current.body.devices.find(d => d.id === newHostDeviceId);
    if (!initialTarget || initialTarget.role !== 'human' || initialTarget.cert) {
      throw domainError('host-transfer-target-missing', 'New host device must be an active non-delegated human device in the verified roster.');
    }
    if (status.devices && !status.devices.some(d => d.id === newHostDeviceId && d.memberId === initialTarget.memberId)) {
      throw domainError('host-transfer-target-missing', 'New host device must be an active non-delegated human device in the verified roster.');
    }
    const assertTransferReady = (anchor: SignedRoster, allowPending = false) => {
      if (
        p['stopped']
        || p['rosterAnchor'] !== anchor
        || p['unpublished'].length > 0
        || p['unpublishedLost']
        || (!allowPending && p['pendingCas'])
        || p['pendingCasLost']
        || p['removalsUnreadable']
        || p['rosterBehind']
        || p['rosterFork']
        || p['rosterAhead']
        || p['rosterPastHistory']()
        || p['rosterStale']()
      ) {
        throw domainError('host-transfer-unsent', 'The room service has not taken the rosters this device signed; try again once it has.');
      }
    };

    // Secondary host device (#494): if this device is a failover-eligible human device of the host member and the room
    // supports host failover, first CAS-publish same-member failover `v -> v+1` (`host = this.deviceId`) via
    // `roster-publish`, then commit atomic `transfer-host` `v+1 -> v+2`.
    if (!isCurrentHost) {
      const reusedFailover = await pendingCasMatchesStep(p['pendingCas'], current, p['deviceId'], { transfer: false })
        ? p['pendingCas']
        : undefined;
      assertTransferReady(current, Boolean(reusedFailover));
      const failover = reusedFailover ?? await hostFailoverRoster(p['roomId'], current, p['deviceId'], p['now']());
      assertTransferReady(current, Boolean(reusedFailover));
      p['lastRosterPublishAt'] = p['now']();
      if (!reusedFailover) await keepPendingCas(p, failover);
      const failoverOk = await deliverPendingCas(p, status, failover, p['now']());
      if (!failoverOk) {
        // `deliverPendingCas` cleared `pendingCas` iff the coordinator returned a definite pre-commit 4xx refusal;
        // on 409 stale-roster or ambiguous 5xx/network failure we keep `pendingCas` so nothing can self-equivocate.
        throw domainError('host-transfer-unsent', 'The room service could not confirm host failover before transfer; refresh and try again.');
      }
      current = p['verifiedRoster'];
      if (!current || current.body.host !== p['deviceId']) {
        throw domainError('host-transfer-not-host', 'Only the current host device can sign a host transfer.');
      }
    }

    if (newHostDeviceId === current.body.host) {
      throw domainError('host-transfer-target-missing', 'That device is already the host.');
    }
    const targetEntry = current.body.devices.find(d => d.id === newHostDeviceId);
    if (!targetEntry || targetEntry.role !== 'human' || targetEntry.cert) {
      throw domainError('host-transfer-target-missing', 'New host device must be an active non-delegated human device in the verified roster.');
    }
    const reusedTransfer = await pendingCasMatchesStep(p['pendingCas'], current, newHostDeviceId, { transfer: true })
      ? p['pendingCas']
      : undefined;
    assertTransferReady(current, Boolean(reusedTransfer));

    const currentHostMemberId = current.body.devices.find(d => d.id === current.body.host)?.memberId;
    const expectedPrevVersion = current.body.version;
    const isCrossMember = targetEntry.memberId !== currentHostMemberId;
    const roster = reusedTransfer ?? await hostTransferRoster(p['roomId'], current, newHostDeviceId, p['now']());

    if (
      p['stopped']
      || p['rosterAnchor'] !== current
      || (!reusedTransfer && p['pendingCas'])
      || p['rosterBehind']
      || p['rosterFork']
      || p['rosterAhead']
      || p['rosterPastHistory']()
    ) {
      throw domainError('host-transfer-unsent', 'The room roster changed before the host transfer could be published; refresh and try again.');
    }

    p['lastRosterPublishAt'] = p['now']();
    if (!reusedTransfer) await keepPendingCas(p, roster);
    let answer: RoomStatus | undefined;
    try {
      if (isCrossMember) {
        const sent = { memberId: targetEntry.memberId, roster, expectedPrevVersion };
        answer = answerFields('transfer-host', sent, await p['api'].command('transfer-host', p['roomId'], sent)) as RoomStatus;
      } else {
        const sent = { roster };
        answer = answerFields('roster-publish', sent, await p['api'].command('roster-publish', p['roomId'], sent)) as RoomStatus;
      }
    } catch (error) {
      if (isStaleRosterError(error)) {
        // Keep `pendingCas` until status delivers the winning roster (preventing self-equivocation if our own commit won).
        p['pendingCasStaleAt'] = p['now']();
        p['failoverWait'] = undefined;
        throw domainError('host-transfer-unsent', 'The room roster changed before the host transfer could be published; refresh and try again.');
      }
      if (isDefinitePreCommitRefusal(error)) {
        await clearPendingCas(p);
      } else {
        // Ambiguous 5xx / network drop: keep `pendingCas` so background publishes cannot sign a competing v+1,
        // while same-target retries reuse this exact signed `roster`.
        p['unpublishedTries']++;
      }
      if (isDomainErrorCode(errorCodeOf(error))) throw error;
      throw domainError('host-transfer-unsent', 'The room service could not confirm the host transfer; refresh and try again.');
    }

    if (!await holds(p, answer?.roster, roster)) {
      p['unpublishedTries']++;
      throw domainError('host-transfer-unsent', 'The room service could not confirm the host transfer; refresh and try again.');
    }

    p['failoverWait'] = undefined;
    await clearPendingCas(p);
    const confirmed = (answer?.roster as SignedRoster | undefined) ?? roster;
    const nextStatus = isCrossMember ? { ...status, ownerId: targetEntry.memberId } : status;
    if (confirmed.body.version === roster.body.version + 1) {
      await p['verifyIncomingRoster']({ ...nextStatus, roster });
    }
    await p['verifyIncomingRoster']({ ...nextStatus, roster: confirmed });
    return confirmed;
  } finally {
    p['publishingRoster'] = false;
  }
}

/**
 * Transfers room host ownership to `memberId`, for BrowserPeers (`BrowserSource.command('transfer-host')`).
 * On rostered / relay rooms, picks an eligible non-delegated human device of `memberId` and commits the signed `tv: 1`
 * handoff atomically (strictly CAS-first). On non-relay rooms with no roster, sends bare `transfer-host`.
 */
export async function transferHost(p: BrowserPeers, memberId: string): Promise<void> {
  if (p['admissionsPaused']()) {
    throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
  }
  const status = p['status'];
  if (!status) {
    throw domainError('room-not-claimed', 'Open the room on this device before transferring host.');
  }
  const needsRoster = Boolean(p['verifiedRoster'] || p['rosterAnchor'] || status.roster || status.relayUrl);
  if (!needsRoster) {
    await p['api'].command('transfer-host', p['roomId'], { memberId });
    return;
  }
  const current = p['verifiedRoster'];
  if (!current) {
    throw domainError('host-transfer-no-roster', 'No verified roster available for host transfer.');
  }
  const isCurrentHost = current.body.host === p['deviceId'];
  const removedIds = p['removedHere'](current).ids;
  const canFailover = !isCurrentHost
    && Boolean(canDeviceFailoverHost(current.body, p['deviceId']))
    && roomSupportsHostFailover(status, p['deviceId'], { removedIds });
  if (!isCurrentHost && !canFailover) {
    throw domainError('host-transfer-not-host', 'Only the current host device can sign a host transfer.');
  }
  const currentHostMemberId = current.body.devices.find(d => d.id === current.body.host)?.memberId;
  if (currentHostMemberId && memberId === currentHostMemberId) {
    throw domainError('host-transfer-target-missing', 'That person is already the host.');
  }
  // If an ambiguous prior attempt for `memberId` is still held in `pendingCas`, reuse that exact target device so
  // retrying re-sends the identical signed roster instead of signing a competing one for a sibling device.
  const pending = p['pendingCas'];
  if (pending && pending.body.tv === 1 && typeof pending.transfer === 'string') {
    const pendingHost = pending.body.devices.find(d => d.id === pending.body.host);
    if (
      pendingHost
      && pendingHost.memberId === memberId
      && pendingHost.role === 'human'
      && !pendingHost.cert
      && await pendingCasMatchesStep(pending, current, pending.body.host, { transfer: true })
    ) {
      await publishHostTransfer(p, pending.body.host);
      return;
    }
  }
  const target = pickHostTransferTarget(current, memberId, status.devices);
  if (!target) {
    throw domainError('host-transfer-target-missing', 'New host device must be an active non-delegated human device in the verified roster.');
  }
  await publishHostTransfer(p, target.id);
}

/**
 * Host-only atomic `set-admins`, strictly CAS-first: signs `setAdminsRoster` (omitting `admins` when empty),
 * persists `pendingCas` before sending, never adopts locally before coordinator confirms `answer.roster`, reuses
 * matching `pendingCas` on retries after ambiguous 5xx/network failures, and clears `pendingCas` only on confirmed
 * adoption or definite pre-commit 4xx refusals (`400`/`403`/`404`/`426`).
 */
export async function publishSetAdmins(p: BrowserPeers, adminIds: readonly string[]): Promise<SignedRoster> {
  for (let i = 0; i < 250 && p['publishingRoster'] && !p['stopped']; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (p['stopped']) throw domainError('set-admins-unsent', 'The room closed before room admins could be updated.');
  p['publishingRoster'] = true;
  try {
    let current = p['verifiedRoster'];
    const status = p['status'];
    if (!current || !status) throw domainError('set-admins-no-roster', 'No verified roster available to manage room admins.');

    const sorted = [...adminIds].sort();
    if (sorted.length > MAX_ROOM_ADMINS || new Set(sorted).size !== sorted.length || sorted.some(id => !id || typeof id !== 'string')) {
      throw domainError('set-admins-invalid-target', `Choose up to ${MAX_ROOM_ADMINS} unique active people to be room admins.`);
    }

    // Reconcile any persisted pendingCas against the current anchor and served roster first.
    if (p['pendingCas']) {
      const pending = p['pendingCas'];
      const anchor = p['rosterAnchor'];
      if (anchor && pending.body.version <= anchor.body.version) {
        await clearPendingCas(p);
      } else if (anchor && pending.body.version === anchor.body.version + 1 && pending.body.prev !== await hashRosterBody(anchor.body)) {
        await clearPendingCas(p);
      } else if (status.roster && await holds(p, status.roster, pending)) {
        const wasForTarget = await pendingCasMatchesAdmins(pending, current, sorted);
        p['failoverWait'] = undefined;
        await clearPendingCas(p);
        if (status.roster.body.version === pending.body.version + 1) {
          await p['verifyIncomingRoster']({ ...status, roster: pending });
        }
        await p['verifyIncomingRoster'](status);
        current = p['verifiedRoster'];
        if (!current) throw domainError('set-admins-no-roster', 'No verified roster available to manage room admins.');
        if (wasForTarget && current.body.version >= pending.body.version) return current;
      }
    }

    const isCurrentHost = current.body.host === p['deviceId'];
    const removedIds = p['removedHere'](current).ids;
    const canFailover = !isCurrentHost
      && Boolean(canDeviceFailoverHost(current.body, p['deviceId']))
      && roomSupportsHostFailover(status, p['deviceId'], { removedIds });
    if (!isCurrentHost && !canFailover) {
      throw domainError('set-admins-not-host', 'Only the room host can manage room admins.');
    }

    const hostMemberId = rosterHostMember(current.body);
    const validateTargets = (roster: SignedRoster) => {
      const hMember = rosterHostMember(roster.body);
      for (const adminId of sorted) {
        if (adminId === hMember) {
          throw domainError('set-admins-invalid-target', 'The room host cannot also be listed as an admin.');
        }
        const eligibleInRoster = roster.body.devices.some(d => d.memberId === adminId && d.role === 'human' && !d.cert);
        if (!eligibleInRoster) {
          throw domainError('set-admins-invalid-target', 'Every room admin must have an active non-delegated human device in the verified roster.');
        }
        if (status.devices && !status.devices.some(d => d.memberId === adminId)) {
          throw domainError('set-admins-invalid-target', 'Every room admin must be an active member of this room.');
        }
      }
    };
    validateTargets(current);

    if (canonicalJson(current.body.admins ?? []) === canonicalJson(sorted)) {
      return current;
    }

    const assertReady = (anchor: SignedRoster, allowPending = false) => {
      if (
        p['stopped']
        || p['rosterAnchor'] !== anchor
        || p['unpublished'].length > 0
        || p['unpublishedLost']
        || (!allowPending && p['pendingCas'])
        || p['pendingCasLost']
        || p['removalsUnreadable']
        || p['rosterBehind']
        || p['rosterFork']
        || p['rosterAhead']
        || p['rosterPastHistory']()
        || p['rosterStale']()
      ) {
        throw domainError('set-admins-unsent', 'The room service has not taken the rosters this device signed; try again once it has.');
      }
    };

    if (!isCurrentHost) {
      const reusedFailover = await pendingCasMatchesStep(p['pendingCas'], current, p['deviceId'], { transfer: false })
        ? p['pendingCas']
        : undefined;
      assertReady(current, Boolean(reusedFailover));
      const failover = reusedFailover ?? await hostFailoverRoster(p['roomId'], current, p['deviceId'], p['now']());
      assertReady(current, Boolean(reusedFailover));
      p['lastRosterPublishAt'] = p['now']();
      if (!reusedFailover) await keepPendingCas(p, failover);
      const failoverOk = await deliverPendingCas(p, status, failover, p['now']());
      if (!failoverOk) {
        throw domainError('set-admins-unsent', 'The room service could not confirm host failover before updating admins; refresh and try again.');
      }
      current = p['verifiedRoster'];
      if (!current || current.body.host !== p['deviceId'] || rosterHostMember(current.body) !== hostMemberId) {
        throw domainError('set-admins-not-host', 'Only the room host can manage room admins.');
      }
      validateTargets(current);
      if (canonicalJson(current.body.admins ?? []) === canonicalJson(sorted)) return current;
    }

    const reused = await pendingCasMatchesAdmins(p['pendingCas'], current, sorted) ? p['pendingCas'] : undefined;
    assertReady(current, Boolean(reused));

    const expectedPrevVersion = current.body.version;
    const roster = reused ?? await setAdminsRoster(p['roomId'], current, sorted, p['now']());

    if (
      p['stopped']
      || p['rosterAnchor'] !== current
      || (!reused && p['pendingCas'])
      || p['rosterBehind']
      || p['rosterFork']
      || p['rosterAhead']
      || p['rosterPastHistory']()
    ) {
      throw domainError('set-admins-unsent', 'The room roster changed before room admins could be updated; refresh and try again.');
    }

    p['lastRosterPublishAt'] = p['now']();
    if (!reused) await keepPendingCas(p, roster);
    let answer: RoomStatus | undefined;
    try {
      const sent = { adminIds: sorted, roster, expectedPrevVersion };
      answer = answerFields('set-admins', sent, await p['api'].command('set-admins', p['roomId'], sent)) as RoomStatus;
    } catch (error) {
      if (isStaleRosterError(error)) {
        p['pendingCasStaleAt'] = p['now']();
        p['failoverWait'] = undefined;
        throw domainError('set-admins-unsent', 'The room roster changed before room admins could be updated; refresh and try again.');
      }
      if (isDefinitePreCommitRefusal(error)) {
        await clearPendingCas(p);
      } else {
        p['unpublishedTries']++;
      }
      if (isDomainErrorCode(errorCodeOf(error))) throw error;
      throw domainError('set-admins-unsent', 'The room service could not confirm the room admin update; refresh and try again.');
    }

    if (!await holds(p, answer?.roster, roster)) {
      p['unpublishedTries']++;
      throw domainError('set-admins-unsent', 'The room service could not confirm the room admin update; refresh and try again.');
    }

    p['failoverWait'] = undefined;
    await clearPendingCas(p);
    const confirmed = (answer?.roster as SignedRoster | undefined) ?? roster;
    const nextStatus: RoomStatus = { ...status, ...(sorted.length ? { adminIds: sorted } : { adminIds: undefined }) };
    if (confirmed.body.version === roster.body.version + 1) {
      await p['verifyIncomingRoster']({ ...nextStatus, roster });
    }
    await p['verifyIncomingRoster']({ ...nextStatus, roster: confirmed });
    return confirmed;
  } finally {
    p['publishingRoster'] = false;
  }
}

/**
 * Sets room admins (`adminIds`) for `BrowserPeers` (`BrowserSource.command('set-admins')`).
 * On rostered / relay rooms, commits host-signed `body.admins` and `room.admins` atomically (CAS-first).
 * On non-relay rooms with no roster, sends bare `set-admins`.
 */
export async function setAdmins(p: BrowserPeers, adminIds: readonly string[]): Promise<void> {
  if (p['admissionsPaused']()) {
    throw domainError('admission-roster-upgrading', 'The room’s device list is being upgraded. Try again in a moment.');
  }
  const status = p['status'];
  if (!status) {
    throw domainError('room-not-claimed', 'Open the room on this device before managing room admins.');
  }
  const sorted = [...adminIds].sort();
  if (sorted.length > MAX_ROOM_ADMINS || new Set(sorted).size !== sorted.length || sorted.some(id => !id || typeof id !== 'string')) {
    throw domainError('set-admins-invalid-target', `Choose up to ${MAX_ROOM_ADMINS} unique active people to be room admins.`);
  }
  const needsRoster = Boolean(p['verifiedRoster'] || p['rosterAnchor'] || status.roster || status.relayUrl);
  if (!needsRoster) {
    await p['api'].command('set-admins', p['roomId'], { adminIds: sorted });
    return;
  }
  await publishSetAdmins(p, sorted);
}

/** This device's capability statement for `enc` (signed once per key and kept: a roster does not change for a new one), for BrowserPeers. */
export async function ownCapability(p: BrowserPeers, enc: string, encVersion: number): Promise<DeviceCapability> {
  const key = `${enc}|${encVersion}`;
  const kept = p['ownCap'];
  if (kept?.key === key) return kept.cap;
  const cap = await signDeviceCapability(sign, { room: p['roomId'], deviceId: p['deviceId'], enc, encVersion, at: rosterSignedAt(p['now']()) });
  p['ownCap'] = { key, cap };
  return cap;
}

/**
 * Publishes this browser device's ECDH public key (`enc`, `encVersion`, `encSig`) and its capability statement when the
 * room service lacks them, for BrowserPeers (maybePublishEncKey, which spaces the calls out).
 */
export async function publishOwnKey(p: BrowserPeers, status: RoomStatus): Promise<void> {
  const now = p['now']();
  const id = await identity();
  const selfDev = status.devices?.find(d => d.id === p['deviceId']);
  if (!selfDev) return;
  const keyCurrent = selfDev.enc === id.encPublicKey && selfDev.encVersion === id.encVersion && !!selfDev.encSig;
  // The capability statement goes with the key it is bound to (relay-crypto.ts, DeviceCapability); one the service
  // relays for this key at this release's level is enough. Also advertise `hostFailover: true` and `roomAdmins: true`
  // once per key so rooms can engage multi-device host failover and Option 1 admins without splitting legacy v2 peers.
  const capKey = `${id.encPublicKey}|${id.encVersion}`;
  if (keyCurrent && selfDev.cap && selfDev.cap.level >= DEVICE_CAPABILITY_LEVEL
    && await verifyDeviceCapability(id.publicKey, { room: p['roomId'], deviceId: p['deviceId'], enc: id.encPublicKey, encVersion: id.encVersion }, selfDev.cap)) {
    const failoverOk = selfDev.hostFailover === true || p['hostFailoverAskedFor'] === capKey;
    const adminsOk = selfDev.roomAdmins === true || p['roomAdminsAskedFor'] === capKey;
    if (failoverOk && adminsOk) return;
  }
  if (keyCurrent && p['capAskedFor'] === capKey && now - p['lastEncPublishAt'] < 60_000) return;
  p['lastEncPublishAt'] = now;
  const binding = await signDeviceEncKey(p['roomId']);
  const cap = await ownCapability(p, binding.enc, binding.encVersion);
  await p['api'].command('profile', p['roomId'], { ...binding, cap, hostFailover: true, roomAdmins: true });
  p['capAskedFor'] = `${binding.enc}|${binding.encVersion}`;
  p['hostFailoverAskedFor'] = `${binding.enc}|${binding.encVersion}`;
  p['roomAdminsAskedFor'] = `${binding.enc}|${binding.encVersion}`;
}
