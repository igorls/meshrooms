/**
 * What a device admits and signs for its room: the admissions it records (withAdmission), the host's next roster, a
 * roster that hands the room to another host, and the certificates for admitted devices the roster does not list yet.
 * Only a device that admits someone, or hosts the room, ever runs this, so Peers loads it on first use, out of the first
 * page load. Peers decides when (its guards), and keeps and publishes what this returns.
 */
import type { BrowserPeers, Vouch } from './peers';
import { domainError } from './errors';
import { deviceId as deriveDeviceId, type RoomStatus } from './protocol';
import {
  DEVICE_CAPABILITY_LEVEL, MAX_ROSTER_MEMBERS, MAX_ROSTER_TIME, canonicalJson, hashRosterBody, removedMemberOf, signRoster, verifyEncBinding,
  type DeviceCapability, type MemberAdk, type RemovedRosterEntry, type RosterBody, type RosterEntry, type SignFn, type SignedRoster,
} from './relay-crypto';
import { isValidMemberAdkShape, rosterKnown, signDelegatedEntry, signDeviceCapability, splitByCapability, verifyDeviceCapability, verifyMemberAdk, verifyRoster } from './roster-crypto';
import {
  bindingHolds, canDeviceFailoverHost, hasOtherFailoverHost, HOST_FAILOVER_ONLINE_DEBOUNCE_MS, isEligibleHostPublisher, isMemberBinding, isStaleRosterError,
  MAX_LOCAL_ROSTER_HISTORY, roomSupportsHostFailover, ROSTER_MAX_AHEAD_MS, type LocalRemoval, type MemberBinding, type TrustedDevices,
} from './roster-trust';
import { freshAdmissionTime, hostClockWarning, nextMemberJoins, rosterSignedAt, stampAdmissions } from './roster-stamp';
import { DEVICE_SHARE, shareMembers, withWorkspace, deviceHasWorkspace } from './roster-workspace';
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
  && (v.device !== undefined || v.agentLink !== undefined);

/** An admission this device made (Peers.vouch): a join request it admitted, a device it linked, or an agent link. */
export type Admission =
  | { device: { id: string; publicKey: string; joinProof?: string }; decided?: true; bound?: true; member?: MemberBinding; workspace?: true }
  | { agentLink: { name?: string; replaceMemberId?: string; key?: string }; workspace?: true };

/**
 * `vouches` with `admission` recorded, or nothing when it does not count or changes nothing. The host's own decision
 * stands on the key the room service named (and is shown as such); anyone else's admission counts only for a key this
 * device checked itself (`bound`), or an agent link that carries a secret: a person's certificate for a key the service
 * named would let the service add a device of its choosing under that person while the host is away. A device admitted
 * again keeps what its earlier admission held (decided, bound), under the member the newest one gives it. One made while
 * this device's verified roster named its member the host (`asHost`) says so (Vouch.asHost).
 * The latest admission supplies the workspace choice.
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
  let kept = vouches;
  const same = vouch.device && vouches.find(v => v.device?.id === vouch.device!.id && v.device.publicKey === vouch.device!.publicKey);
  if (same) {
    // The newest admission says which member the device is (a decision, a link or a confirmation, each the person's).
    const sameMember = canonicalJson(same.member ?? null) === canonicalJson(vouch.member ?? null);
    // Confirming a device already admitted under this binding preserves the pending decision and its workspace consent.
    if (sameMember && same.decided && !vouch.decided) return undefined;
    // The workspace tick is the newest admission's alone, as on the bridge (browser-agent.ts recordLocal): a device
    // admitted again without it does not keep an earlier admission's share, whichever member it now is.
    if (sameMember && (same.decided || !vouch.decided) && (same.bound || !vouch.bound) && (same.asHost || !vouch.asHost) && !!same.workspace === !!vouch.workspace) return undefined;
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
   * History for newcomers as this device, the host, was asked to set it (RosterBody.historyForNewcomers); otherwise the
   * roster before's, and off in a first roster. The room service's copy never decides it.
   */
  history?: boolean;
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
   * Optional hook invoked right before signing when a change/refresh IS due: returning true defers signing (used by
   * online-host failover debounce so a secondary host device avoids pointless ping-pong while `prev.host` is online).
   */
  shouldDefer?: () => boolean;
}): Promise<{ roster?: SignedRoster; check?: RosterCheck; deferred?: true }> {
  const { roomId, deviceId, now, status } = input;
  const currentRoster = input.current;
  const compareCurrent = !!currentRoster && (currentRoster.body.host === deviceId || !!input.allowFailover);
  // Nothing to do when the room's devices and removals are as the host last compared them, and the roster is not due.
  const devicesSig = (status.devices || []).map(d => {
    const m = status.members?.find(member => member.id === d.memberId);
    return `${d.id}|${d.publicKey}|${d.enc ?? ''}|${d.encVersion ?? ''}|${d.encSig ?? ''}|${d.memberId}|${d.wakeable ? 1 : 0}|${m?.role ?? ''}|${m?.operatorId ?? ''}|${d.cap ? `${d.cap.level}:${d.cap.at}:${d.cap.sig}` : ''}`;
  }).join('\n') + (status.memberAdks?.length ? `\n#adks\n${status.memberAdks.map(a => `${a.memberId}|${a.adk}|${a.by}|${a.sig}`).join('\n')}` : '');
  const localRemovals = input.localRemovals ?? [];
  const removedSig = [...(status.formerDevices || []).map(f => `${f.id}|${f.retiredAt ?? ''}|${f.revoked ? 1 : 0}`), ...localRemovals.map(r => `local|${r.id}|${r.at}`)].join('\n');
  const vouchesSig = input.vouches().map(v => `${v.at}|${v.device?.id ?? ''}|${v.device?.publicKey ?? ''}|${v.decided ? 1 : 0}|${v.bound ? 1 : 0}|${v.workspace ? 1 : 0}`).join('\n');
  const trustSig = input.trust().entries.map(e => `${e.id}|${e.sign}|${e.memberId}|${e.role}|${e.operatorId ?? ''}`).join('\n');
  // A roster signed ahead of this clock (a host clock that ran ahead) is replaced too, so its `at` comes back.
  const stale = !currentRoster || now - currentRoster.body.at >= input.refreshMs || currentRoster.body.at - now > ROSTER_MAX_AHEAD_MS;
  const onlyMembership = !!input.onlyMembership;
  const last = input.lastCheck;
  const wantHistory = input.history ?? currentRoster?.body.historyForNewcomers === true;
  // Shares asked for later, and those ticked at an admission this device made, by the device until it is listed.
  const share = new Set([...input.share ?? [], ...input.vouches().flatMap(v => v.workspace && v.device ? [DEVICE_SHARE + v.device.id] : [])]);
  const historySame = !!currentRoster && (currentRoster.body.historyForNewcomers === true) === wantHistory
    // A share is pending while the member is in the room without the workspace (one who departed has none to share); one
    // asked for by device, once the roster lists the device (until then its listing brings the next roster anyway).
    && ![...shareMembers(share, currentRoster.body.devices)].some(id => currentRoster.body.memberJoins?.some(j => j.id === id && !j.left && !j.workspace));
  if (compareCurrent && historySame && last && last.rosterSig === currentRoster.signature
    && last.devicesSig === devicesSig && last.removedSig === removedSig && last.vouchesSig === vouchesSig && last.trustSig === trustSig
    && last.onlyMembership === onlyMembership && last.sameDevices && !stale) return {};
  const entries: RosterEntry[] = [];
  for (const dev of status.devices || []) {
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
  const ownerMemberId = stamped.find(e => e.id === deviceId)?.memberId ?? status.ownerId;
  const recorded = stamped.some(e => e.admittedAt !== undefined)
    ? nextMemberJoins(currentRoster, stamped, ownerMemberId, { at: freshAdmissionTime(currentRoster, now) }) : undefined;
  if (recorded) recorded.memberJoins = withWorkspace(currentRoster, recorded.memberJoins, wantHistory, shareMembers(share, recorded.entries));
  if (recorded?.refused.length) console.warn(`The roster records ${MAX_ROSTER_MEMBERS} members, its most: not listing new member(s) ${recorded.refused.map(id => id.slice(0, 8)).join(', ')}.`);
  entries.splice(0, entries.length, ...(recorded?.entries ?? stamped));
  if (!entries.some(e => e.id === deviceId)) return {};
  // Capabilities (relay-crypto.ts, DeviceCapability): this device's own, signed here; another's as its record relays
  // it, checked against its key. A device without one at the required level waits (RosterBody.waiting) with its time
  // and member kept, and is listed again, without a new admission, once it presents one.
  const ownCap = await input.ownCapability();
  const split = await splitByCapability(entries, {
    roomId, current: currentRoster, ...(input.capCache ? { cache: input.capCache } : {}),
    offered: id => (id === deviceId ? ownCap : status.devices?.find(d => d.id === id)?.cap),
  });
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
  // A removal this host asked for is named as one (a revocation: the device signs nothing more) whatever the service says.
  for (const asked of localRemovals) {
    if (activeIds.has(asked.id) || asked.id === deviceId) continue;
    const kept = removedMap.get(asked.id);
    const member = kept?.memberId ? removedMemberOf({ memberId: kept.memberId, role: kept.person ? 'human' : 'agent' })
      : removedMemberOf((currentRoster ? rosterKnown(currentRoster.body) : []).find(d => d.id === asked.id) ?? input.trust().get(asked.id));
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
    const byDev = activeHumanDevices.get(candidate.by);
    if (!byDev || byDev.memberId !== candidate.memberId) continue;
    const prev = adkMap.get(candidate.memberId);
    if (prev && prev.adk === candidate.adk && prev.by === candidate.by && prev.sig === candidate.sig) continue;
    if (await verifyMemberAdk(byDev.sign, roomId, candidate)) {
      adkMap.set(candidate.memberId, { memberId: candidate.memberId, adk: candidate.adk, by: candidate.by, sig: candidate.sig });
    }
  }
  const memberAdks = [...adkMap.values()].sort((a, b) => a.memberId.localeCompare(b.memberId));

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
        && canonicalJson(currentRoster.body.memberAdks ?? null) === canonicalJson(memberAdks.length ? memberAdks : null);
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
    host: deviceId,
    devices: split.devices,
    removed,
    ...(recorded ? { memberJoins: recorded.memberJoins } : {}),
    ...(split.waiting.length ? { waiting: split.waiting } : {}),
    ...(wantHistory ? { historyForNewcomers: true as const } : {}),
    ...(memberAdks.length ? { memberAdks } : {}),
  };
  const roster = await signRoster(body, input.signFn ?? sign);
  return { roster, ...(check ? { check } : {}) };
}

/** Roster version N+1 of `current`, signed by this device (its host), handing the room to `newHostDeviceId`. */
export async function hostTransferRoster(roomId: string, current: SignedRoster, newHostDeviceId: string, now: number): Promise<SignedRoster> {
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
    ...(current.body.historyForNewcomers ? { historyForNewcomers: true as const } : {}),
    ...(current.body.memberAdks?.length ? { memberAdks: current.body.memberAdks } : {}),
  };
  return signRoster(body, sign, { transfer: true });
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
  if (!host && !input.vouches().some(v => v.bound && v.device)) return;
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
    // Someone who is not the host certifies only keys it checked itself, and only its own devices and agents.
    if (!host && (!v.bound || (dev.memberId !== self.memberId && !(member?.role === 'agent' && member.operatorId === self.memberId)))) continue;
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
 * Delivers one multi-device CAS candidate to the coordinator: adopts it ONLY once the coordinator confirms it holds
 * that roster (`holds`), treats `409 stale-roster` as a benign CAS loss (waits for the winning roster on status so no
 * local fork occurs), and counts any other refusal toward `unpublishedTries` while retaining the exact candidate.
 * Returns `true` iff the coordinator confirmed and this device adopted the candidate.
 */
async function deliverPendingCas(p: BrowserPeers, status: RoomStatus, candidate: SignedRoster, now: number): Promise<boolean> {
  let answer: RoomStatus | undefined;
  try {
    answer = answerFields('roster-publish', { roster: candidate }, await p['api'].command('roster-publish', p['roomId'], { roster: candidate })) as RoomStatus;
  } catch (error) {
    if (isStaleRosterError(error)) {
      p['pendingCasStaleAt'] = now;
      p['failoverWait'] = undefined;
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
  await p['verifyIncomingRoster']({ ...status, roster: answer?.roster ?? candidate });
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
  const failoverBase = current && current.body.host !== p['deviceId'] ? current : undefined;
  const isFailoverClaim = !!failoverBase;
  const eligible = !current || isEligibleHostPublisher(current.body, p['deviceId']);
  const multiDeviceCas = !!current && failoverReady && (isFailoverClaim || hasOtherFailoverHost(current.body, p['deviceId']));

  // Nothing is signed while the removals this host recorded cannot be read (removalsUnreadable): a roster could list a
  // device it removed again.
  if (sign && eligible && (!failoverBase || (Boolean(canDeviceFailoverHost(failoverBase.body, p['deviceId'])) && failoverReady))
    && !p['unpublishedLost'] && !(multiDeviceCas && p['pendingCasLost']) && !p['removalsUnreadable']) {
    const prevHostDev = failoverBase ? status.devices?.find(d => d.id === failoverBase.body.host) : undefined;
    const prevHostGone = !!failoverBase && (
      !prevHostDev
      || p['localRemovals'].some(r => r.id === failoverBase.body.host)
      || status.formerDevices?.some(f => f.id === failoverBase.body.host)
    );
    const prevHostOnline = !!failoverBase && !prevHostGone && !!prevHostDev?.session;
    const localAsk = wanted(p, current);
    const hasLocalHostAsk = localAsk.history !== undefined || (localAsk.share !== undefined && localAsk.share.size > 0);
    const next = await nextHostRoster({
      roomId: p['roomId'], deviceId: p['deviceId'], now, status, current, kept: p['rosterHistoryCache'], refreshMs, onlyMembership: false,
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
      ...(failoverBase ? {
        shouldDefer: () => {
          if (!prevHostOnline || hasLocalHostAsk) {
            p['failoverWait'] = undefined;
            return false;
          }
          const wait = p['failoverWait'];
          if (!wait || wait.version !== failoverBase.body.version) {
            p['failoverWait'] = { version: failoverBase.body.version, since: now };
            return true;
          }
          return now - wait.since < HOST_FAILOVER_ONLINE_DEBOUNCE_MS;
        },
      } : {}),
      // History for newcomers and workspace shares as this device, the host, was asked to set them, stamped with the
      // roster they follow (BrowserPeers.historyWanted, workspaceShares; roster-gossip.ts carryAsked carries them on).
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
function wanted(p: BrowserPeers, current: SignedRoster | undefined): { history?: boolean; share?: ReadonlySet<string> } {
  const version = current?.body.version ?? 0, history = p['historyWanted'], shares = p['workspaceShares'];
  return {
    ...(history && history.version === version ? { history: history.on } : {}),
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
 * Signs roster version N+1 handing host authority to `newHostDeviceId` (Section 5.2), for BrowserPeers, as any roster
 * this device signs: kept and adopted at once (this device no longer hosts), then delivered, now and on later passes
 * until the room service has it. The new host takes it from the room service (or holds on this device's claim to it
 * until the service serves it), and signs nothing before.
 */
export async function publishHostTransfer(p: BrowserPeers, newHostDeviceId: string): Promise<SignedRoster> {
  const current = p['verifiedRoster'], status = p['status'];
  if (!current || !status) throw domainError('host-transfer-no-roster', 'No verified roster available for host transfer.');
  if (current.body.host !== p['deviceId']) throw domainError('host-transfer-not-host', 'Only the current host device can sign a host transfer.');
  if (!current.body.devices.some(d => d.id === newHostDeviceId)) {
    throw domainError('host-transfer-target-missing', 'New host device must be present in the verified roster.');
  }
  if (
    p['unpublishedLost']
    || p['unpublished'].length >= MAX_LOCAL_ROSTER_HISTORY
    || p['pendingCas']
    || p['pendingCasLost']
    || p['removalsUnreadable']
    || p['rosterBehind']
    || p['rosterFork']
    || p['rosterAhead']
    || p['rosterPastHistory']()
  ) {
    throw domainError('host-transfer-unsent', 'The room service has not taken the rosters this device signed; try again once it has.');
  }
  const removedIds = p['removedHere'](current).ids;
  const multiDeviceCas = !p['unpublished'].length
    && hasOtherFailoverHost(current.body, p['deviceId'])
    && roomSupportsHostFailover(status, p['deviceId'], { removedIds });
  const roster = await hostTransferRoster(p['roomId'], current, newHostDeviceId, p['now']());
  if (multiDeviceCas) {
    if (
      p['stopped']
      || p['rosterAnchor'] !== current
      || p['pendingCas']
      || p['rosterBehind']
      || p['rosterFork']
      || p['rosterAhead']
      || p['rosterPastHistory']()
    ) {
      throw domainError('host-transfer-unsent', 'The room roster changed before the host transfer could be published; refresh and try again.');
    }
    p['lastRosterPublishAt'] = p['now']();
    await keepPendingCas(p, roster);
    const confirmed = await deliverPendingCas(p, status, roster, p['now']());
    if (!confirmed) {
      throw domainError('host-transfer-unsent', 'The room service could not confirm the host transfer; refresh and try again.');
    }
    return roster;
  }
  if (!await adoptOwn(p, status, roster)) throw domainError('host-transfer-unsent', 'This device already signed a roster under that version; try again once the room service takes it.');
  await deliverUnpublished(p, undefined);
  return roster;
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
  // relays for this key at this release's level is enough. Also advertise `hostFailover: true` once per key so rooms
  // can engage multi-device host failover without splitting legacy v2 peers (and without looping against old servers).
  const capKey = `${id.encPublicKey}|${id.encVersion}`;
  if (keyCurrent && selfDev.cap && selfDev.cap.level >= DEVICE_CAPABILITY_LEVEL
    && await verifyDeviceCapability(id.publicKey, { room: p['roomId'], deviceId: p['deviceId'], enc: id.encPublicKey, encVersion: id.encVersion }, selfDev.cap)) {
    if (selfDev.hostFailover === true || p['hostFailoverAskedFor'] === capKey) return;
  }
  if (keyCurrent && p['capAskedFor'] === capKey && now - p['lastEncPublishAt'] < 60_000) return;
  p['lastEncPublishAt'] = now;
  const binding = await signDeviceEncKey(p['roomId']);
  const cap = await ownCapability(p, binding.enc, binding.encVersion);
  await p['api'].command('profile', p['roomId'], { ...binding, cap, hostFailover: true });
  p['capAskedFor'] = `${binding.enc}|${binding.encVersion}`;
  p['hostFailoverAskedFor'] = `${binding.enc}|${binding.encVersion}`;
}
