/**
 * The checks a device runs on what the room service sends it about a room's devices (roster-trust.ts says what it trusts
 * and why): device records whose id must be the hash of their key, certificates, the rosters it kept across a reload,
 * and the rosters it missed while away. Kept apart from roster-trust.ts so that the room page loads them on first use,
 * out of its first page load.
 */
import { canonicalJson, hashRosterBody, type DeviceCapability, type RosterEntry, type SignedRoster } from './relay-crypto';
import { rosterKnown, verifyDelegatedRosterEntry, verifyDeviceCapability, verifyRoster, verifyRosterHead } from './roster-crypto';

/** A device signs its own capability statement, and checks the one the room service relays for it, on first use too. */
export { rosterSignedAt, signDeviceCapability, verifyDeviceCapability } from './roster-crypto';
export { formerSigner, rosterSigner } from './roster-signer';
import { compareToAnchor, ROSTER_MAX_AHEAD_MS, ROSTER_STALE_MS, type RosterClaim } from './roster-trust';
import { HOST_PIN } from './join-proof';

/** A version and body hash a catch-up must reach (a device's claim, without its head). */
type ClaimTarget = Pick<RosterClaim, 'v' | 'h'>;
import { deviceId as deriveDeviceId, type BrowserDevice, type FormerDevice, type JoinRequest } from './protocol';

/** For Peers, which loads this module on first use: verifyRoster comes with it, out of the first page load. */
export { verifyRoster };
export { messageAudience, rosterServeRule } from './history-roster';

/**
 * Whether a device's claim to hold another roster is the host's word: its head (`s`) verifies under the host of
 * `roster`, the roster this device holds. Only a proven claim holds anything (behind, fork); one that does not verify
 * (no head, a wrong one, or one from a host this device does not know yet because a handoff happened in between) holds
 * nothing. Each distinct claim is checked once per host key (`cache`).
 */
export async function proveClaim(roomId: string, roster: SignedRoster, claim: RosterClaim, cache: Map<string, boolean>): Promise<boolean> {
  const hostKey = roster.body.devices.find(d => d.id === roster.body.host)?.sign;
  if (!hostKey || claim.s.length !== 88) return false;
  const key = `${roomId}|${hostKey}|${claim.v}|${claim.h}|${claim.s}`;
  let proven = cache.get(key);
  if (proven === undefined) {
    proven = await verifyRosterHead(hostKey, roomId, claim);
    if (cache.size >= 256) cache.clear();
    cache.set(key, proven);
  }
  return proven;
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
  reanchoredHost: (version: number, host: string) => `This device was away longer than the room service keeps the room's device lists, and the room's host changed meanwhile: it took version ${version} from the host its operator named (device ${host.slice(0, 8)}), as on a first join.`,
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
}): Promise<{ entries: RosterEntry[]; rejected: TrustRejection[] }> {
  const { roomId, roster, cache } = input;
  const rejected: TrustRejection[] = [];
  if (!Array.isArray(input.candidates) || !input.candidates.length) return { entries: [], rejected };
  const rosterHash = await hashRosterBody(roster.body);
  const byId = new Map<string, RosterEntry[]>();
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
      const step = await verifyRoster(next, { roomId: input.roomId, expectedHostPin: host, legacy: current.body.hv !== 1, ...(consecutive ? { previous: current } : {}) });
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
}): Promise<{ reached: SignedRoster; host: string; before?: SignedRoster; reason?: string; gap?: true }> {
  let current = input.anchor, host = input.anchorHost, before: SignedRoster | undefined;
  const target = input.target ? await targetOf(input.target) : undefined;
  const latest = (input.now ?? Date.now()) + ROSTER_MAX_AHEAD_MS;
  const stop = (reason: string) => ({ reached: current, host, ...(before ? { before } : {}), reason });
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
    before = current; current = candidate; host = verdict.hostDeviceId;
    // The walk ends at the roster the service presents as current: one published since is verified the next time.
    if (target && version === target.version) break;
  }
  return { reached: current, host, ...(before ? { before } : {}) };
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
}): Promise<{ reached?: SignedRoster; host?: string; before?: SignedRoster; reason?: string; fetchFailed?: true; gone?: true }> {
  let at: { reached: SignedRoster; host: string; before?: SignedRoster } = { reached: input.anchor, host: input.anchorHost };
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
    const progressed = walked.reached !== at.reached;
    at = { reached: walked.reached, host: walked.host, ...(walked.before ? { before: walked.before } : at.before ? { before: at.before } : {}) };
    // A gap at the start of an answer: the rosters after `at` are no longer kept (past the service's history).
    if (walked.reason) return { reason: walked.reason, ...(walked.gap ? { gone: true as const } : {}) };
    // Legacy steps count only on the way to a roster with a head: a chain that ends on one is not taken.
    if (at.reached.body.version >= want) return at.reached.body.hv === 1 ? at : { reason: `roster version ${at.reached.body.version} has no head` };
    if (!progressed || (isRecord(answer) && answer.complete === true)) break;
  }
  return { reason: `the room service did not send every roster between version ${at.reached.body.version} and version ${want}` };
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
  // This device hosts the room in the roster it holds: a change of host away from it is always signed by it, so a roster
  // under another key that does not follow from its own is no change of host and no gap to hold for. Refused, nothing held.
  if (!same && input.selfId && input.anchor.body.host === input.selfId) {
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
  fetch: (since: number) => Promise<unknown>;
  selfId?: string;
  delegations?: unknown;
  now?: number;
  /** Whether this device ever held a marked roster (reanchorRoster). */
  everMarked?: boolean;
  /** The pin of a room link opened on this device in this page load (reanchorRoster): judged only past the history. */
  reanchor?: { pin: string };
}): Promise<{ adopted: SignedRoster; host: string; before: SignedRoster | undefined; reanchored?: { hostChanged: boolean }; reanchorSpent?: true }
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
  const take = (adopted: { adopted: SignedRoster; host: string; before: SignedRoster | undefined }) => aheadNotice ? { notice: aheadNotice, ahead: true as const } : adopted;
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
    return take({ adopted: caught.reached, host: caught.host, before: caught.before });
  }
  if (!anchor && input.lost && !input.pinnedHost) return { notice: ['roster-lost', ROSTER_NOTICES.lost] };
  if (!anchor && input.floorLost) return { notice: ['roster-floor-lost', ROSTER_NOTICES.floorLost] };
  const minVersion = Math.max(highest, anchor ? anchor.body.version + 1 : 0);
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
