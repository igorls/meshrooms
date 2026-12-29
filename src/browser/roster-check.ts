/**
 * The checks a device runs on what the room service sends it about a room's devices (roster-trust.ts says what it trusts
 * and why): device records whose id must be the hash of their key, certificates, the rosters it kept across a reload,
 * and the rosters it missed while away. Kept apart from roster-trust.ts so that the room page loads them on first use,
 * out of its first page load.
 */
import { canonicalize, canonicalJson, hashRosterBody, MAX_CLAIM_TRANSFERS, type DeviceCapability, type RosterEntry, type RosterTransfer, type SignedRoster } from './relay-crypto';
import type { MemberCertLimiter } from './roster-bounds';
import { authorizedHostSignKeys, authorizedRosterSignKeys, canDeviceAdminRoster, canDeviceFailoverHost, rosterKnown, verifyDelegatedRosterEntry, verifyDeviceCapability, verifyRoster, verifyRosterHead, verifyRosterTransfer } from './roster-crypto';

/** A device signs its own capability statement, and checks the one the room service relays for it, on first use too. */
export { rosterSignedAt, signDeviceCapability, verifyDeviceCapability } from './roster-crypto';
import { verifiedPriorHosts, type VerifiedHostChain } from './roster-signer';
export { formerSigner, rosterSigner, verifiedPriorHosts, type PriorHostTenure, type VerifiedHostChain } from './roster-signer';
import { addedActiveAdminDevice, adminsEqual, compareToAnchor, ROSTER_CATCH_UP_RETRY_MS, ROSTER_MAX_AHEAD_MS, ROSTER_STALE_MS, type RosterClaim } from './roster-trust';
import { HOST_PIN } from './join-proof';
import { deviceHasWorkspace, workspaceOpen } from './roster-workspace';
import { VFS_EPOCH_HEADER_SIG_DOMAIN, VFS_KEY_GRANT_SIG_DOMAIN, VFS_KEY_WRAP_SIG_DOMAIN } from './vfs/constants';
import { VFS_HAVE_MAX_MISSING_EPOCHS, isVfsKeyEpochPacket, isVfsKeyGrantPacket, isVfsKeyWrapPacket, type VfsPacket } from './vfs/wire';

/** A version and body hash a catch-up must reach (a device's claim, without its head). */
type ClaimTarget = Pick<RosterClaim, 'v' | 'h'>;
import { deviceId as deriveDeviceId, verify, type BrowserDevice, type FormerDevice, type JoinRequest } from './protocol';

/** For Peers, which loads this module on first use: verifyRoster comes with it, out of the first page load. */
export { verifyRoster };
export { messageAudience, rosterServeRule } from './history-roster';

/**
 * Whether a device's claim to hold another roster is the host's word: its head (`s`) verifies under the host of
 * `roster` (or another non-delegated human device of `roster`'s host member eligible for same-member failover), or under
 * a chain of host-transfer statements (`claim.t`) starting from one of those authorized host keys for transfer versions
 * strictly between `roster.body.version` and `claim.v`. Only a proven claim holds anything (behind, fork); one that does
 * not verify holds nothing. Each distinct claim is checked once per anchor version, authorized host key set, and
 * transfer list (`cache`).
 */
export async function proveClaim(roomId: string, roster: SignedRoster, claim: RosterClaim, cache: Map<string, boolean>): Promise<boolean> {
  const signerKeys = authorizedRosterSignKeys(roster);
  const hostKeys = authorizedHostSignKeys(roster);
  if (!signerKeys.length || claim.s.length !== 88) return false;
  const tKey = claim.t?.length ? `|${claim.t.map(tr => `${tr.v}:${tr.h}:${tr.k}:${tr.s}`).join(',')}` : '';
  const key = `${roomId}|${roster.body.version}|${signerKeys.join(',')}|${claim.v}|${claim.h}|${claim.s}${tKey}`;
  let proven = cache.get(key);
  if (proven === undefined) {
    proven = false;
    for (const signerKey of signerKeys) {
      if (await verifyRosterHead(signerKey, roomId, claim)) { proven = true; break; }
    }
    if (!proven && claim.t?.length && claim.v > roster.body.version) {
      const applicable = claim.t.filter(tr => tr.v > roster.body.version && tr.v < claim.v);
      if (applicable.length > 0) {
        for (const startKey of hostKeys) {
          let currentKey = startKey;
          let chainOk = true;
          for (const tr of applicable) {
            if (!await verifyRosterTransfer(currentKey, roomId, tr)) { chainOk = false; break; }
            currentKey = tr.k;
          }
          if (chainOk && await verifyRosterHead(currentKey, roomId, claim)) {
            proven = true;
            break;
          }
        }
      }
    }
    if (cache.size >= 256) cache.clear();
    cache.set(key, proven);
  }
  return proven;
}

/** A verified host-transfer statement from local history with the transfer roster's timestamp `at`. */
export type TimedRosterTransfer = { at: number; tr: RosterTransfer };

/**
 * Extracts all host-transfer statements from `history` (plus `roster`) up to `roster.body.version`, sorted by ascending
 * version and capped at `MAX_CLAIM_TRANSFERS` newest transfers. Used by `recentRosterTransfers` and cached on adoption
 * so relay envelopes can filter by `ROSTER_STALE_MS` synchronously.
 */
export async function extractRosterTransfers(
  roster: SignedRoster,
  history: readonly SignedRoster[],
): Promise<TimedRosterTransfer[]> {
  const byVersion = new Map<number, SignedRoster>();
  for (const r of history) {
    if (r.body.room === roster.body.room && r.body.version <= roster.body.version && typeof r.transfer === 'string' && r.transfer.length === 88) {
      byVersion.set(r.body.version, r);
    }
  }
  if (typeof roster.transfer === 'string' && roster.transfer.length === 88) {
    byVersion.set(roster.body.version, roster);
  }
  if (!byVersion.size) return [];
  const sorted = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version).slice(-MAX_CLAIM_TRANSFERS);
  const out: TimedRosterTransfer[] = [];
  for (const r of sorted) {
    const newHost = r.body.devices.find(d => d.id === r.body.host);
    if (!newHost || typeof r.transfer !== 'string' || r.transfer.length !== 88) continue;
    const h = await hashRosterBody(r.body);
    out.push({ at: r.body.at, tr: { v: r.body.version, h, k: newHost.sign, s: r.transfer } });
  }
  return out;
}

/** Filters pre-extracted transfer statements to those within `windowMs` (default `ROSTER_STALE_MS`) of `now`. */
export function activeRosterTransfers(
  transfers: readonly TimedRosterTransfer[],
  now: number,
  windowMs = ROSTER_STALE_MS,
): RosterTransfer[] | undefined {
  if (!transfers.length) return undefined;
  const active = transfers.filter(item => now - item.at <= windowMs).slice(-MAX_CLAIM_TRANSFERS).map(item => item.tr);
  return active.length ? active : undefined;
}

/**
 * Compact host-transfer statements from `history` within `windowMs` (default `ROSTER_STALE_MS`) of `now`, up to
 * `roster.body.version`. Returns `undefined` when there are none so claims and envelopes add zero bytes.
 */
export async function recentRosterTransfers(
  roster: SignedRoster,
  history: readonly SignedRoster[],
  now: number,
  windowMs = ROSTER_STALE_MS,
): Promise<RosterTransfer[] | undefined> {
  return activeRosterTransfers(await extractRosterTransfers(roster, history), now, windowMs);
}

/** What a room page says (once each, as a network notice) about the rosters and records it refuses or holds back on (Peers). */
export const ROSTER_NOTICES = {
  lost: "The room roster could not be verified: the rosters this device kept cannot be read or do not verify again, and it holds no host pin to tell the room's roster from another. Join the room again with a new link from its host.",
  floorLost: "The room roster could not be verified: this device cannot tell which roster version it accepted last, so an older roster could be passed off as current. Join the room again with a new link from its host.",
  stale: "The room roster has not been renewed by the room's host for over a week: this device sends nothing, opens no direct connection, grants no document keys and takes nothing new from other devices until a newer roster verifies. Messages wait here and go out once one does.",
  ahead: (version: number) => `Ignored a room roster (version ${version}) from the room service: it is dated more than ten minutes ahead of this device's clock. Check this device's clock; if it is right, the roster cannot be trusted.`,
  unlisted: (version: number) => `Ignored a room roster (version ${version}) from the room service: it does not list this device, and this device holds no roster for the room yet. It waits for the host's roster that lists it.`,
  claimBehind: (held: number, claimed: number, device: string, reason: string | undefined) => `Device ${device.slice(0, 8)} holds room roster version ${claimed}, newer than this device's version ${held}, and ${reason ?? 'the room service has not sent the rosters in between'}. Until they verify, this device sends nothing and takes nothing new from other devices.`,
  claimFork: (version: number, device: string) => `Device ${device.slice(0, 8)} holds another room roster under version ${version} than this device does: two rosters were signed under one version. This device sends nothing and takes nothing new from other devices until a newer roster verifies.`,
  resume: (reason: string) => `The room roster this device kept could not be verified again (${reason}); it waits for a newer one from the room's host.`,
  older: (version: number, held: number) => `Ignored an older room roster (version ${version}) from the room service: this device already holds version ${held}.`,
  fork: (version: number) => `Ignored a room roster from the room service that differs from the one this device holds under the same version (${version}).`,
  behind: (held: number, offered: number, reason: string | undefined) => `The room roster could not be verified: this device holds version ${held}, the room service offers version ${offered}, and ${reason}. Until the rosters in between verify, this device keeps version ${held}.`,
  bad: (version: number, reason: string) => `Ignored a room roster (version ${version}) from the room service: ${reason}.`,
  removalIgnored: (id: string) => `The room service still lists device ${id.slice(0, 8)}, which this device asked it to remove: the room's rosters leave it out and name it as removed, so no other device takes it as a member.`,
  reanchorRefused: (version: number, reason: string) => `The room's device list (version ${version}) could not be taken from the room link this page was opened with: ${reason}. Open a new link from the room's host.`,
  reanchoredHost: (version: number, host: string) => `This device was away longer than the room service keeps the room's device lists, and the room's host changed meanwhile: it took version ${version} from the new host vouched for on this device by its fingerprint (device ${host.slice(0, 8)}).`,
  linkPinOther: (pin: string, kept: string) => `The room link this page was opened with names another host (device ${pin.slice(0, 16)}) than the one this device keeps for the room (device ${kept.slice(0, 16)}): the link's host is not taken; the room stays with the host this device knows.`,
  hostChanged: (version: number, anchored: string, _served: string) => `The room service presents a device list (version ${version}) signed by another host than the one this device trusts (device ${anchored.slice(0, 16)}), and says it no longer keeps the lists in between, so this device cannot tell whether the host really changed. It keeps the room as it was and sends nothing new for it. Ask the host, outside the room, to read out their host fingerprint; a new invite is safe only if the fingerprint the host gave directly matches the one the invite names.`,
  key: (id: string) => `Ignored a device record from the room service for device ${id.slice(0, 8)}: its id is not the hash of its key.`,
  cert: (id: string, reason: string) => `Ignored a certificate for device ${id.slice(0, 8)} from the room service: ${reason}.`,
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The member a roster's host device is listed under. */
export function rosterHostMember(roster: SignedRoster | undefined): string | undefined {
  return roster?.body.devices.find(d => d.id === roster.body.host)?.memberId;
}

/**
 * How the host role reached this device's member (`self` is this device) with `next`, a roster it adopts after
 * `previous`, the one it held: `transfer` when `previous` named a host device of another member, `unknown-before` when
 * it held none (it never saw who hosted before: a device that lost its kept rosters, or the room's first roster), and
 * nothing when `next` does not name this device's member the host or `previous` already did. On `transfer`, nothing this
 * device confirmed or admitted by hand before stands as the host's word; on `unknown-before`, only what it recorded
 * while a verified roster named it the host does (BrowserPeers, and the runner's dropByHandAdmissions).
 */
export function hostArrival(previous: SignedRoster | undefined, next: SignedRoster, self: string): 'transfer' | 'unknown-before' | undefined {
  const own = rosterKnown(next.body).find(d => d.id === self);
  if (!own || own.role !== 'human' || rosterHostMember(next) !== own.memberId) return undefined;
  if (!previous) return 'unknown-before';
  return rosterHostMember(previous) !== own.memberId ? 'transfer' : undefined;
}

/**
 * The admissions this device keeps when the host role reaches its member (`arrival`, hostArrival): those whose key it
 * checked (`bound`) and agent links that carry a secret, and with no roster held before, also those made while a verified
 * roster named it the host (`asHost`). The rest were made on a key the room service named, not as the host's word.
 */
export function keptOnHostArrival<T extends { bound?: true; asHost?: true; agentLink?: { key?: string } }>(records: readonly T[], arrival: 'transfer' | 'unknown-before'): T[] {
  return records.filter(r => r.bound || !!r.agentLink?.key || (arrival === 'unknown-before' && r.asHost));
}

/** At most this many certificates are looked at from one status: more than the room can hold devices is not honest. */
export const MAX_DELEGATIONS = 256;

type Screened = {
  devices?: (BrowserDevice & { session?: string })[];
  formerDevices?: FormerDevice[];
  requests?: JoinRequest[];
  request?: JoinRequest;
};

/** Why a record from the service or a peer was not used, for a local diagnostic: device ids only, never keys. */
export type TrustRejection = { id: string; reason: string };

async function keyMatches(id: unknown, publicKey: unknown, cache: Map<string, boolean>): Promise<boolean> {
  if (typeof id !== 'string' || typeof publicKey !== 'string') return false;
  const key = `${id}|${publicKey}`;
  let ok = cache.get(key);
  if (ok === undefined) {
    try { ok = await deriveDeviceId(publicKey) === id; } catch { ok = false; }
    if (cache.size >= 1024) cache.clear();
    cache.set(key, ok);
  }
  return ok;
}

/**
 * The status without any device, former device or join request whose id is not the hash of its key. Such a record
 * would let the service put a key of its own under a device id people already know. Returns the same object when
 * nothing was dropped.
 */
export async function screenServiceDevices<T extends Screened>(status: T, cache: Map<string, boolean>): Promise<{ status: T; rejected: TrustRejection[] }> {
  const rejected: TrustRejection[] = [];
  const keep = async <R>(list: R[] | undefined, pick: (r: R) => { id: unknown; publicKey: unknown }, where: string) => {
    if (!list) return list;
    const out: R[] = [];
    for (const r of list) {
      const { id, publicKey } = pick(r);
      if (await keyMatches(id, publicKey, cache)) out.push(r);
      else rejected.push({ id: typeof id === 'string' ? id : '', reason: `${where}: device id is not the hash of its key` });
    }
    return out.length === list.length ? list : out;
  };
  const devices = await keep(status.devices, d => d, 'device');
  const formerDevices = await keep(status.formerDevices, d => d, 'former device');
  const requests = await keep(status.requests, r => r.device ?? {}, 'join request');
  const request = status.request && !await keyMatches(status.request.device?.id, status.request.device?.publicKey, cache) ? undefined : status.request;
  if (status.request && !request) rejected.push({ id: String(status.request.device?.id ?? ''), reason: 'own join request: device id is not the hash of its key' });
  if (!rejected.length) return { status, rejected };
  const next = { ...status };
  if (devices) next.devices = devices;
  if (formerDevices) next.formerDevices = formerDevices;
  if (requests) next.requests = requests;
  if (status.request) { if (request) next.request = request; else delete next.request; }
  return { status: next, rejected };
}

/**
 * The certified devices `candidates` holds that are valid against `roster`: certified against this exact roster by a
 * device it lists that may certify them, not listed or removed by it, and listed by the service now under the same key,
 * the same member and not as a former device (the service may withdraw a device, never add one). With `members`, the
 * service's record of the member must agree too (a person, or that operator's agent). A device with two certificates
 * that disagree about it is taken from neither, and an agent is not taken under a member another accepted device holds
 * as a person or as another operator's agent.
 */
export async function acceptDelegations(input: {
  roomId: string;
  roster: SignedRoster;
  candidates: unknown;
  devices: readonly { id: string; publicKey: string; memberId?: string; cap?: unknown }[] | undefined;
  formerDevices?: readonly { id: string }[] | undefined;
  members?: readonly { id: string; role?: 'human' | 'agent'; operatorId?: string }[] | undefined;
  /** Verdicts by roster hash and certificate, so a status poll does not re-verify every certificate. */
  cache?: Map<string, string | true>;
  /** Optional per-member limiter on distinct device certifications over time for non-host certifiers (#422). */
  certLimiter?: MemberCertLimiter;
  /** Clock timestamp for `certLimiter` (defaults to `Date.now()`). */
  now?: number;
}): Promise<{ entries: RosterEntry[]; rejected: TrustRejection[] }> {
  const { roomId, roster, cache, certLimiter } = input;
  const now = input.now ?? Date.now();
  const hostMemberId = rosterHostMember(roster);
  const rejected: TrustRejection[] = [];
  if (!Array.isArray(input.candidates) || !input.candidates.length) return { entries: [], rejected };
  const rosterHash = await hashRosterBody(roster.body);
  const byId = new Map<string, RosterEntry[]>();
  const batchNewByMember = new Map<string, Set<string>>();
  for (const raw of input.candidates.slice(0, MAX_DELEGATIONS)) {
    const id = typeof (raw as RosterEntry | null)?.id === 'string' ? (raw as RosterEntry).id : '';
    // A certificate does not cover a capability statement (the device signs that itself): one the device's record carries
    // for the certified key is added, so a certified device is trusted once it shows one (TrustedDevices).
    let candidate = raw;
    const record = input.devices?.find(d => d.id === id);
    const e = raw as Partial<RosterEntry> | null;
    if (record?.cap !== undefined && e && typeof e === 'object' && e.cap === undefined && typeof e.enc === 'string' && typeof e.encVersion === 'number'
      && await verifyDeviceCapability(record.publicKey, { room: roomId, deviceId: id, enc: e.enc, encVersion: e.encVersion }, record.cap)) {
      const { level, at, sig } = record.cap as DeviceCapability;
      candidate = { ...e, cap: { level, at, sig } };
    }
    let key: string;
    try { key = `${rosterHash}|${canonicalJson(candidate)}`; } catch { rejected.push({ id, reason: 'unreadable certificate' }); continue; }
    let verdict = cache?.get(key);
    if (verdict === undefined) {
      const result = await verifyDelegatedRosterEntry(candidate, roster, roomId, { requireBase: true });
      verdict = result.ok ? true : result.reason;
      if (cache) { if (cache.size >= 1024) cache.clear(); cache.set(key, verdict); }
    }
    if (verdict !== true) { rejected.push({ id, reason: verdict }); continue; }
    const entry = candidate as RosterEntry;
    const listed = input.devices?.find(d => d.id === entry.id);
    if (!listed || listed.publicKey !== entry.sign) { rejected.push({ id, reason: 'certified device is not in the room now' }); continue; }
    if (listed.memberId !== undefined && listed.memberId !== entry.memberId) { rejected.push({ id, reason: "certified member differs from the room's record" }); continue; }
    if (input.members) {
      const member = input.members.find(m => m.id === entry.memberId);
      const agrees = entry.role === 'agent'
        ? member?.role === 'agent' && member.operatorId === entry.operatorId
        : !!member && member.role !== 'agent';
      if (!agrees) { rejected.push({ id, reason: "certified member differs from the room's record" }); continue; }
    }
    if (input.formerDevices?.some(d => d.id === entry.id)) { rejected.push({ id, reason: 'certified device has left the room' }); continue; }
    if (certLimiter && entry.cert) {
      const certifierMemberId = entry.cert.adk === true
        ? entry.memberId
        : roster.body.devices.find(d => d.id === entry.cert!.by)?.memberId;
      if (certifierMemberId && certifierMemberId !== hostMemberId && !certLimiter.has(certifierMemberId, entry.id, now)) {
        let added = batchNewByMember.get(certifierMemberId);
        if (!added?.has(entry.id)) {
          if (certLimiter.count(certifierMemberId, now) + (added?.size ?? 0) >= certLimiter.maxPerWindow) {
            rejected.push({ id, reason: 'member certification rate limit exceeded' });
            continue;
          }
          if (!added) { added = new Set(); batchNewByMember.set(certifierMemberId, added); }
          added.add(entry.id);
        }
      }
    }
    const list = byId.get(entry.id) ?? [];
    list.push(entry);
    byId.set(entry.id, list);
  }
  const agreed: RosterEntry[] = [];
  for (const [id, list] of byId) {
    const bodies = new Set(list.map(({ cert: _cert, ...rest }) => canonicalJson(rest)));
    if (bodies.size > 1) { rejected.push({ id, reason: 'conflicting certificates' }); continue; }
    agreed.push(list[0]!);
  }
  // An agent's member is its own: never one another accepted device holds as a person or as another operator's agent.
  const entries = agreed.filter(e => {
    if (e.role !== 'agent') return true;
    const clash = agreed.some(o => o.id !== e.id && o.memberId === e.memberId && (o.role !== 'agent' || o.operatorId !== e.operatorId));
    if (clash) rejected.push({ id: e.id, reason: 'certified agent claims another member' });
    return !clash;
  });
  if (certLimiter) {
    for (const e of entries) {
      const certifierMemberId = e.cert?.adk === true
        ? e.memberId
        : (e.cert ? roster.body.devices.find(d => d.id === e.cert!.by)?.memberId : undefined);
      if (certifierMemberId && certifierMemberId !== hostMemberId) {
        certLimiter.record(certifierMemberId, e.id, now);
      }
    }
  }
  entries.sort((a, b) => a.id.localeCompare(b.id));
  return { entries, rejected };
}

/**
 * Where verification resumes after a reload or a restart, from the rosters this device verified and kept (`history`):
 * the newest of them, verified again along the chain that reached it. A roster that hands the room to a new host is
 * signed by the host before, so it verifies only with the roster before it: the chain is walked from the latest roster
 * that verifies on its own, each next roster against the one before when they are consecutive. Only a chain that
 * reaches the newest kept roster counts.
 *
 * `anchorHost`: the host the chain reached when this device last verified a roster (kept beside the history); the chain
 * must end there. Without it (history kept by an older release), `linkPin`, the host the room link pinned, must sign
 * the roster the chain starts from. A handoff roster whose predecessor is not kept verifies with neither, and is no
 * anchor. `highest` is the newest version kept in any case, so an older roster is refused even then.
 */
export async function resumeRosterAnchor(input: {
  roomId: string;
  history: readonly SignedRoster[];
  anchorHost?: string;
  linkPin?: string;
}): Promise<{ roster?: SignedRoster; host?: string; highest: number; reason?: string }> {
  const history = [...input.history].filter(r => r.body.room === input.roomId).sort((a, b) => a.body.version - b.body.version);
  const highest = history.at(-1)?.body.version ?? 0;
  if (!history.length) return { highest };
  let reason = 'no kept roster verifies';
  for (let start = history.length - 1; start >= 0; start--) {
    // A legacy roster (no head mark) may be the kept anchor, and a step only until the first marked one (no way back).
    const first = await verifyRoster(history[start], { roomId: input.roomId, legacy: !history.slice(0, start).some(r => r.body.hv === 1), ...(!input.anchorHost && input.linkPin ? { expectedHostPin: input.linkPin } : {}) });
    if (!first.ok) { reason = first.reason; continue; }
    let current = history[start]!, host = first.hostDeviceId, reached = true;
    for (let i = start + 1; i < history.length; i++) {
      const next = history[i]!;
      const consecutive = next.body.version === current.body.version + 1;
      // Across a local compaction gap, `current` was already verified along the chain from the standalone
      // self-signed host roster at `history[start]`, so it establishes admin authority (including any companion
      // admin device added in a pinned admin step before the gap).
      const gapAdminAuthority = !consecutive && next.body.by !== undefined && current.body.host === host
        ? current
        : undefined;
      const step = await verifyRoster(next, {
        roomId: input.roomId,
        expectedHostPin: host,
        legacy: current.body.hv !== 1,
        ...(consecutive ? { previous: current } : {}),
        ...(gapAdminAuthority ? { adminAuthority: gapAdminAuthority } : {}),
      });
      if (!step.ok) { reason = step.reason; reached = false; break; }
      current = next; host = step.hostDeviceId;
    }
    if (!reached) continue;
    if (input.anchorHost && host !== input.anchorHost) { reason = 'the kept rosters end at another host than the one this device last verified'; continue; }
    return { roster: current, host, highest };
  }
  return { highest, reason };
}

/**
 * Catching up through every roster between the newest one this device verified (`anchor`, whose host is `anchorHost`)
 * and the room's current one, for a device that was offline while the roster changed (a host transfer among them). Each
 * step must be the next version and verify against the step before it exactly as a roster delivered live does
 * (verifyRoster with `previous`: the same host's key, or a transfer signed by the host before; the hash of the roster
 * before; the next version and no other), so nothing is ever skipped on signatures alone and every rule between two
 * consecutive rosters holds along the way. `steps` is what the room service sent (RosterChainStep); it is untrusted. A
 * step under the anchor's own version must be the anchor. `target`, the roster the service presents as current, must be
 * the step under its version (another one is a fork). The walk stops at the first step that does not verify.
 *
 * Returns the furthest roster reached (the anchor when none), its host, the roster before it (kept beside it: a
 * transfer's roster verifies only against it), and why the walk stopped, if a step failed.
 */
export async function catchUpRoster(input: {
  roomId: string;
  anchor: SignedRoster;
  anchorHost: string;
  steps: readonly unknown[];
  target?: SignedRoster | ClaimTarget;
  entryChecks?: Map<string, string | undefined>;
  now?: number;
}): Promise<{ reached: SignedRoster; host: string; before?: SignedRoster; handoffs?: SignedRoster[]; reason?: string; gap?: true }> {
  let current = input.anchor, host = input.anchorHost, before: SignedRoster | undefined;
  let lastSelfSignedHost: SignedRoster | undefined =
    current.body.by === undefined && current.body.tv === undefined ? current : undefined;
  const handoffByVersion = new Map<number, SignedRoster>();
  const target = input.target ? await targetOf(input.target) : undefined;
  const latest = (input.now ?? Date.now()) + ROSTER_MAX_AHEAD_MS;
  const withHandoffs = () => {
    if (current.body.by !== undefined && lastSelfSignedHost) {
      handoffByVersion.set(lastSelfSignedHost.body.version, lastSelfSignedHost);
    }
    return handoffByVersion.size ? { handoffs: [...handoffByVersion.values()] } : {};
  };
  const stop = (reason: string) => ({ reached: current, host, ...(before ? { before } : {}), ...withHandoffs(), reason });
  for (const step of input.steps) {
    let candidate: SignedRoster;
    if (isRecord(step) && isRecord(step.roster)) candidate = step.roster as unknown as SignedRoster;
    else if (isRecord(step) && isRecord(step.refresh) && Number.isSafeInteger(step.refresh.version) && typeof step.refresh.at === 'number'
      && typeof step.refresh.signature === 'string' && (step.refresh.head === undefined || typeof step.refresh.head === 'string')) {
      // A refresh repeats the roster before it: rebuilt from it here, then verified like any roster (a legacy one has no head).
      const { version, at, signature, head } = step.refresh as { version: number; at: number; signature: string; head?: string };
      candidate = { body: { ...current.body, version, at, prev: await hashRosterBody(current.body) }, signature, ...(head === undefined ? {} : { head }) };
    } else return stop('the room service sent a malformed roster');
    const version = (candidate.body as { version?: unknown } | undefined)?.version;
    if (typeof version !== 'number' || !isRecord(candidate.body)) return stop('the room service sent a malformed roster');
    if (version === current.body.version && current === input.anchor) {
      // The answer starts at the version asked from: it must be the roster this device holds.
      if (await hashRosterBody(candidate.body) !== await hashRosterBody(current.body)) return stop(`the room service's roster version ${version} differs from the one this device holds`);
      continue;
    }
    if (version !== current.body.version + 1) {
      const why = stop(`the room service sent roster version ${version} where version ${current.body.version + 1} was due`);
      // An answer that starts past the version asked for: the service says it no longer keeps the rosters in between.
      return version > current.body.version + 1 && current === input.anchor ? { ...why, gap: true as const } : why;
    }
    if (target && version === target.version && await hashRosterBody(candidate.body) !== target.hash) {
      return stop(`the room service sent two different rosters under version ${version}`);
    }
    if (typeof candidate.body.at === 'number' && candidate.body.at > latest) return stop(`roster version ${version} is dated ahead of this device's clock`);
    const verdict = await verifyRoster(candidate, { roomId: input.roomId, previous: current, expectedHostPin: host, legacy: true, ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}) });
    if (!verdict.ok) return stop(`roster version ${version}: ${verdict.reason}`);
    if (candidate.body.by === undefined && candidate.body.tv === undefined) {
      lastSelfSignedHost = candidate;
    }
    if (
      candidate.body.host !== current.body.host
      || !adminsEqual(candidate.body.admins, current.body.admins)
      || addedActiveAdminDevice(current, candidate)
    ) {
      handoffByVersion.set(current.body.version, current);
      handoffByVersion.set(candidate.body.version, candidate);
    }
    before = current; current = candidate; host = verdict.hostDeviceId;
    // The walk ends at the roster the service presents as current: one published since is verified the next time.
    if (target && version === target.version) break;
  }
  return { reached: current, host, ...(before ? { before } : {}), ...withHandoffs() };
}

/** The version and body hash a catch-up must reach: a roster's, or what a device's signed claim says (roster-trust.ts RosterClaim). */
async function targetOf(target: SignedRoster | ClaimTarget): Promise<{ version: number; hash: string }> {
  return 'body' in target ? { version: target.body.version, hash: await hashRosterBody(target.body) } : { version: target.v, hash: target.h };
}

/**
 * Catches up to `target` by asking the room service for the rosters in between (`fetch`: `roster-chain {since}`), as many
 * answers as it takes up to `maxAnswers`, and walking them with catchUpRoster. The target is the room service's current
 * roster (newer than the anchor and not the next version), or a roster another device of the room says it holds (its
 * signed claim: a version, and the hash its body must have). Only a chain that reaches the target counts: otherwise
 * `reached` is left unset and `reason` says why (a step the service does not have or would not send, one that does not
 * verify, another roster under the target's version), and the device stays at its anchor. Steps come from the room
 * service only, never from the device that made the claim.
 */
export async function catchUpToRoster(input: {
  roomId: string;
  anchor: SignedRoster;
  anchorHost: string;
  target: SignedRoster | ClaimTarget;
  fetch: (since: number) => Promise<unknown>;
  entryChecks?: Map<string, string | undefined>;
  maxAnswers?: number;
  now?: number;
  allowLegacyTarget?: boolean;
}): Promise<{ reached?: SignedRoster; host?: string; before?: SignedRoster; handoffs?: SignedRoster[]; reason?: string; fetchFailed?: true; gone?: true }> {
  let at: { reached: SignedRoster; host: string; before?: SignedRoster } = { reached: input.anchor, host: input.anchorHost };
  const handoffByVersion = new Map<number, SignedRoster>();
  const want = 'body' in input.target ? input.target.body.version : input.target.v;
  for (let i = 0; i < (input.maxAnswers ?? 16); i++) {
    let answer: unknown;
    try { answer = await input.fetch(at.reached.body.version); } catch (error) {
      return { reason: `the room service did not send the rosters after version ${at.reached.body.version} (${error instanceof Error ? error.message : String(error)})`, fetchFailed: true };
    }
    const steps = isRecord(answer) && Array.isArray(answer.steps) ? answer.steps : undefined;
    if (!steps) return { reason: 'the room service sent a malformed roster chain' };
    const walked = await catchUpRoster({ roomId: input.roomId, anchor: at.reached, anchorHost: at.host, steps, target: input.target,
      ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}), ...(input.now !== undefined ? { now: input.now } : {}) });
    for (const h of walked.handoffs ?? []) handoffByVersion.set(h.body.version, h);
    const progressed = walked.reached !== at.reached;
    at = { reached: walked.reached, host: walked.host, ...(walked.before ? { before: walked.before } : at.before ? { before: at.before } : {}) };
    // A gap at the start of an answer: the rosters after `at` are no longer kept (past the service's history).
    if (walked.reason) return { reason: walked.reason, ...(walked.gap ? { gone: true as const } : {}) };
    // Legacy steps count only on the way to a roster with a head: a chain that ends on one is not taken.
    if (at.reached.body.version >= want) {
      if (at.reached.body.hv !== 1 && !input.allowLegacyTarget) return { reason: `roster version ${at.reached.body.version} has no head` };
      return { ...at, ...(handoffByVersion.size ? { handoffs: [...handoffByVersion.values()] } : {}) };
    }
    if (!progressed || (isRecord(answer) && answer.complete === true)) break;
  }
  return { reason: `the room service did not send every roster between version ${at.reached.body.version} and version ${want}` };
}

/**
 * Plans an on-demand delegated `vfs-key-grant` response for `serveVfsHave`, covering both forward epochs
 * (`e > have.latestEpoch`) and explicit historical `have.missingEpochs` (`e < have.latestEpoch`) under
 * per-recipient workspace authorization and verified-successor chaining rules.
 */
export function planDelegatedHaveGrant(input: {
  have: { latestEpoch: number; missingEpochs?: readonly number[] };
  heldEpochs: readonly number[];
  activeEpoch: number;
  getEpochHost: (epoch: number) => string | undefined;
  roster: SignedRoster;
  selfId: string;
  isCurrentRosterHost: boolean;
  target: RosterEntry | undefined;
  targetAuthorized: boolean;
  keyPackets: readonly VfsPacket[];
}): {
  epochs: number[];
  coversActiveTip: boolean;
} | undefined {
  if (!input.target || !input.targetAuthorized) return undefined;
  if (input.roster.body.removed.some(r => r.id === input.target!.id || r.id === input.selfId)) return undefined;
  if (
    !workspaceOpen(input.roster)
    && (!deviceHasWorkspace(input.roster, input.target.id, input.target.memberId) || !deviceHasWorkspace(input.roster, input.selfId))
  ) {
    return undefined;
  }
  const heldSet = new Set(input.heldEpochs);
  const forward = input.heldEpochs.filter(e => e > input.have.latestEpoch);
  const historical = (input.have.missingEpochs ?? []).filter(
    e => e >= 1 && e < input.have.latestEpoch && heldSet.has(e),
  );
  const candidates = [...new Set([...historical, ...forward])].sort((a, b) => a - b);
  if (candidates.length === 0) return undefined;

  const missingOnPeer = new Set(input.have.missingEpochs ?? []);
  const topCandidate = candidates[candidates.length - 1]!;
  const accepted = new Set<number>();
  for (let i = candidates.length - 1; i >= 0; i--) {
    const ep = candidates[i]!;
    if (ep > input.have.latestEpoch) {
      if (ep === topCandidate) {
        const tipHost = input.getEpochHost(ep);
        if (
          input.isCurrentRosterHost
          || tipHost === input.roster.body.host
          || (ep >= 2 && !!tipHost && canDeviceAdminRoster(input.roster.body, tipHost) !== undefined)
        ) {
          accepted.add(ep);
        }
      } else if (accepted.has(ep + 1)) {
        accepted.add(ep);
      }
    } else {
      const peerHoldsSuccessor =
        ep + 1 === input.have.latestEpoch
        || (!missingOnPeer.has(ep + 1) && (missingOnPeer.size < VFS_HAVE_MAX_MISSING_EPOCHS || heldSet.has(ep + 1)));
      if (accepted.has(ep + 1) || peerHoldsSuccessor) accepted.add(ep);
    }
  }
  const epochs = [...accepted].sort((a, b) => a - b);
  if (epochs.length === 0) return undefined;

  const targetEncVersion = input.target.encVersion ?? 1;
  const topRecHost = input.getEpochHost(input.activeEpoch);
  const hostNeedsCommit =
    forward.length > 0 && input.isCurrentRosterHost && !!topRecHost && topRecHost !== input.roster.body.host;
  const coversAllWithBroadcastWrap =
    !hostNeedsCommit
    && targetEncVersion === 1
    && epochs.every(ep =>
      input.keyPackets.some(
        p =>
          p.kind === 'vfs-key-wrap'
          && p.chunk.body.epoch === ep
          && Object.prototype.hasOwnProperty.call(p.chunk.body.wraps, input.target!.id),
      ));
  if (coversAllWithBroadcastWrap) return undefined;

  const coversActiveTip =
    (input.have.latestEpoch >= input.activeEpoch || accepted.has(input.activeEpoch))
    && (input.have.missingEpochs ?? []).every(e => accepted.has(e));
  return { epochs, coversActiveTip };
}

type UnprovenRosterInterval = {
  key: string;
  from: SignedRoster | undefined;
  target: SignedRoster;
  minVersion: number;
  maxVersion: number;
};

type IntervalWalkCursor = {
  targetVersion: number;
  targetHash: string;
  startRoster: SignedRoster;
  reached: SignedRoster;
  host: string;
  handoffs: Map<number, SignedRoster>;
};

export type KeyringBackfillView = {
  readonly selfDeviceId: string;
  readonly selfEncVersion: number;
  readonly activeEpoch: number;
  readonly highestSeenRosterVersion: number;
  readonly hostPin?: string;
  listEpochs(): number[];
  getRecord(epoch: number): {
    rosterVersion: number;
    headerHash: string;
    header: { body: { prevEpochHash: string } };
  } | undefined;
};

function unprovenRosterIntervals(roster: SignedRoster, history: readonly SignedRoster[]): UnprovenRosterInterval[] {
  const byVersion = new Map<number, SignedRoster>();
  for (const r of history) {
    if (r.body.room === roster.body.room && r.body.version < roster.body.version) byVersion.set(r.body.version, r);
  }
  byVersion.set(roster.body.version, roster);
  const chain = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version);
  const intervals: UnprovenRosterInterval[] = [];
  const oldest = chain[0]!;
  if (oldest.body.version > 1 && /^[0-9a-f]{64}$/.test(oldest.body.prev)) {
    intervals.push({
      key: `0:${oldest.body.version}`,
      from: undefined,
      target: oldest,
      minVersion: 1,
      maxVersion: oldest.body.version - 1,
    });
  }
  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1]!, curr = chain[i]!;
    if (curr.body.version > prev.body.version + 1) {
      intervals.push({
        key: `${prev.body.version}:${curr.body.version}`,
        from: prev,
        target: curr,
        minVersion: prev.body.version + 1,
        maxVersion: curr.body.version - 1,
      });
    }
  }
  return intervals;
}

function isHostCoveredInChain(
  hostId: string,
  rosterVersion: number | undefined,
  roster: SignedRoster,
  chain: VerifiedHostChain,
  epoch?: number,
): boolean {
  const allowAdmin = epoch === undefined || epoch >= 2;
  if (rosterVersion !== undefined) {
    if (hostId === roster.body.host && rosterVersion >= chain.currentHostFromVersion && rosterVersion <= roster.body.version) {
      return true;
    }
    if (allowAdmin && canDeviceAdminRoster(roster.body, hostId) !== undefined) {
      const adminFrom = chain.currentAdminFromVersion?.[hostId] ?? 1;
      if (rosterVersion >= adminFrom && rosterVersion <= roster.body.version) return true;
    }
    const tenures = chain.trustedPriorHosts?.[hostId];
    if (tenures?.some(t => rosterVersion >= t.fromVersion && rosterVersion <= t.toVersion && t.toVersion < roster.body.version)) {
      return true;
    }
    if (allowAdmin) {
      const adminTenures = chain.trustedPriorAdmins?.[hostId];
      if (adminTenures?.some(t => rosterVersion >= t.fromVersion && rosterVersion <= t.toVersion && t.toVersion < roster.body.version)) {
        return true;
      }
    }
    return false;
  }
  if (hostId === roster.body.host) return true;
  if (allowAdmin && canDeviceAdminRoster(roster.body, hostId) !== undefined) return true;
  const tenures = chain.trustedPriorHosts?.[hostId];
  if (tenures?.some(t => t.fromVersion <= t.toVersion && t.toVersion < roster.body.version)) return true;
  if (allowAdmin) {
    const adminTenures = chain.trustedPriorAdmins?.[hostId];
    if (adminTenures?.some(t => t.fromVersion <= t.toVersion && t.toVersion < roster.body.version)) return true;
  }
  return false;
}

function isHostPinCoveredInChain(
  hostPin: string | undefined,
  roster: SignedRoster,
  chain: VerifiedHostChain,
): boolean {
  if (!hostPin) return true;
  const p = hostPin.trim().toLowerCase();
  if (!p) return true;
  if (roster.body.host.toLowerCase().startsWith(p)) return true;
  return !!chain.trustedPriorHosts
    && Object.keys(chain.trustedPriorHosts).some(priorId => priorId.toLowerCase().startsWith(p));
}

async function neededIntervalsForKeyPacket(
  roomId: string,
  packet: VfsPacket,
  roster: SignedRoster,
  chain: VerifiedHostChain,
  intervals: readonly UnprovenRosterInterval[],
  keyring: KeyringBackfillView,
): Promise<UnprovenRosterInterval[]> {
  if (intervals.length === 0) return [];
  const pinMissing = !isHostPinCoveredInChain(keyring.hostPin, roster, chain);

  if (isVfsKeyEpochPacket(packet, roomId)) {
    const b = packet.header.body;
    if (b.epoch < 1 || keyring.getRecord(b.epoch)) return [];
    if (b.epoch >= keyring.activeEpoch) {
      if (!pinMissing) return [];
      const activeAdmin = b.epoch >= 2 ? canDeviceAdminRoster(roster.body, b.hostDeviceId) : undefined;
      if (b.hostDeviceId !== roster.body.host && !activeAdmin) return [];
      const minFrom = b.hostDeviceId === roster.body.host
        ? chain.currentHostFromVersion
        : (chain.currentAdminFromVersion?.[b.hostDeviceId] ?? 1);
      if (
        b.rosterVersion < Math.max(minFrom, keyring.highestSeenRosterVersion)
        || b.rosterVersion > roster.body.version
      ) {
        return [];
      }
      const signerSign = activeAdmin?.sign ?? roster.body.devices.find(d => d.id === roster.body.host)?.sign;
      if (!signerSign) return [];
      const sigOk = await verify(
        signerSign,
        canonicalize({ d: VFS_EPOCH_HEADER_SIG_DOMAIN, body: b }),
        packet.header.signature,
      );
      return sigOk ? [...intervals] : [];
    }
    if (b.rosterVersion < 1 || b.rosterVersion >= roster.body.version) return [];
    const covered = isHostCoveredInChain(b.hostDeviceId, b.rosterVersion, roster, chain, b.epoch);
    if (covered && !pinMissing) return [];
    const next = keyring.getRecord(b.epoch + 1);
    if (!next || b.rosterVersion > next.rosterVersion) return [];
    if (await hashRosterBody(b as never) !== next.header.body.prevEpochHash) return [];
    if (pinMissing) return [...intervals];
    return intervals.filter(iv => b.rosterVersion >= iv.minVersion && b.rosterVersion <= iv.maxVersion);
  }

  if (isVfsKeyWrapPacket(packet, roomId)) {
    const cb = packet.chunk.body;
    if (cb.epoch < 1) return [];
    if (!Object.prototype.hasOwnProperty.call(cb.wraps, keyring.selfDeviceId)) return [];
    if (cb.epoch >= keyring.activeEpoch) {
      if (!pinMissing) return [];
      const activeAdmin = cb.epoch >= 2 ? canDeviceAdminRoster(roster.body, cb.senderDeviceId) : undefined;
      if (cb.senderDeviceId !== roster.body.host && !activeAdmin) return [];
      const signerSign = activeAdmin?.sign ?? roster.body.devices.find(d => d.id === roster.body.host)?.sign;
      if (!signerSign) return [];
      const sigOk = await verify(
        signerSign,
        canonicalize({ d: VFS_KEY_WRAP_SIG_DOMAIN, body: cb }),
        packet.chunk.signature,
      );
      return sigOk ? [...intervals] : [];
    }
    const existing = keyring.getRecord(cb.epoch);
    if (existing) {
      if (existing.headerHash !== cb.headerHash) return [];
      const covered = isHostCoveredInChain(cb.senderDeviceId, existing.rosterVersion, roster, chain, cb.epoch);
      if (covered && !pinMissing) return [];
      if (pinMissing) return [...intervals];
      return intervals.filter(iv => existing.rosterVersion >= iv.minVersion && existing.rosterVersion <= iv.maxVersion);
    }
    const covered = isHostCoveredInChain(cb.senderDeviceId, undefined, roster, chain, cb.epoch);
    if (covered && !pinMissing) return [];
    const next = keyring.getRecord(cb.epoch + 1);
    if (!next || next.header.body.prevEpochHash !== cb.headerHash) return [];
    if (pinMissing) return [...intervals];
    let lowerBound = 1;
    for (const heldEp of keyring.listEpochs()) {
      if (heldEp < cb.epoch) lowerBound = Math.max(lowerBound, keyring.getRecord(heldEp)?.rosterVersion ?? 1);
    }
    const upperBound = Math.min(next.rosterVersion, roster.body.version - 1);
    if (lowerBound > upperBound) return [];
    return intervals.filter(iv => iv.minVersion <= upperBound && iv.maxVersion >= lowerBound);
  }

  if (isVfsKeyGrantPacket(packet, roomId)) {
    const gb = packet.grant.body;
    if (gb.recipientDeviceId !== keyring.selfDeviceId || gb.recipientEncVersion !== keyring.selfEncVersion) return [];
    if (gb.rosterVersion < keyring.highestSeenRosterVersion || roster.body.version < keyring.highestSeenRosterVersion) {
      return [];
    }
    if (roster.body.removed.some(r => r.id === gb.granterDeviceId)) return [];
    const granter = roster.body.devices.find(d => d.id === gb.granterDeviceId && d.role === 'human');
    if (!granter) return [];
    const sigOk = await verify(
      granter.sign,
      canonicalize({ d: VFS_KEY_GRANT_SIG_DOMAIN, body: gb }),
      packet.grant.signature,
    );
    if (!sigOk) return [];

    const hashes: string[] = [];
    let prevEp = 0;
    for (const entry of gb.entries) {
      if (entry.header.body.epoch <= prevEp) return [];
      prevEp = entry.header.body.epoch;
      hashes.push(await hashRosterBody(entry.header.body as never));
    }

    const anchored = new Set<number>();
    const neededVersions = new Set<number>();
    const grantedByCurrentHost = gb.granterDeviceId === roster.body.host;
    for (let i = gb.entries.length - 1; i >= 0; i--) {
      const eh = gb.entries[i]!.header.body;
      const entryHash = hashes[i]!;
      const heldNext = keyring.getRecord(eh.epoch + 1);
      const matchesHeldNext =
        !!heldNext && heldNext.header.body.prevEpochHash === entryHash && eh.rosterVersion <= heldNext.rosterVersion;
      const nextEntry = i + 1 < gb.entries.length ? gb.entries[i + 1]!.header.body : undefined;
      const matchesStagedNext =
        !!nextEntry
        && nextEntry.epoch === eh.epoch + 1
        && anchored.has(eh.epoch + 1)
        && nextEntry.prevEpochHash === entryHash
        && eh.rosterVersion <= nextEntry.rosterVersion;
      const isTopForwardTip =
        i === gb.entries.length - 1 && eh.epoch >= keyring.activeEpoch && !heldNext;
      const covered = isHostCoveredInChain(eh.hostDeviceId, eh.rosterVersion, roster, chain, eh.epoch);

      if (matchesHeldNext || matchesStagedNext || (isTopForwardTip && (covered || grantedByCurrentHost))) {
        anchored.add(eh.epoch);
        if (!covered && eh.rosterVersion >= 1 && eh.rosterVersion < roster.body.version) {
          neededVersions.add(eh.rosterVersion);
        }
      }
    }
    if (anchored.size > 0 && pinMissing) return [...intervals];
    if (neededVersions.size === 0) return [];
    return intervals.filter(iv => {
      for (const rv of neededVersions) {
        if (rv >= iv.minVersion && rv <= iv.maxVersion) return true;
      }
      return false;
    });
  }

  return [];
}

type RetainedSuffixSearchCursor = {
  targetVersion: number;
  targetHash: string;
  nextVersion: number;
  include: boolean;
  prevCandidate?: SignedRoster;
  priorHandoffs?: Map<number, SignedRoster>;
};

async function startWalkFromRetainedSuffix(input: {
  roomId: string;
  steps: readonly unknown[];
  complete?: boolean;
  minAfterVersion: number;
  prevCandidate?: SignedRoster;
  target: SignedRoster;
  targetHash: string;
  entryChecks?: Map<string, string | undefined>;
  now?: number;
}): Promise<
  | { kind: 'agedOut' }
  | { kind: 'failed' }
  | { kind: 'needMore'; nextVersion: number; prevCandidate?: SignedRoster }
  | { kind: 'cursor'; cursor: IntervalWalkCursor }
> {
  if (input.steps.length === 0) return { kind: 'agedOut' };
  let prevCand = input.prevCandidate;
  let prevStepVersion: number | undefined;
  let lastVersion = input.minAfterVersion;
  let sawTargetOrBeyond = false;
  let startIdx = -1;
  let startRoster: SignedRoster | undefined;
  let startHost = '';

  for (let i = 0; i < input.steps.length; i++) {
    const s = input.steps[i];
    let cand: SignedRoster;
    if (isRecord(s) && isRecord(s.roster)) {
      cand = s.roster as unknown as SignedRoster;
      if (!isRecord(cand.body) || typeof cand.body.version !== 'number' || !Number.isSafeInteger(cand.body.version)) {
        return { kind: 'failed' };
      }
    } else if (
      isRecord(s)
      && isRecord(s.refresh)
      && typeof s.refresh.version === 'number'
      && Number.isSafeInteger(s.refresh.version)
      && typeof s.refresh.at === 'number'
      && typeof s.refresh.signature === 'string'
      && (s.refresh.head === undefined || typeof s.refresh.head === 'string')
    ) {
      const { version, at, signature, head } = s.refresh as {
        version: number;
        at: number;
        signature: string;
        head?: string;
      };
      if (prevStepVersion !== undefined && version <= prevStepVersion) return { kind: 'failed' };
      if (!prevCand || !isRecord(prevCand.body) || prevCand.body.version + 1 !== version) {
        if (version <= input.minAfterVersion) {
          prevStepVersion = version;
          continue;
        }
        if (version >= input.target.body.version) {
          sawTargetOrBeyond = true;
          break;
        }
        return { kind: 'needMore', nextVersion: version };
      }
      cand = {
        body: {
          ...prevCand.body,
          version,
          at,
          prev: await hashRosterBody(prevCand.body),
        },
        signature,
        ...(head === undefined ? {} : { head }),
      };
    } else {
      return { kind: 'failed' };
    }

    const ver = cand.body.version;
    if (prevStepVersion !== undefined && ver <= prevStepVersion) return { kind: 'failed' };
    prevStepVersion = ver;
    if (ver > lastVersion) lastVersion = ver;
    prevCand = cand;

    if (ver <= input.minAfterVersion) continue;
    if (ver >= input.target.body.version) {
      sawTargetOrBeyond = true;
      break;
    }

    const ok = await verifyRoster(cand, {
      roomId: input.roomId,
      legacy: true,
      ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
    });
    if (ok.ok) {
      startIdx = i;
      startRoster = cand;
      startHost = ok.hostDeviceId;
      break;
    }
  }

  if (!startRoster) {
    if (sawTargetOrBeyond || input.complete === true || lastVersion + 1 >= input.target.body.version) {
      return { kind: 'agedOut' };
    }
    if (lastVersion <= input.minAfterVersion) return { kind: 'failed' };
    return {
      kind: 'needMore',
      nextVersion: lastVersion + 1,
      ...(prevCand ? { prevCandidate: prevCand } : {}),
    };
  }

  const cursor: IntervalWalkCursor = {
    targetVersion: input.target.body.version,
    targetHash: input.targetHash,
    startRoster,
    reached: startRoster,
    host: startHost,
    handoffs: new Map(),
  };
  const remSteps = input.steps.slice(startIdx + 1);
  if (remSteps.length > 0) {
    const walked = await catchUpRoster({
      roomId: input.roomId,
      anchor: cursor.reached,
      anchorHost: cursor.host,
      steps: remSteps,
      target: input.target,
      ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    for (const h of walked.handoffs ?? []) cursor.handoffs.set(h.body.version, h);
    cursor.reached = walked.reached;
    cursor.host = walked.host;
    if (walked.reason) {
      return walked.gap ? { kind: 'agedOut' } : { kind: 'failed' };
    }
  }
  return { kind: 'cursor', cursor };
}

function selectPriorityVersionsForPacket(input: {
  iv: UnprovenRosterInterval;
  recovered: readonly SignedRoster[];
  packet: VfsPacket;
  hostPin?: string;
}): Set<number> {
  if (input.recovered.length <= 16) {
    return new Set(input.recovered.map(r => r.body.version));
  }
  const wantedHosts = new Set<string>();
  const wantedVersions = new Set<number>();
  if (input.packet.kind === 'vfs-key-epoch') {
    wantedHosts.add(input.packet.header.body.hostDeviceId);
    wantedVersions.add(input.packet.header.body.rosterVersion);
  } else if (input.packet.kind === 'vfs-key-wrap') {
    wantedHosts.add(input.packet.chunk.body.senderDeviceId);
  } else if (input.packet.kind === 'vfs-key-grant') {
    for (const e of input.packet.grant.body.entries) {
      wantedHosts.add(e.header.body.hostDeviceId);
      wantedVersions.add(e.header.body.rosterVersion);
    }
  }
  const pin = input.hostPin?.trim().toLowerCase();
  const byVersion = new Map<number, SignedRoster>();
  if (input.iv.from) byVersion.set(input.iv.from.body.version, input.iv.from);
  for (const r of input.recovered) byVersion.set(r.body.version, r);
  byVersion.set(input.iv.target.body.version, input.iv.target);
  const subChain = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version);
  const recoveredSet = new Set(input.recovered.map(r => r.body.version));
  const priority = new Set<number>();

  let runStart = 0;
  for (let i = 1; i <= subChain.length; i++) {
    const ended = i === subChain.length || subChain[i]!.body.host !== subChain[runStart]!.body.host;
    if (!ended) continue;
    const runEnd = i - 1;
    const runHost = subChain[runStart]!.body.host;
    const fromV = runStart === 0 && !input.iv.from ? 1 : subChain[runStart]!.body.version;
    const toV = subChain[runEnd]!.body.version;
    const matchesPin = !!pin && runHost.toLowerCase().startsWith(pin);
    const matchesHost = wantedHosts.has(runHost);
    let matchesVersion = false;
    for (const rv of wantedVersions) {
      if (rv >= fromV && rv <= toV) {
        matchesVersion = true;
        break;
      }
    }
    if (matchesPin || matchesVersion || (matchesHost && wantedVersions.size === 0)) {
      for (const idx of [runStart - 1, runStart, runEnd, runEnd + 1]) {
        const cand = idx >= 0 && idx < subChain.length ? subChain[idx] : undefined;
        if (cand && recoveredSet.has(cand.body.version)) priority.add(cand.body.version);
      }
    }
    runStart = i;
  }
  if (priority.size === 0 && input.recovered.length > 0) {
    for (const r of input.recovered.slice(0, 4)) priority.add(r.body.version);
  }
  return priority;
}

/**
 * Stateful, bounded `roster-chain` backfill tracker shared by browser (`BrowserPeers`) and agent bridge (`runBridge`).
 * - Resolves unproven intervals (including same-host `A -> B -> A` intervals) ONLY when an eligible anchored
 *   historical key packet references an uncovered `(hostDeviceId, rosterVersion)`.
 * - Caps each pass to `maxPagesPerPass` (default 16, `< ROSTER_CHAIN_PER_MINUTE = 30`) while preserving verified
 *   walk progress across passes and transient network/rate-limit errors.
 * - Stages verified recovered rosters in `pendingPersist` and marks an interval completed ONLY after `persist`
 *   succeeds without throwing.
 */
export class HandoffBackfillTracker {
  private readonly completed = new Set<string>();
  private readonly cursors = new Map<string, IntervalWalkCursor>();
  private readonly searchCursors = new Map<string, RetainedSuffixSearchCursor>();
  private readonly pendingPersist = new Map<string, { rosters: SignedRoster[]; priorityVersions: Set<number> }>();
  private readonly retryAfter = new Map<string, number>();
  private inflight?: Promise<void>;

  async resolveForKeyPacket(input: {
    roomId: string;
    roster: SignedRoster;
    readHistory: () => readonly SignedRoster[];
    packet: VfsPacket;
    keyring: KeyringBackfillView;
    fetch: (since: number, include?: boolean) => Promise<unknown>;
    persist: (rosters: readonly SignedRoster[], priorityVersions?: ReadonlySet<number>) => Promise<void>;
    entryChecks?: Map<string, string | undefined>;
    now: number;
    retryMs?: number;
    maxPagesPerPass?: number;
  }): Promise<{ roster: SignedRoster } & VerifiedHostChain & { incomplete?: boolean; readyToContinue?: boolean }> {
    if (this.inflight) await this.inflight;

    const retryMs = input.retryMs ?? ROSTER_CATCH_UP_RETRY_MS;
    const pageBudget = Math.max(1, input.maxPagesPerPass ?? 16);
    const history = input.readHistory();
    const chain = verifiedPriorHosts({ roster: input.roster, history });
    const intervals = unprovenRosterIntervals(input.roster, history);
    const needed = (
      await neededIntervalsForKeyPacket(input.roomId, input.packet, input.roster, chain, intervals, input.keyring)
    ).filter(iv => !this.completed.has(iv.key));
    if (needed.length === 0) return { roster: input.roster, ...chain };

    const ready = needed.filter(iv => (this.retryAfter.get(iv.key) ?? -Infinity) <= input.now);
    let anyIncomplete = ready.length < needed.length;
    if (ready.length === 0) {
      return { roster: input.roster, ...chain, incomplete: true };
    }

    let progressedWithoutError = false;
    const run = (async () => {
      let pagesUsed = 0;
      for (const iv of ready) {
        const stagedPersist = this.pendingPersist.get(iv.key);
        if (stagedPersist) {
          const priority = selectPriorityVersionsForPacket({
            iv,
            recovered: stagedPersist.rosters,
            packet: input.packet,
            hostPin: input.keyring.hostPin,
          });
          for (const v of priority) stagedPersist.priorityVersions.add(v);
          try {
            await input.persist(stagedPersist.rosters, stagedPersist.priorityVersions);
            const postHistory = input.readHistory();
            const retained = [...stagedPersist.priorityVersions].every(v =>
              postHistory.some(r => r.body.version === v),
            );
            if (retained) {
              this.pendingPersist.delete(iv.key);
              this.cursors.delete(iv.key);
              this.searchCursors.delete(iv.key);
              this.retryAfter.delete(iv.key);
              this.completed.add(iv.key);
            } else {
              this.retryAfter.set(iv.key, input.now + retryMs);
              anyIncomplete = true;
            }
          } catch {
            this.retryAfter.set(iv.key, input.now + retryMs);
            anyIncomplete = true;
          }
          continue;
        }

        if (pagesUsed >= pageBudget) {
          anyIncomplete = true;
          break;
        }

        const targetHash = await hashRosterBody(iv.target.body);
        let cur = this.cursors.get(iv.key);
        if (cur && (cur.targetVersion !== iv.target.body.version || cur.targetHash !== targetHash)) {
          this.cursors.delete(iv.key);
          cur = undefined;
        }
        let searchCur = this.searchCursors.get(iv.key);
        if (searchCur && (searchCur.targetVersion !== iv.target.body.version || searchCur.targetHash !== targetHash)) {
          this.searchCursors.delete(iv.key);
          searchCur = undefined;
        }

        let intervalFailed = false;
        let intervalProgressed = false;

        const handleSuffixPage = async (
          steps: readonly unknown[],
          complete: boolean,
          minAfterVersion: number,
          floorVersion: number,
          prevCandidate: SignedRoster | undefined,
          priorHandoffs?: Map<number, SignedRoster>,
        ): Promise<'found' | 'continueSearch' | 'stopped'> => {
          const suffix = await startWalkFromRetainedSuffix({
            roomId: input.roomId,
            steps,
            complete,
            minAfterVersion,
            ...(prevCandidate ? { prevCandidate } : {}),
            target: iv.target,
            targetHash,
            ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
            now: input.now,
          });
          if (suffix.kind === 'cursor') {
            if (priorHandoffs) {
              for (const [ver, h] of priorHandoffs) suffix.cursor.handoffs.set(ver, h);
            }
            cur = suffix.cursor;
            searchCur = undefined;
            this.searchCursors.delete(iv.key);
            this.cursors.set(iv.key, cur);
            intervalProgressed = true;
            if (cur.reached.body.version < iv.target.body.version && complete) {
              this.retryAfter.set(iv.key, input.now + retryMs);
              anyIncomplete = true;
              intervalFailed = true;
              return 'stopped';
            }
            return 'found';
          }
          if (suffix.kind === 'needMore') {
            if (suffix.nextVersion >= iv.target.body.version) {
              searchCur = undefined;
              this.searchCursors.delete(iv.key);
              this.cursors.delete(iv.key);
              this.retryAfter.delete(iv.key);
              this.completed.add(iv.key);
              intervalFailed = true;
              return 'stopped';
            }
            if (suffix.nextVersion <= floorVersion) {
              searchCur = undefined;
              this.searchCursors.delete(iv.key);
              this.cursors.delete(iv.key);
              this.retryAfter.set(iv.key, input.now + retryMs);
              anyIncomplete = true;
              intervalFailed = true;
              return 'stopped';
            }
            searchCur = {
              targetVersion: iv.target.body.version,
              targetHash,
              nextVersion: suffix.nextVersion,
              include: true,
              ...(suffix.prevCandidate ? { prevCandidate: suffix.prevCandidate } : {}),
              ...(priorHandoffs && priorHandoffs.size > 0 ? { priorHandoffs: new Map(priorHandoffs) } : {}),
            };
            cur = undefined;
            this.cursors.delete(iv.key);
            this.searchCursors.set(iv.key, searchCur);
            intervalProgressed = true;
            return 'continueSearch';
          }
          searchCur = undefined;
          this.searchCursors.delete(iv.key);
          this.cursors.delete(iv.key);
          if (suffix.kind === 'agedOut') {
            this.retryAfter.delete(iv.key);
            this.completed.add(iv.key);
          } else {
            this.retryAfter.set(iv.key, input.now + retryMs);
            anyIncomplete = true;
          }
          intervalFailed = true;
          return 'stopped';
        };

        const runSearchLoop = async (): Promise<void> => {
          while (searchCur && !cur && pagesUsed < pageBudget) {
            pagesUsed++;
            let answer: unknown;
            try {
              answer = await input.fetch(
                searchCur.nextVersion,
                searchCur.include ? true : undefined,
              );
            } catch {
              this.searchCursors.set(iv.key, searchCur);
              this.retryAfter.set(iv.key, input.now + retryMs);
              anyIncomplete = true;
              intervalFailed = true;
              return;
            }
            const steps = isRecord(answer) && Array.isArray(answer.steps) ? answer.steps : undefined;
            if (!steps) {
              this.searchCursors.set(iv.key, searchCur);
              this.retryAfter.set(iv.key, input.now + retryMs);
              anyIncomplete = true;
              intervalFailed = true;
              return;
            }
            const complete = isRecord(answer) && answer.complete === true;
            const minAfter = searchCur.include ? Math.max(0, searchCur.nextVersion - 1) : searchCur.nextVersion;
            const floor = searchCur.nextVersion;
            const outcome = await handleSuffixPage(
              steps,
              complete,
              minAfter,
              floor,
              searchCur.prevCandidate,
              searchCur.priorHandoffs,
            );
            if (outcome !== 'continueSearch') return;
          }
        };

        if (!cur && !searchCur) {
          if (iv.from) {
            cur = {
              targetVersion: iv.target.body.version,
              targetHash,
              startRoster: iv.from,
              reached: iv.from,
              host: iv.from.body.host,
              handoffs: new Map(),
            };
          } else {
            searchCur = {
              targetVersion: iv.target.body.version,
              targetHash,
              nextVersion: 0,
              include: false,
            };
          }
        }

        if (searchCur && !cur) {
          await runSearchLoop();
          if (intervalFailed || this.completed.has(iv.key)) continue;
          if (!cur) {
            anyIncomplete = true;
            if (intervalProgressed) progressedWithoutError = true;
            continue;
          }
        }

        while (cur && cur.reached.body.version < iv.target.body.version && pagesUsed < pageBudget) {
          pagesUsed++;
          let answer: unknown;
          try {
            answer = await input.fetch(cur.reached.body.version);
          } catch {
            this.cursors.set(iv.key, cur);
            this.retryAfter.set(iv.key, input.now + retryMs);
            anyIncomplete = true;
            intervalFailed = true;
            break;
          }
          const steps = isRecord(answer) && Array.isArray(answer.steps) ? answer.steps : undefined;
          if (!steps) {
            this.cursors.set(iv.key, cur);
            this.retryAfter.set(iv.key, input.now + retryMs);
            anyIncomplete = true;
            intervalFailed = true;
            break;
          }
          const prevVersion = cur.reached.body.version;
          const walked = await catchUpRoster({
            roomId: input.roomId,
            anchor: cur.reached,
            anchorHost: cur.host,
            steps,
            target: iv.target,
            ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
            now: input.now,
          });
          for (const h of walked.handoffs ?? []) cur.handoffs.set(h.body.version, h);
          cur.reached = walked.reached;
          cur.host = walked.host;
          if (cur.reached.body.version > prevVersion) intervalProgressed = true;

          if (walked.reason) {
            if (walked.gap) {
              // Local anchor predates the service's retention floor: verify the retained suffix into `iv.target`.
              const priorHandoffs = new Map(cur.handoffs);
              const complete = isRecord(answer) && answer.complete === true;
              const outcome = await handleSuffixPage(
                steps,
                complete,
                cur.reached.body.version,
                cur.reached.body.version,
                undefined,
                priorHandoffs,
              );
              if (outcome === 'continueSearch') {
                await runSearchLoop();
              }
              if (intervalFailed || this.completed.has(iv.key) || !cur) break;
              if (cur.reached.body.version >= iv.target.body.version) break;
              continue;
            }
            this.cursors.delete(iv.key);
            this.retryAfter.set(iv.key, input.now + retryMs);
            anyIncomplete = true;
            intervalFailed = true;
            break;
          }
          this.cursors.set(iv.key, cur);
          if (cur.reached.body.version >= iv.target.body.version) break;
          if (cur.reached.body.version === prevVersion || (isRecord(answer) && answer.complete === true)) {
            this.retryAfter.set(iv.key, input.now + retryMs);
            anyIncomplete = true;
            intervalFailed = true;
            break;
          }
        }

        if (intervalFailed || this.completed.has(iv.key)) continue;
        if (!cur) {
          anyIncomplete = true;
          if (intervalProgressed) progressedWithoutError = true;
          continue;
        }

        if (
          cur.reached.body.version === iv.target.body.version
          && await hashRosterBody(cur.reached.body) === targetHash
        ) {
          const dedup = new Map<number, SignedRoster>();
          if (cur.startRoster !== iv.from && cur.startRoster.body.version < iv.target.body.version) {
            dedup.set(cur.startRoster.body.version, cur.startRoster);
          }
          for (const h of cur.handoffs.values()) {
            if (h.body.version < iv.target.body.version) dedup.set(h.body.version, h);
          }
          dedup.delete(iv.target.body.version);
          const recovered = [...dedup.values()].sort((a, b) => a.body.version - b.body.version);
          this.cursors.delete(iv.key);
          this.searchCursors.delete(iv.key);
          if (recovered.length === 0) {
            this.retryAfter.delete(iv.key);
            this.completed.add(iv.key);
          } else {
            const priorityVersions = selectPriorityVersionsForPacket({
              iv,
              recovered,
              packet: input.packet,
              hostPin: input.keyring.hostPin,
            });
            this.pendingPersist.set(iv.key, { rosters: recovered, priorityVersions });
            try {
              await input.persist(recovered, priorityVersions);
              const postHistory = input.readHistory();
              const retained = [...priorityVersions].every(v =>
                postHistory.some(r => r.body.version === v),
              );
              if (retained) {
                this.pendingPersist.delete(iv.key);
                this.retryAfter.delete(iv.key);
                this.completed.add(iv.key);
              } else {
                this.retryAfter.set(iv.key, input.now + retryMs);
                anyIncomplete = true;
              }
            } catch {
              this.retryAfter.set(iv.key, input.now + retryMs);
              anyIncomplete = true;
            }
          }
        } else {
          // Hit `pageBudget` cleanly while making verified progress: keep `cur` ready for the next bounded pass.
          anyIncomplete = true;
          if (intervalProgressed) progressedWithoutError = true;
        }
      }
    })().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    await run;

    const freshHistory = input.readHistory();
    const freshChain = verifiedPriorHosts({ roster: input.roster, history: freshHistory });
    return {
      roster: input.roster,
      ...freshChain,
      ...(anyIncomplete ? { incomplete: true } : {}),
      ...(progressedWithoutError ? { readyToContinue: true } : {}),
    };
  }
}

/** Whether two host pins (32 to 64 hex characters, or a whole device id) name the same device. */
export const samePin = (a: string, b: string) => HOST_PIN.test(a) && HOST_PIN.test(b) && (a.startsWith(b) || b.startsWith(a));

/**
 * Re-anchoring a device whose roster fell out of the history the room service keeps (judgePastHistory): never on the
 * service's word alone, only on a room link opened for it (`pin`, its host pin). Without `newHost` the pin must name
 * the host this device is anchored to (`anchoredHost`): the same host, which signs the roster again. With `newHost`
 * (only the bridge's operator, who typed the new host's fingerprint: `reanchor --new-host`), the pin names the roster's
 * host, another device. The roster must verify on its own under the pin, be newer than any this device accepted, be
 * dated within the staleness window and not ahead, and list this device (a device removed meanwhile stays out). Once
 * this device has held a marked roster (`everMarked`), a legacy one is refused.
 */
export async function reanchorRoster(input: {
  roomId: string;
  incoming: SignedRoster;
  anchor: SignedRoster | undefined;
  anchoredHost: string;
  highest: number;
  pin: string;
  newHost?: boolean;
  everMarked: boolean;
  selfId?: string;
  delegations?: unknown;
  now: number;
}): Promise<{ host: string } | { reason: string }> {
  const { incoming, now } = input;
  if (!HOST_PIN.test(input.pin) || /^0+$/.test(input.pin)) return { reason: 'the room link carries no usable host pin' };
  if (!input.newHost && !samePin(input.pin, input.anchoredHost)) return { reason: `the room link names another host (${input.pin.slice(0, 16)}) than the one this device holds the room under (${input.anchoredHost.slice(0, 16)})` };
  if (incoming.body.version <= Math.max(input.highest, input.anchor?.body.version ?? 0)) return { reason: 'it is not newer than the device list this device holds' };
  if (input.everMarked && incoming.body.hv !== 1) return { reason: 'it has no head, and this device already held a device list with one' };
  const verified = await verifyRoster(incoming, { roomId: input.roomId, expectedHostPin: input.pin, legacy: !input.everMarked });
  if (!verified.ok) return { reason: verified.reason };
  if (!input.newHost && !samePin(verified.hostDeviceId, input.anchoredHost)) return { reason: 'it was signed by another host than the one this device holds the room under' };
  if (now - incoming.body.at > ROSTER_STALE_MS) return { reason: 'it is older than the staleness window' };
  if (incoming.body.at > now + ROSTER_MAX_AHEAD_MS) return { reason: "it is dated ahead of this device's clock" };
  if (!input.selfId || !await listsDevice(incoming, input.roomId, input.selfId, input.delegations)) return { reason: 'it does not list this device' };
  return { host: verified.hostDeviceId };
}

/**
 * What a device makes of the roster the room service serves once the service has said it no longer keeps the rosters
 * after the one the device holds (catchUpToRoster `gone`). Only a roster that verifies on its own counts at all:
 * otherwise the device is just behind, as for any failed catch-up (`unverified`). Signed by the host this device holds
 * the room under (`anchoredHost`), the device needs a link from that host (`relink`), and takes the roster again on one
 * (`reanchor`, the pin of a link opened for it: reanchorRoster). Signed by another host, the room's host changed while
 * the device was away (`hostChanged`): that is never taken from a link that was opened, only, on a bridge, from its
 * operator typing the new host's fingerprint (`reanchor.newHost`). `refused` says why a link given was not used.
 */
export type PastHistory =
  | { kind: 'unverified'; reason: string; host?: true }
  | { kind: 'relink'; refused?: string }
  | { kind: 'hostChanged'; anchored: string; served: string; refused?: string }
  | { kind: 'reanchored'; host: string; hostChanged: boolean };
export async function judgePastHistory(input: {
  roomId: string;
  incoming: SignedRoster;
  anchor: SignedRoster;
  anchoredHost: string;
  highest: number;
  everMarked: boolean;
  selfId?: string;
  delegations?: unknown;
  now: number;
  reanchor?: { pin: string; newHost?: boolean };
}): Promise<PastHistory> {
  const own = await verifyRoster(input.incoming, { roomId: input.roomId, legacy: !input.everMarked });
  if (!own.ok) return { kind: 'unverified', reason: own.reason };
  const same = samePin(own.hostDeviceId, input.anchoredHost);
  // This device hosts the room in the roster it holds: a cross-member change of host away from it is always signed by
  // it, so a roster under an unrelated key that does not follow from its own is ignored (nothing held). When the served
  // roster is signed by another non-delegated human device of this same host member that was already in `anchor`, that
  // companion device may have legitimately failed over while this device was offline past history -> hold as hostChanged.
  if (!same && input.selfId && input.anchor.body.host === input.selfId && !canDeviceFailoverHost(input.anchor.body, own.hostDeviceId)) {
    return { kind: 'unverified', host: true, reason: 'it is signed by another device than this one, which hosts the room, and does not follow from a roster this device signed' };
  }
  const link = input.reanchor;
  const take = async (newHost: boolean) => reanchorRoster({ roomId: input.roomId, incoming: input.incoming, anchor: input.anchor, anchoredHost: input.anchoredHost,
    highest: input.highest, pin: link!.pin, newHost, everMarked: input.everMarked, selfId: input.selfId, delegations: input.delegations, now: input.now });
  if (same) {
    if (!link) return { kind: 'relink' };
    const again = await take(false);
    return 'reason' in again ? { kind: 'relink', refused: again.reason } : { kind: 'reanchored', host: again.host, hostChanged: false };
  }
  const changed = { kind: 'hostChanged' as const, anchored: input.anchoredHost, served: own.hostDeviceId };
  if (!link) return changed;
  if (!link.newHost) return { ...changed, refused: "the room's host changed while this device was away, and a host change is never taken from a room link" };
  // The served host's fingerprint is the service's to choose: never echoed back where an operator could copy it.
  if (!samePin(link.pin, own.hostDeviceId)) return { ...changed, refused: `the new host's fingerprint given (${link.pin.slice(0, 16)}) is not the host of the device list served; the fingerprint has to come from the host directly` };
  const again = await take(true);
  return 'reason' in again ? { ...changed, refused: again.reason } : { kind: 'reanchored', host: again.host, hostChanged: true };
}

/** A catch-up attempt (judgeIncomingRoster): the version it went for, when, and whether it is still running. */
export type CatchUpAttempt = { version: number; at: number; running?: boolean };

/**
 * What a browser device makes of the roster the room service serves (peers.ts verifyIncomingRoster): the roster to adopt,
 * with its host and the roster before it, or nothing, with the trust notice to give when that is worth saying. A roster
 * older than or forking from the anchor is refused (compareToAnchor); one more than a version ahead is caught up to
 * through every roster in between (catchUpToRoster, tried again only after `retryMs`); a device that lost its anchor or
 * its floor adopts nothing; anything else must verify as the anchor's next version, from the pinned host. A roster dated
 * more than ROSTER_MAX_AHEAD_MS ahead of this device's clock is refused (it would stay fresh past the staleness window);
 * if it verifies in every other respect it proves a newer roster exists, so the device holds (`ahead`) until one is
 * accepted: a clock running days behind must not keep a device working on the roster it holds. A first roster (no anchor) must list this device (`selfId`), in its body or by a certificate made against it
 * (`delegations`): the room service cannot start a device that holds no roster yet on an old one (`unlisted`).
 */
export async function judgeIncomingRoster(input: {
  roomId: string;
  incoming: SignedRoster;
  anchor: SignedRoster | undefined;
  highest: number;
  pinnedHost: string | undefined;
  lost: boolean;
  floorLost: boolean;
  entryChecks: Map<string, string | undefined>;
  tried: CatchUpAttempt | undefined;
  mark: (attempt: CatchUpAttempt) => void;
  retryMs: number;
  fetch: (since: number, options?: { fromHost?: true }) => Promise<unknown>;
  selfId?: string;
  delegations?: unknown;
  now?: number;
  /** Whether this device ever held a marked roster (reanchorRoster). */
  everMarked?: boolean;
  /** The pin of a room link opened on this device in this page load (reanchorRoster): judged only past the history. */
  reanchor?: { pin: string };
}): Promise<{ adopted: SignedRoster; host: string; before: SignedRoster | undefined; handoffs?: SignedRoster[]; reanchored?: { hostChanged: boolean }; reanchorSpent?: true }
  | { notice?: [string, string]; unlisted?: true; ahead?: true; relink?: true; hostChanged?: { anchored: string; served: string }; reanchorSpent?: true; pending?: true; ignoredAsHost?: true }> {
  const { incoming, anchor, highest } = input;
  const version = incoming.body.version;
  const verdict = await compareToAnchor(incoming, anchor, highest);
  if (verdict === 'same') return {};
  // Dated ahead: judged as if this device's clock read the roster's date, and held instead of adopted if it verifies.
  const aheadNotice: [string, string] | undefined = incoming.body.at > (input.now ?? Date.now()) + ROSTER_MAX_AHEAD_MS
    ? [`roster-ahead:${version}`, ROSTER_NOTICES.ahead(version)] : undefined;
  if (aheadNotice && verdict !== 'newer') return { notice: aheadNotice };
  const now = aheadNotice ? incoming.body.at : input.now ?? Date.now();
  const take = (adopted: { adopted: SignedRoster; host: string; before: SignedRoster | undefined; handoffs?: SignedRoster[] }) => aheadNotice ? { notice: aheadNotice, ahead: true as const } : adopted;
  if (verdict === 'older') return { notice: [`roster-old:${version}`, ROSTER_NOTICES.older(version, Math.max(highest, anchor?.body.version ?? 0))] };
  if (verdict === 'fork') return { notice: [`roster-fork:${version}`, ROSTER_NOTICES.fork(version)] };
  if (anchor && version !== anchor.body.version + 1) {
    // Behind by more than one version (offline while the roster changed, a host transfer perhaps): every roster in
    // between is fetched and verified in order from the anchor. Nothing is skipped on signatures alone; until the chain
    // reaches this roster, the device keeps its anchor.
    const tried = input.tried;
    if (tried?.running || (tried && tried.version >= version && Date.now() - tried.at < input.retryMs)) return { pending: true };
    input.mark({ version, at: Date.now(), running: true });
    let caught: Awaited<ReturnType<typeof catchUpToRoster>>;
    try {
      caught = await catchUpToRoster({ roomId: input.roomId, anchor, anchorHost: input.pinnedHost ?? anchor.body.host, target: incoming, entryChecks: input.entryChecks, fetch: input.fetch, now });
    } finally { input.mark({ version, at: Date.now() }); }
    if (!caught.reached || !caught.host) {
      const behind: [string, string] = [`roster-behind:${anchor.body.version}:${version}:${caught.reason}`, ROSTER_NOTICES.behind(anchor.body.version, version, caught.reason)];
      // Only an answer in which the service says it no longer keeps the rosters in between (never a fetch that failed, a
      // chain that just does not reach, or a roster that does not verify) leaves this device to a link from the host.
      if (!caught.gone || aheadNotice) return { notice: behind };
      const anchoredHost = input.pinnedHost ?? anchor.body.host;
      const past = await judgePastHistory({ roomId: input.roomId, incoming, anchor, anchoredHost, highest, everMarked: !!input.everMarked,
        selfId: input.selfId, delegations: input.delegations, now: input.now ?? Date.now(), ...(input.reanchor ? { reanchor: { pin: input.reanchor.pin } } : {}) });
      const spent = input.reanchor ? { reanchorSpent: true as const } : {};
      if (past.kind === 'unverified') return { notice: [`roster-bad:${version}:${past.reason}`, ROSTER_NOTICES.bad(version, past.reason)], ...(past.host ? { ignoredAsHost: true as const } : {}) };
      if (past.kind === 'relink') {
        return { notice: past.refused ? [`roster-reanchor:${version}:${past.refused}`, ROSTER_NOTICES.reanchorRefused(version, past.refused)] : behind, relink: true, ...spent };
      }
      if (past.kind === 'hostChanged') {
        return { notice: [`roster-host-changed:${version}:${past.served}`, ROSTER_NOTICES.hostChanged(version, past.anchored, past.served)], hostChanged: { anchored: past.anchored, served: past.served }, ...spent };
      }
      return { adopted: incoming, host: past.host, before: undefined, reanchored: { hostChanged: past.hostChanged }, ...spent };
    }
    return take({ adopted: caught.reached, host: caught.host, before: caught.before, ...(caught.handoffs ? { handoffs: caught.handoffs } : {}) });
  }
  if (!anchor && input.lost && !input.pinnedHost) return { notice: ['roster-lost', ROSTER_NOTICES.lost] };
  if (!anchor && input.floorLost) return { notice: ['roster-floor-lost', ROSTER_NOTICES.floorLost] };
  const minVersion = Math.max(highest, anchor ? anchor.body.version + 1 : 0);
  // Newcomer joining while host is offline and the latest served roster is admin-signed (`body.by`):
  // fetch from the latest host-signed roster (`fromHost: true`), verify that host-signed base directly
  // under `expectedHostPin`, and walk every step consecutively up to `incoming`.
  if (!anchor && incoming.body.by !== undefined) {
    if (minVersion > 0 && version < minVersion) {
      return { notice: [`roster-bad:${version}:Roster rollback rejected`, ROSTER_NOTICES.bad(version, `Roster rollback rejected: version ${version} < minVersion ${minVersion}`)] };
    }
    const tried = input.tried;
    if (tried?.running || (tried && tried.version >= version && Date.now() - tried.at < input.retryMs)) return { pending: true };
    input.mark({ version, at: Date.now(), running: true });
    try {
      const verifiedChain = await verifyAdminTipFromHostChain({
        roomId: input.roomId,
        incoming,
        expectedHostPin: input.pinnedHost,
        fetch: input.fetch,
        entryChecks: input.entryChecks,
        now,
      });
      if (!verifiedChain.ok) {
        return { notice: [`roster-bad:${version}:${verifiedChain.reason}`, ROSTER_NOTICES.bad(version, verifiedChain.reason)] };
      }
      if (input.selfId && !await listsDevice(verifiedChain.roster, input.roomId, input.selfId, input.delegations)) {
        return { notice: [`roster-unlisted:${version}`, ROSTER_NOTICES.unlisted(version)], unlisted: true };
      }
      return take({ adopted: verifiedChain.roster, host: verifiedChain.host, before: verifiedChain.before, handoffs: verifiedChain.handoffs });
    } finally {
      input.mark({ version, at: Date.now() });
    }
  }
  const result = await verifyRoster(incoming, {
    roomId: input.roomId,
    expectedHostPin: input.pinnedHost,
    ...(anchor ? { previous: anchor } : {}),
    ...(minVersion > 0 ? { minVersion } : {}),
  });
  if (!result.ok) return { notice: [`roster-bad:${version}:${result.reason}`, ROSTER_NOTICES.bad(version, result.reason)] };
  if (!anchor && input.selfId && !await listsDevice(incoming, input.roomId, input.selfId, input.delegations)) {
    return { notice: [`roster-unlisted:${version}`, ROSTER_NOTICES.unlisted(version)], unlisted: true };
  }
  return take({ adopted: incoming, host: result.hostDeviceId, before: anchor });
}

/**
 * Verifies an admin-signed incoming roster (`incoming.body.by !== undefined`) when a device has no local anchor yet
 * (e.g. newcomer joining while the Host is offline): fetches the chain starting from the latest host-signed roster
 * (`fromHost: true`), verifies that host-signed base standalone against `expectedHostPin`, and walks every subsequent
 * admin-signed step consecutively to `incoming`, returning the verified chain (including the host-signed base in
 * `handoffs` so restart recovery keeps it).
 */
export async function verifyAdminTipFromHostChain(input: {
  roomId: string;
  incoming: SignedRoster;
  expectedHostPin?: string;
  fetch: (since: number, options?: { fromHost?: true }) => Promise<unknown>;
  entryChecks?: Map<string, string | undefined>;
  now?: number;
}): Promise<{ ok: true; roster: SignedRoster; host: string; before?: SignedRoster; handoffs: SignedRoster[] } | { ok: false; reason: string }> {
  const { roomId, incoming } = input;
  const version = incoming.body.version;
  const now = input.now ?? Date.now();
  let answer: unknown;
  try {
    answer = await input.fetch(0, { fromHost: true });
  } catch (error) {
    return { ok: false, reason: `the room service did not send the host-signed roster chain (${error instanceof Error ? error.message : String(error)})` };
  }
  const steps = isRecord(answer) && Array.isArray(answer.steps) ? answer.steps : undefined;
  if (!steps || steps.length === 0) {
    return { ok: false, reason: 'Admin-signed roster requires previous roster' };
  }
  let baseIdx = -1;
  let baseRoster: SignedRoster | undefined;
  let baseHost = '';
  let lastErr = 'Admin-signed roster requires a verified host-signed base roster';
  const latest = now + ROSTER_MAX_AHEAD_MS;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!isRecord(s) || !isRecord(s.roster)) continue;
    const cand = s.roster as unknown as SignedRoster;
    if (!isRecord(cand.body) || cand.body.by !== undefined || cand.body.tv === 1 || typeof cand.body.version !== 'number' || cand.body.version >= version) continue;
    if (typeof cand.body.at === 'number' && cand.body.at > latest) {
      lastErr = `roster version ${cand.body.version} is dated ahead of this device's clock`;
      continue;
    }
    const v = await verifyRoster(cand, {
      roomId,
      expectedHostPin: input.expectedHostPin,
      legacy: true,
      ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
    });
    if (v.ok) {
      baseIdx = i;
      baseRoster = cand;
      baseHost = v.hostDeviceId;
      break;
    }
    lastErr = v.reason;
  }
  if (!baseRoster) return { ok: false, reason: lastErr };
  const walked = await catchUpRoster({
    roomId,
    anchor: baseRoster,
    anchorHost: baseHost,
    steps: steps.slice(baseIdx + 1),
    target: incoming,
    ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
    now,
  });
  let reached = walked.reached, host = walked.host, before = walked.before;
  const handoffByVer = new Map<number, SignedRoster>([[baseRoster.body.version, baseRoster]]);
  for (const h of walked.handoffs ?? []) handoffByVer.set(h.body.version, h);
  if (walked.reason) return { ok: false, reason: walked.reason };
  if (reached.body.version < version) {
    const more = await catchUpToRoster({
      roomId,
      anchor: reached,
      anchorHost: host,
      target: incoming,
      ...(input.entryChecks ? { entryChecks: input.entryChecks } : {}),
      fetch: since => input.fetch(since),
      now,
    });
    if (!more.reached || !more.host) {
      return { ok: false, reason: more.reason ?? 'the room service did not send every roster to verify admin authority' };
    }
    reached = more.reached;
    host = more.host;
    before = more.before ?? before;
    for (const h of more.handoffs ?? []) handoffByVer.set(h.body.version, h);
  }
  if (reached.body.version !== version || await hashRosterBody(reached.body) !== await hashRosterBody(incoming.body)) {
    return { ok: false, reason: 'Admin-signed roster chain did not reach served roster' };
  }
  return { ok: true, roster: reached, host, ...(before ? { before } : {}), handoffs: [...handoffByVer.values()] };
}

/** Whether `roster` lists device `id`: in its body, or by a certificate among `delegations` that verifies against it. */
export async function listsDevice(roster: SignedRoster, roomId: string, id: string, delegations: unknown): Promise<boolean> {
  if (roster.body.devices.some(d => d.id === id)) return true;
  if (!Array.isArray(delegations)) return false;
  for (const candidate of delegations.slice(0, MAX_DELEGATIONS)) {
    if ((candidate as RosterEntry | null)?.id !== id) continue;
    if ((await verifyDelegatedRosterEntry(candidate, roster, roomId, { requireBase: true })).ok) return true;
  }
  return false;
}
