/**
 * Host-signed rosters and delegated roster entries (Section 5.2): signing a certificate for a device the roster does not
 * list yet, verifying one, and verifying a roster (its shape, its chain to the roster before, its host's signature, and
 * every entry's key bindings, capability statements and certificates), and the host's split of its next roster by
 * capability (splitByCapability). Kept apart from relay-crypto.ts, which holds the relay's encryption and
 * signing, so that a room page loads these on first use (roster-check.ts, roster-publish.ts), out of its first page load.
 */
import { HOST_PIN } from './join-proof';
import { deviceId, verify } from './protocol';
import {
  DEVICE_CAPABILITY_LEVEL, MAX_ROOM_ADMINS, MAX_ROSTER_MEMBERS, MAX_ROSTER_REMOVED, MAX_ROSTER_TIME, RELAY_PROTOCOL_VERSION, canonicalJson, canonicalize, hasCapability, hashRosterBody,
  importEncPublicKey, rosterHead, rosterTransfer, verifyEncBinding, type DeviceCapability, type MemberAdk, type MemberJoin,
  type RemovedRosterEntry, type RosterBody, type RosterCert, type RosterCertBase, type RosterEntry, type RosterTransfer, type SignFn, type SignedRoster,
  type VerifyRosterOptions, type VerifyRosterResult,
} from './relay-crypto';
import {
  authorizedHostSignKeys, authorizedRosterSignKeys, canDeviceAdminRoster, canDeviceFailoverHost,
  hasOtherFailoverHost, hasOtherRosterPublisher, isEligibleHostPublisher, isEligibleRosterPublisher,
  isRoomAdminMember, roomSupportsAdmins, roomSupportsHostFailover, rosterHostMember,
} from './roster-trust';
export {
  authorizedHostSignKeys, authorizedRosterSignKeys, canDeviceAdminRoster, canDeviceFailoverHost,
  hasOtherFailoverHost, hasOtherRosterPublisher, isEligibleHostPublisher, isEligibleRosterPublisher,
  isRoomAdminMember, roomSupportsAdmins, roomSupportsHostFailover, rosterHostMember,
};

/**
 * Whether a verified roster may be used: every device it lists carries a capability at or above the required level. A
 * roster from a host on an older release lists devices without one; a device holding such a roster keeps it as the
 * anchor its chain is checked against, but trusts no device by it (roster-trust.ts, TrustedDevices).
 */
export const rosterUsable = (roster: { body: { devices: readonly { cap?: DeviceCapability }[] } } | undefined): boolean =>
  !!roster && roster.body.devices.every(d => hasCapability(d));

/**
 * The `at` a roster host signs, and a device its capability statement: its own clock, not the roster before's (a clock
 * that ran ahead once does not stick), within the times a roster may carry.
 */
export const rosterSignedAt = (now: number): number => Math.max(1, Math.min(MAX_ROSTER_TIME, Math.floor(now)));

/** Every device a roster knows: the ones it lists and the ones waiting for a capability (RosterBody.waiting). */
export const rosterKnown = (body: Pick<RosterBody, 'devices' | 'waiting'>): RosterEntry[] => [...body.devices, ...(body.waiting ?? [])];

/**
 * A roster entry's admission time or a member's join or departure time: a positive whole number of milliseconds, before
 * MAX_ROSTER_TIME (a time at it would leave no later time for the next admission).
 */
export const validAdmittedAt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < MAX_ROSTER_TIME;

/**
 * The newest admission or join time `body` carries (0 for none), waiting devices included: every device a later roster
 * lists for the first time, and every member it records for the first time, takes a time after it, so the times form
 * one strictly increasing sequence (admissionStepError). A roster's `at` is not part of it: a host clock that ran ahead
 * once moves `at` back with the next roster, and the sequence carries on from the newest admission instead.
 */
export function admissionFloor(body: Pick<RosterBody, 'devices' | 'memberJoins' | 'waiting'>): number {
  let floor = 0;
  for (const d of rosterKnown(body)) if (d.admittedAt !== undefined && d.admittedAt > floor) floor = d.admittedAt;
  for (const j of body.memberJoins ?? []) {
    if (j.at > floor) floor = j.at;
    if (j.left && j.left.at > floor) floor = j.left.at;
  }
  return floor;
}

const HEX_64 = /^[a-f0-9]{64}$/;
const HEX_PIN = HOST_PIN;

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function delegatedCertPayload(room: string, entry: Omit<RosterEntry, 'cert'>, base?: RosterCertBase, adk?: true) {
  return canonicalize({
    kind: 'roster-cert',
    room,
    ...(base ? { base: { version: base.version, hash: base.hash } } : {}),
    ...(adk ? { adk: true as const } : {}),
    id: entry.id,
    sign: entry.sign,
    enc: entry.enc,
    encVersion: entry.encVersion,
    encSig: entry.encSig,
    memberId: entry.memberId,
    role: entry.role,
    ...(entry.operatorId !== undefined ? { operatorId: entry.operatorId } : {}),
    ...(entry.wakeable ? { wakeable: true as const } : {}),
  });
}

export function memberAdkPayload(room: string, memberId: string, adk: string) {
  return canonicalize({ kind: 'member-adk', room, memberId, adk });
}

export function isValidMemberAdkShape(value: unknown): value is MemberAdk {
  return isPlainObj(value)
    && typeof value.memberId === 'string' && value.memberId.length > 0 && value.memberId.length <= 128
    && typeof value.adk === 'string' && value.adk.length === 88
    && typeof value.by === 'string' && HEX_64.test(value.by)
    && typeof value.sig === 'string' && value.sig.length === 88;
}

/** Signs a member's Account Delegation Key registration using one of that member's trusted human devices. */
export async function signMemberAdk(
  signFn: SignFn,
  room: string,
  memberId: string,
  adk: string,
  byDeviceId: string,
): Promise<MemberAdk> {
  if (!room || !memberId || adk.length !== 88 || !HEX_64.test(byDeviceId)) {
    throw new Error('Invalid member ADK signing arguments');
  }
  const sig = await signFn(memberAdkPayload(room, memberId, adk));
  return { memberId, adk, by: byDeviceId, sig };
}

/** Verifies a `MemberAdk` registration against the signing public key of `record.by`. */
export async function verifyMemberAdk(signerSignPubKey: string, room: string, record: MemberAdk): Promise<boolean> {
  if (!isValidMemberAdkShape(record)) return false;
  return verify(signerSignPubKey, memberAdkPayload(room, record.memberId, record.adk), record.sig);
}

export async function signDelegatedEntry(
  signFn: SignFn,
  room: string,
  entry: Omit<RosterEntry, 'cert'>,
  certifierDeviceId: string,
  base?: RosterCertBase,
): Promise<RosterCert> {
  if (!room || !HEX_64.test(certifierDeviceId) || (base !== undefined && !isValidCertBase(base))) {
    throw new Error('Invalid delegated roster entry signing arguments');
  }
  const { cert: _cert, ...withoutCert } = entry as RosterEntry;
  const sig = await signFn(delegatedCertPayload(room, withoutCert, base));
  return { by: certifierDeviceId, sig, ...(base ? { base: { version: base.version, hash: base.hash } } : {}) };
}

/**
 * Signs a delegated roster entry for a human companion device using the member's Account Delegation Key (ADK).
 * Sets `cert.adk = true` and `cert.by = SHA-256(adkPublicKey)`.
 */
export async function signAdkDelegatedEntry(
  adkSignFn: SignFn,
  room: string,
  entry: Omit<RosterEntry, 'cert'>,
  adkPublicKey: string,
  base?: RosterCertBase,
): Promise<RosterCert> {
  if (!room || adkPublicKey.length !== 88 || entry.role !== 'human' || (base !== undefined && !isValidCertBase(base))) {
    throw new Error('Invalid ADK delegated roster entry signing arguments');
  }
  const by = await deviceId(adkPublicKey);
  const { cert: _cert, ...withoutCert } = entry as RosterEntry;
  const sig = await adkSignFn(delegatedCertPayload(room, withoutCert, base, true));
  return { by, sig, adk: true, ...(base ? { base: { version: base.version, hash: base.hash } } : {}) };
}

function isValidCertBase(base: unknown): base is RosterCertBase {
  return isPlainObj(base) && typeof base.version === 'number' && Number.isSafeInteger(base.version) && base.version >= 1
    && typeof base.hash === 'string' && HEX_64.test(base.hash) && Object.keys(base).length === 2;
}

export async function verifyDelegatedEntry(
  certifierSignPubKey: string,
  room: string,
  entry: RosterEntry,
): Promise<boolean> {
  if (!entry.cert || typeof entry.cert.sig !== 'string' || entry.cert.sig.length !== 88) {
    return false;
  }
  const { cert, ...withoutCert } = entry;
  return verify(certifierSignPubKey, delegatedCertPayload(room, withoutCert, cert.base, cert.adk), cert.sig);
}

function isValidRosterEntryShape(entry: unknown): entry is RosterEntry {
  if (!isPlainObj(entry)) return false;
  if (typeof entry.id !== 'string' || !HEX_64.test(entry.id)) return false;
  if (typeof entry.sign !== 'string' || entry.sign.length !== 88) return false;
  if (typeof entry.enc !== 'string' || entry.enc.length !== 88) return false;
  if (entry.enc === entry.sign) return false;
  if (typeof entry.encVersion !== 'number' || !Number.isInteger(entry.encVersion) || entry.encVersion < 1) return false;
  if (typeof entry.encSig !== 'string' || entry.encSig.length !== 88) return false;
  if (typeof entry.memberId !== 'string' || entry.memberId.length === 0 || entry.memberId.length > 128) return false;
  if (entry.role !== 'human' && entry.role !== 'agent') return false;
  if (entry.operatorId !== undefined && (typeof entry.operatorId !== 'string' || entry.operatorId.length === 0)) return false;
  if (entry.wakeable !== undefined && entry.wakeable !== true) return false;
  if (entry.admittedAt !== undefined && !validAdmittedAt(entry.admittedAt)) return false;
  if (entry.cap !== undefined && !validCapabilityShape(entry.cap)) return false;
  if (entry.cert !== undefined) {
    if (!isPlainObj(entry.cert)) return false;
    if (typeof entry.cert.by !== 'string' || !HEX_64.test(entry.cert.by)) return false;
    if (typeof entry.cert.sig !== 'string' || entry.cert.sig.length !== 88) return false;
    if (entry.cert.base !== undefined && !isValidCertBase(entry.cert.base)) return false;
    if (entry.cert.adk !== undefined && entry.cert.adk !== true) return false;
  }
  return true;
}

function isValidRemovedEntryShape(entry: unknown): entry is RemovedRosterEntry {
  if (!isPlainObj(entry)) return false;
  if (typeof entry.id !== 'string' || !HEX_64.test(entry.id)) return false;
  if (typeof entry.at !== 'number' || !Number.isFinite(entry.at) || entry.at < 0) return false;
  if (typeof entry.revoked !== 'boolean') return false;
  if (entry.memberId !== undefined && (typeof entry.memberId !== 'string' || !entry.memberId || entry.memberId.length > 128)) return false;
  if (entry.person !== undefined && (typeof entry.person !== 'boolean' || entry.memberId === undefined)) return false;
  if (entry.cut !== undefined && entry.cut !== true) return false;
  return true;
}

async function verifyEntryCrypto(entry: RosterEntry, room: string): Promise<string | undefined> {
  const derivedId = await deviceId(entry.sign);
  if (derivedId !== entry.id) return `Device ${entry.id} id does not match signing key`;
  try {
    await importEncPublicKey(entry.enc);
  } catch {
    return `Device ${entry.id} has invalid P-256 encryption key`;
  }
  const roomBound = await verifyEncBinding(
    entry.sign,
    { room, deviceId: entry.id, enc: entry.enc, encVersion: entry.encVersion },
    entry.encSig,
  );
  if (!roomBound) {
    // Allow browser-profile wildcard binding only if explicitly signed over room "*".
    const profileBound = await verifyEncBinding(
      entry.sign,
      { room: '*', deviceId: entry.id, enc: entry.enc, encVersion: entry.encVersion },
      entry.encSig,
    );
    if (!profileBound) return `Device ${entry.id} has invalid encSig`;
  }
  if (entry.cap !== undefined && !await verifyDeviceCapability(entry.sign, { room, deviceId: entry.id, enc: entry.enc, encVersion: entry.encVersion }, entry.cap)) {
    return `Device ${entry.id} has an invalid capability statement`;
  }
  return undefined;
}

/**
 * Who may certify `entry`: a human device listed by the host itself (not delegated), for a device of its own member or
 * an agent it operates. An agent it operates stands under the agent's own member: never the operator's own, and never
 * a member that `rosterDevices` show as a person or as another operator's agent (that would let an operator's device
 * speak as someone else). With `hostMemberId` (the member of the roster's host device), any device of that member, the
 * room's host, may also certify any device: it is the one that admits people to the room.
 */
function checkCertAuthority(
  entry: RosterEntry,
  certifier: RosterEntry,
  hostMemberId?: string,
  rosterDevices: readonly RosterEntry[] = [],
  adminMemberIds?: readonly string[],
): string | undefined {
  if (certifier.id === entry.id) return `Device ${entry.id} cannot self-certify`;
  if (certifier.cert) return `Certifier ${certifier.id} is itself delegated (delegation chains forbidden)`;
  if (certifier.role !== 'human') return `Certifier ${certifier.id} must be a human device`;
  if (hostMemberId !== undefined && certifier.memberId === hostMemberId) return undefined;
  if (adminMemberIds?.includes(certifier.memberId)) {
    // An admin may certify newcomers and regular members/agents, but never a device claiming the host's or another admin's member.
    if (hostMemberId !== undefined && entry.memberId === hostMemberId) {
      return `Admin certifier ${certifier.id} cannot certify a device for the host member`;
    }
    if (entry.memberId !== certifier.memberId && adminMemberIds.includes(entry.memberId)) {
      return `Admin certifier ${certifier.id} cannot certify a device for another admin member`;
    }
    return undefined;
  }
  if (entry.role === 'human') {
    if (certifier.memberId !== entry.memberId) {
      return `Certifier ${certifier.id} cannot certify companion for another member`;
    }
  } else {
    if (!entry.operatorId || entry.operatorId !== certifier.memberId) {
      return `Certifier ${certifier.id} is not the operator of agent ${entry.id}`;
    }
    if (entry.memberId === certifier.memberId) return `Agent ${entry.id} cannot stand under its operator's own member`;
    if (rosterDevices.some(d => d.id !== entry.id && d.memberId === entry.memberId && (d.role !== 'agent' || d.operatorId !== entry.operatorId))) {
      return `Agent ${entry.id} claims a member that is not an agent of its operator`;
    }
  }
  return undefined;
}

/**
 * Validates a delegated roster entry against a previously verified host-signed roster (used when a device joins while
 * the roster's host device is offline). The certifier must be a human device the roster itself lists (see
 * checkCertAuthority: the host's own devices may certify anyone, other people their own devices and agents). A device
 * the roster lists, or lists as removed, is never taken from a certificate. A certificate bound to a roster (`base`) is
 * valid only against that roster; `requireBase` refuses one that is not bound to any.
 */
export async function verifyDelegatedRosterEntry(
  entry: unknown,
  roster: SignedRoster,
  roomId: string,
  options: { requireBase?: boolean; requiredCapability?: number } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (roster.body.room !== roomId) return { ok: false, reason: 'Roster room mismatch' };
  if (!isValidRosterEntryShape(entry)) return { ok: false, reason: 'Invalid delegated roster entry shape' };
  if (!entry.cert) return { ok: false, reason: 'Missing delegation certificate' };
  // The certificate's signature does not cover an admission time (only the host gives one, in its roster).
  if (entry.admittedAt !== undefined) return { ok: false, reason: 'A certificate carries no admission time' };
  const base = entry.cert.base;
  if (!base && options.requireBase) return { ok: false, reason: 'Delegated entry is not bound to a roster version' };
  if (base && (base.version !== roster.body.version || base.hash !== await hashRosterBody(roster.body))) {
    return { ok: false, reason: `Delegated entry was made for roster version ${base.version}, not ${roster.body.version}` };
  }
  const removedIds = new Set(roster.body.removed.map(r => r.id));
  if (removedIds.has(entry.id)) return { ok: false, reason: 'Delegated device is removed' };
  if (rosterKnown(roster.body).some(d => d.id === entry.id)) return { ok: false, reason: 'Delegated device is already in the roster' };

  // Account Delegation Key (ADK) self-certification path: a vault-authenticated human companion device signs its own
  // delegation certificate with the member's registered ADK from `roster.body.memberAdks`.
  if (entry.cert.adk === true) {
    if (entry.role !== 'human' || entry.operatorId !== undefined) {
      return { ok: false, reason: 'ADK delegation may only certify a human device' };
    }
    const join = roster.body.memberJoins?.find(j => j.id === entry.memberId);
    if (join?.left) return { ok: false, reason: 'Member has departed the room' };
    if (!roster.body.devices.some(d => d.memberId === entry.memberId && d.role === 'human' && !d.cert && hasCapability(d, options.requiredCapability))) {
      return { ok: false, reason: 'Member has no active human device in the verified roster' };
    }
    const memberAdk = roster.body.memberAdks?.find(a => a.memberId === entry.memberId);
    if (!memberAdk) return { ok: false, reason: 'Member has no registered ADK in the verified roster' };
    if (await deviceId(memberAdk.adk) !== entry.cert.by) {
      return { ok: false, reason: 'ADK certifier key id mismatch' };
    }
    const cryptoErr = await verifyEntryCrypto(entry, roomId);
    if (cryptoErr) return { ok: false, reason: cryptoErr };
    const sigOk = await verifyDelegatedEntry(memberAdk.adk, roomId, entry);
    if (!sigOk) return { ok: false, reason: 'Invalid ADK delegation signature' };
    return { ok: true };
  }

  if (removedIds.has(entry.cert.by)) return { ok: false, reason: 'Certifier has been removed' };
  const certifier = roster.body.devices.find(d => d.id === entry.cert!.by);
  if (!certifier) return { ok: false, reason: 'Certifier is not in the verified roster' };
  // A certificate counts only from a device whose entry in this host-signed roster carries a capability statement at the
  // required level (DeviceCapability): a device on an older release (an old app, say, that a room service could talk
  // into certifying the service's own key) certifies nothing. The level is the one the host signed into the entry, so a
  // device cannot raise it in anyone's view by showing a newer statement to the room service: only the host's next
  // roster can.
  if (!hasCapability(certifier, options.requiredCapability)) return { ok: false, reason: 'Certifier has not shown a capability statement' };
  const hostMemberId = roster.body.devices.find(d => d.id === roster.body.host)?.memberId;
  const authErr = checkCertAuthority(entry, certifier, hostMemberId, roster.body.devices, roster.body.admins);
  if (authErr) return { ok: false, reason: authErr };
  const cryptoErr = await verifyEntryCrypto(entry, roomId);
  if (cryptoErr) return { ok: false, reason: cryptoErr };
  const sigOk = await verifyDelegatedEntry(certifier.sign, roomId, entry);
  if (!sigOk) return { ok: false, reason: 'Invalid delegation signature' };
  return { ok: true };
}

/**
 * Admission and join times across a step from `before`, the roster right before `body`, by relative rules only (no wall
 * clock, and not the rosters' `at`). Once `before` carries admission times, every device `body` lists carries one, and
 * every member `before` recorded is recorded again. With `floor`, the newest time `before` carries (admissionFloor): a
 * device `before` lists keeps its time; any other device (new, or listed again after a removal) and any member `before`
 * did not record has a time later than `floor`. Only consecutive rosters are compared: a device that missed versions
 * verifies every roster in between (roster-check.ts, catchUpRoster), so these rules hold along the whole chain, and no
 * roster that does not chain to the one it holds is ever compared with it. So neither a host (a new one after a transfer
 * included) nor anyone it colludes with can give a device or a member a time from before the roster before, and a
 * member's join time never changes while it has a device. While `before` carries no times, the first roster with times
 * is taken on first use.
 */
function admissionStepError(body: RosterBody, before: RosterBody): string | undefined {
  const beforeKnown = rosterKnown(before), bodyKnown = rosterKnown(body);
  if (!beforeKnown.some(d => d.admittedAt !== undefined)) return undefined;
  if (bodyKnown.some(d => d.admittedAt === undefined)) return 'Roster drops admission times';
  const floor = admissionFloor(before);
  const listed = new Map(beforeKnown.map(d => [d.id, d]));
  for (const d of bodyKnown) {
    const was = listed.get(d.id);
    if (was?.admittedAt !== undefined && d.admittedAt === was.admittedAt) continue;
    if (was) return `Roster changes the admission time of device ${d.id.slice(0, 8)}`;
    if (d.admittedAt! <= floor) return `Roster gives device ${d.id.slice(0, 8)} an admission time from before it was listed`;
  }
  const joins = new Map((body.memberJoins ?? []).map(j => [j.id, j]));
  const recorded = new Set<string>();
  for (const was of before.memberJoins ?? []) {
    recorded.add(was.id);
    const now = joins.get(was.id);
    if (!now) return 'Roster drops a member an earlier roster recorded';
    const err = memberStepError(now, was, floor, body.version);
    if (err) return err;
  }
  for (const [id, j] of joins) {
    if (recorded.has(id)) continue;
    if (j.at <= floor) return `Roster gives member ${id.slice(0, 8)} a join time from before it was listed`;
    if (j.left) return `Roster records member ${id.slice(0, 8)} as departed before it was listed`;
  }
  return undefined;
}

/**
 * One recorded member across a step from the roster before to `body` (admissionStepError), `floor` being the newest time
 * the roster before carries. A member that still has a device keeps its join time. One left with none is recorded as
 * departed by this roster, at a time after `floor`, with its join time unchanged; once departed, it stays so unchanged
 * until a roster lists a device under its id again, which starts a new membership with a join time after `floor` (so
 * after the departure).
 */
function memberStepError(now: MemberJoin, was: MemberJoin, floor: number, version: number): string | undefined {
  const short = was.id.slice(0, 8);
  // The workspace, once shared, stays shared while the membership lasts: there is no un-share (roster-workspace.ts).
  if (was.workspace && !now.workspace && now.at === was.at) return `Roster takes the workspace from member ${short}`;
  // Whether it gets the room's earlier history is settled when it joins, never after (roster-newcomers.ts).
  if (now.history && !was.history && now.at === was.at) return `Roster gives member ${short} the earlier history after it joined`;
  const sameLeft = !!now.left === !!was.left && (!now.left || (now.left.version === was.left!.version && now.left.at === was.left!.at));
  if (now.at === was.at && sameLeft) return undefined;
  if (!was.left) {
    // Still a member: the time it joined stays; it may depart in this step, at a time after `floor`.
    if (now.at === was.at && now.left && now.left.version === version && now.left.at > floor) return undefined;
    return now.at === was.at ? `Roster records member ${short} as departed out of turn` : `Roster changes the join time of member ${short}`;
  }
  // Departed in the roster before: still departed (unchanged), or listed again as a new membership after the departure.
  if (now.at <= floor) return `Roster lists member ${short} again with a join time from before it departed`;
  if (now.left) return `Roster records member ${short} as departed out of turn`;
  return undefined;
}

export async function verifyRoster(
  signed: unknown,
  options: VerifyRosterOptions,
): Promise<VerifyRosterResult> {
  if (!isPlainObj(signed) || !isPlainObj(signed.body) || typeof signed.signature !== 'string' || signed.signature.length !== 88) {
    return { ok: false, reason: 'Malformed SignedRoster envelope' };
  }
  const body = signed.body as Record<string, unknown>;
  // The head mark in the signed body says a head is there; without it the roster is legacy, taken only where `legacy`
  // allows and never after a marked roster.
  const marked = body.hv === 1;
  if (marked ? typeof signed.head !== 'string' || signed.head.length !== 88
    : body.hv !== undefined || signed.head !== undefined || !options.legacy || options.previous?.body.hv === 1) {
    return { ok: false, reason: 'Roster has no head' };
  }
  const hasTransferMark = body.tv === 1;
  if (hasTransferMark ? typeof signed.transfer !== 'string' || signed.transfer.length !== 88
    : body.tv !== undefined || signed.transfer !== undefined) {
    return { ok: false, reason: 'Malformed roster transfer statement' };
  }
  if (body.v !== RELAY_PROTOCOL_VERSION) return { ok: false, reason: 'Unsupported roster version' };
  if (typeof body.room !== 'string' || !body.room || body.room !== options.roomId) {
    return { ok: false, reason: 'Roster room mismatch' };
  }
  if (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 1) {
    return { ok: false, reason: 'Invalid roster version number' };
  }
  if (typeof body.prev !== 'string') return { ok: false, reason: 'Invalid roster prev hash' };
  if (body.version > 1 && !HEX_64.test(body.prev)) {
    return { ok: false, reason: 'Roster version > 1 must carry a 64-hex prev hash' };
  }
  if (body.version === 1 && body.prev !== '' && !HEX_64.test(body.prev)) {
    return { ok: false, reason: 'Invalid genesis roster prev field' };
  }
  if (typeof body.at !== 'number' || !Number.isFinite(body.at) || body.at <= 0 || body.at > MAX_ROSTER_TIME) {
    return { ok: false, reason: 'Invalid roster timestamp' };
  }
  if (typeof body.host !== 'string' || !HEX_64.test(body.host)) {
    return { ok: false, reason: 'Invalid roster host id' };
  }
  if (!Array.isArray(body.devices) || !Array.isArray(body.removed)) {
    return { ok: false, reason: 'Roster devices and removed must be arrays' };
  }
  // History for newcomers (RosterBody.historyForNewcomers): present only when on.
  if (body.historyForNewcomers !== undefined && body.historyForNewcomers !== true) {
    return { ok: false, reason: 'Malformed roster history setting' };
  }
  // Its other fields (roster-newcomers.ts) are times on the host's clock.
  if ((body.historySince !== undefined && !validAdmittedAt(body.historySince))
    || (body.newcomersSeeAll !== undefined && (!validAdmittedAt(body.newcomersSeeAll) || body.historyForNewcomers === true))) {
    return { ok: false, reason: 'Malformed roster history setting' };
  }

  const typedBody = body as unknown as RosterBody;
  if (body.memberJoins !== undefined) {
    const joins = body.memberJoins;
    if (!Array.isArray(joins) || joins.length > MAX_ROSTER_MEMBERS) return { ok: false, reason: 'Malformed roster member join times' };
    for (let i = 0; i < joins.length; i++) {
      const j = joins[i];
      if (!isPlainObj(j) || typeof j.id !== 'string' || j.id.length === 0 || j.id.length > 128 || !validAdmittedAt(j.at)
        || (i > 0 && !((joins[i - 1] as MemberJoin).id < j.id))) {
        return { ok: false, reason: 'Malformed roster member join times' };
      }
      if (j.left !== undefined && (!isPlainObj(j.left) || !Number.isSafeInteger(j.left.version) || (j.left.version as number) < 1
        || (j.left.version as number) > (body.version as number) || !validAdmittedAt(j.left.at) || !((j.left.at as number) > j.at))) {
        return { ok: false, reason: 'Malformed roster member departure' };
      }
      if (j.workspace !== undefined && j.workspace !== true) return { ok: false, reason: 'Malformed roster workspace share' };
      if (j.history !== undefined && j.history !== true) return { ok: false, reason: 'Malformed roster history share' };
    }
  }

  if (options.minVersion !== undefined && typedBody.version < options.minVersion) {
    return { ok: false, reason: `Roster rollback rejected: version ${typedBody.version} < minVersion ${options.minVersion}` };
  }

  if (typedBody.removed.length > MAX_ROSTER_REMOVED) {
    return { ok: false, reason: `Roster removed list exceeds maximum of ${MAX_ROSTER_REMOVED} entries` };
  }
  const removedIds = new Set<string>();
  for (const r of typedBody.removed) {
    if (!isValidRemovedEntryShape(r)) return { ok: false, reason: 'Malformed removed roster entry' };
    if (removedIds.has(r.id)) return { ok: false, reason: `Duplicate removed entry ${r.id}` };
    removedIds.add(r.id);
  }

  const deviceMap = new Map<string, RosterEntry>();
  for (const d of typedBody.devices) {
    if (!isValidRosterEntryShape(d)) return { ok: false, reason: 'Malformed device roster entry' };
    if (deviceMap.has(d.id)) return { ok: false, reason: `Duplicate device entry ${d.id}` };
    if (removedIds.has(d.id)) return { ok: false, reason: `Device ${d.id} appears in both devices and removed` };
    deviceMap.set(d.id, d);
  }

  // Admission times are all or nothing: a roster that carries one carries one for every device it lists, so the room
  // service's time is never taken again for a device a roster with times lists without one (roster-stamp.ts).
  if (body.waiting !== undefined) {
    if (!Array.isArray(body.waiting)) return { ok: false, reason: 'Roster waiting devices must be an array' };
    for (const d of body.waiting as unknown[]) {
      if (!isValidRosterEntryShape(d) || d.cert) return { ok: false, reason: 'Malformed waiting roster entry' };
      if (deviceMap.has(d.id) || removedIds.has(d.id)) return { ok: false, reason: `Device ${d.id} appears twice in the roster` };
      deviceMap.set(d.id, d);
    }
  }
  const known = rosterKnown(typedBody);
  const timed = known.filter(d => d.admittedAt !== undefined).length;
  if (timed !== 0 && timed !== known.length) return { ok: false, reason: 'Roster lists a device without an admission time' };
  // Join times come with admission times: every listed member is recorded, joined no later than any device of its.
  if (timed !== 0 && !typedBody.memberJoins) return { ok: false, reason: 'Roster carries admission times without member join times' };
  if (timed === 0 && typedBody.memberJoins) return { ok: false, reason: 'Roster carries member join times without admission times' };
  if (typedBody.memberJoins) {
    const joins = new Map(typedBody.memberJoins.map(j => [j.id, j]));
    const withDevice = new Set<string>();
    // Waiting devices count: a member whose devices all wait for a capability has not departed.
    for (const d of known) {
      const j = joins.get(d.memberId);
      if (!j) return { ok: false, reason: 'Roster member join times leave out a listed member' };
      if (j.left) return { ok: false, reason: `Roster lists a device under member ${d.memberId.slice(0, 8)}, which it records as departed` };
      if (j.at > d.admittedAt!) return { ok: false, reason: `Roster records member ${d.memberId.slice(0, 8)} as joining after its device was admitted` };
      withDevice.add(d.memberId);
    }
    // A member with no device in the roster has departed, and the roster says when.
    for (const j of typedBody.memberJoins) {
      if (!j.left && !withDevice.has(j.id)) return { ok: false, reason: `Roster records member ${j.id.slice(0, 8)} with no device and no departure` };
    }
  }

  const newHostEntry = typedBody.devices.find(d => d.id === typedBody.host);
  if (!newHostEntry) {
    return { ok: false, reason: 'Roster host is not present in devices' };
  }
  if (newHostEntry.cert) {
    return { ok: false, reason: 'Roster host cannot be a delegated entry' };
  }

  // Validate optional `body.admins`: strictly sorted, unique, bounded, excluding host member and agents/departed.
  if (body.admins !== undefined) {
    if (!Array.isArray(body.admins) || body.admins.length === 0 || body.admins.length > MAX_ROOM_ADMINS) {
      return { ok: false, reason: `Roster admins must be a non-empty array of at most ${MAX_ROOM_ADMINS} member ids` };
    }
    let prevAdminId = '';
    for (const rawId of body.admins as unknown[]) {
      if (typeof rawId !== 'string' || rawId.length === 0 || rawId.length > 128) {
        return { ok: false, reason: 'Malformed roster admin member id' };
      }
      if (rawId <= prevAdminId) {
        return { ok: false, reason: 'Roster admins must be strictly sorted and unique' };
      }
      if (rawId === newHostEntry.memberId) {
        return { ok: false, reason: 'Roster admins cannot include the host member' };
      }
      if (!typedBody.devices.some(d => d.memberId === rawId && d.role === 'human' && !d.cert)) {
        return { ok: false, reason: `Roster admin ${rawId.slice(0, 8)} must have an active non-delegated human device` };
      }
      prevAdminId = rawId;
    }
  }

  // Validate optional `body.by` (admin co-signing device ID). Strictly omitted when signed by host.
  const hasAdminSigner = body.by !== undefined;
  if (hasAdminSigner) {
    if (typeof body.by !== 'string' || !HEX_64.test(body.by)) {
      return { ok: false, reason: 'Malformed roster signer device id' };
    }
    if (body.by === typedBody.host) {
      return { ok: false, reason: 'Roster by must be omitted when signed by host' };
    }
    if (hasTransferMark || signed.transfer !== undefined) {
      return { ok: false, reason: 'Admin cannot sign a host-transfer roster' };
    }
  }

  let signerDeviceId = typedBody.host;
  let signerPublicKey = newHostEntry.sign;

  if (options.previous) {
    const prevBody = options.previous.body;
    if (prevBody.room !== options.roomId) {
      return { ok: false, reason: 'Previous roster room mismatch' };
    }
    if (typedBody.version <= prevBody.version) {
      return { ok: false, reason: `Roster rollback rejected: version ${typedBody.version} <= previous ${prevBody.version}` };
    }
    // Each roster follows the one before it: a chain has no gaps, so every version is verified against its predecessor.
    if (typedBody.version !== prevBody.version + 1) {
      return { ok: false, reason: `Roster version ${typedBody.version} does not follow previous ${prevBody.version}` };
    }
    const expectedPrevHash = await hashRosterBody(prevBody);
    if (typedBody.prev !== expectedPrevHash) {
      return { ok: false, reason: 'Roster prev hash does not match previous roster' };
    }

    const prevHostEntry = prevBody.devices.find(d => d.id === prevBody.host);
    if (!prevHostEntry) {
      return { ok: false, reason: 'Previous roster has no matching host device' };
    }

    const timesErr = admissionStepError(typedBody, prevBody);
    if (timesErr) return { ok: false, reason: timesErr };

    if (hasAdminSigner) {
      const adminById = typedBody.by!;
      if (typedBody.host !== prevBody.host) {
        return { ok: false, reason: 'Admin cannot change roster host' };
      }
      if (newHostEntry.sign !== prevHostEntry.sign) {
        return { ok: false, reason: 'Host signing key mismatch with previous roster' };
      }
      if (canonicalJson(typedBody.admins ?? null) !== canonicalJson(prevBody.admins ?? null)) {
        return { ok: false, reason: 'Admin cannot change room admins' };
      }
      const prevAdmin = canDeviceAdminRoster(prevBody, adminById);
      if (!prevAdmin) {
        return { ok: false, reason: 'Roster signer is not an authorized admin device' };
      }
      const nextAdminEntry = typedBody.devices.find(d => d.id === adminById);
      if (!nextAdminEntry || nextAdminEntry.cert || nextAdminEntry.role !== 'human'
        || nextAdminEntry.memberId !== prevAdmin.memberId || nextAdminEntry.sign !== prevAdmin.sign) {
        return { ok: false, reason: 'Admin signer entry changed or missing' };
      }
      // Host-only invariant: an admin cannot remove or modify any device belonging to the host member or any
      // admin member in `prevBody`, nor add devices under the host member or another admin member.
      const protectedMembers = new Set<string>([prevHostEntry.memberId, ...(prevBody.admins ?? [])]);
      const prevKnown = rosterKnown(prevBody);
      const prevKnownIds = new Set(prevKnown.map(d => d.id));
      const prevRemovedIds = new Set(prevBody.removed.map(r => r.id));
      const nextActiveById = new Map(typedBody.devices.map(d => [d.id, d]));
      const nextWaitingById = new Map((typedBody.waiting ?? []).map(d => [d.id, d]));
      for (const prevDev of prevBody.devices) {
        if (!protectedMembers.has(prevDev.memberId)) continue;
        if (removedIds.has(prevDev.id)) {
          return { ok: false, reason: 'Admin cannot remove host or admin devices' };
        }
        const nextDev = nextActiveById.get(prevDev.id);
        if (!nextDev || canonicalJson(nextDev) !== canonicalJson(prevDev)) {
          return { ok: false, reason: 'Admin cannot remove or modify host or admin devices' };
        }
      }
      for (const prevDev of prevBody.waiting ?? []) {
        if (!protectedMembers.has(prevDev.memberId)) continue;
        if (removedIds.has(prevDev.id)) {
          return { ok: false, reason: 'Admin cannot remove host or admin devices' };
        }
        const nextDev = nextWaitingById.get(prevDev.id) ?? nextActiveById.get(prevDev.id);
        if (!nextDev || canonicalJson(nextDev) !== canonicalJson(prevDev)) {
          return { ok: false, reason: 'Admin cannot remove or modify host or admin devices' };
        }
      }
      for (const nextDev of known) {
        if (prevKnownIds.has(nextDev.id)) continue;
        if (nextDev.memberId === prevHostEntry.memberId) {
          return { ok: false, reason: 'Admin cannot add devices to the host member' };
        }
        if (protectedMembers.has(nextDev.memberId) && nextDev.memberId !== prevAdmin.memberId) {
          return { ok: false, reason: 'Admin cannot add devices to another admin member' };
        }
      }
      for (const rem of typedBody.removed) {
        if (prevRemovedIds.has(rem.id)) continue;
        if (rem.memberId !== undefined && protectedMembers.has(rem.memberId)) {
          return { ok: false, reason: 'Admin cannot remove host or admin devices' };
        }
      }
      const nextAdks = new Map((typedBody.memberAdks ?? []).map(a => [a.memberId, a]));
      for (const prevAdk of prevBody.memberAdks ?? []) {
        if (!protectedMembers.has(prevAdk.memberId)) continue;
        const nextAdk = nextAdks.get(prevAdk.memberId);
        if (!nextAdk || canonicalJson(nextAdk) !== canonicalJson(prevAdk)) {
          return { ok: false, reason: 'Admin cannot modify host or admin ADKs' };
        }
      }
      for (const nextAdk of typedBody.memberAdks ?? []) {
        if (!protectedMembers.has(nextAdk.memberId) || nextAdk.memberId === prevAdmin.memberId) continue;
        if (!(prevBody.memberAdks ?? []).some(a => a.memberId === nextAdk.memberId)) {
          return { ok: false, reason: 'Admin cannot add host or other admin ADKs' };
        }
      }
      signerDeviceId = adminById;
      signerPublicKey = prevAdmin.sign;
    } else if (typedBody.host !== prevBody.host) {
      // Host change step (N -> N+1):
      // 1) Explicit host transfer: previous host signs version N+1 naming the new host; new host signs N+2+.
      // 2) Same-member multi-device failover (#363): a non-delegated human device of the host member listed in
      //    `prevBody.devices` signs version N+1 claiming `body.host` (checked below if prevHost signature fails).
      signerDeviceId = prevBody.host;
      signerPublicKey = prevHostEntry.sign;
      const oldHostInNew = deviceMap.get(prevBody.host);
      if (oldHostInNew && oldHostInNew.sign !== prevHostEntry.sign) {
        return { ok: false, reason: 'Previous host signing key changed during transfer' };
      }
    } else {
      if (newHostEntry.sign !== prevHostEntry.sign) {
        return { ok: false, reason: 'Host signing key mismatch with previous roster' };
      }
    }
  } else if (hasAdminSigner) {
    // Standalone admin-signed rosters are strictly rejected on all untrusted/network paths. Only `resumeRosterAnchor`
    // may pass `options.adminAuthority` (a locally verified roster anchored to a self-signed host roster before a
    // compaction gap).
    const auth = options.adminAuthority;
    if (!auth || auth.body.room !== options.roomId || typedBody.version <= auth.body.version) {
      return { ok: false, reason: 'Admin-signed roster requires previous roster' };
    }
    const authHostEntry = auth.body.devices.find(d => d.id === auth.body.host);
    if (!authHostEntry || typedBody.host !== auth.body.host || newHostEntry.sign !== authHostEntry.sign) {
      return { ok: false, reason: 'Admin-signed roster host does not match host authority' };
    }
    if (canonicalJson(typedBody.admins ?? null) !== canonicalJson(auth.body.admins ?? null)) {
      return { ok: false, reason: 'Admin-signed roster admins do not match host authority' };
    }
    const authAdmin = canDeviceAdminRoster(auth.body, typedBody.by!);
    if (!authAdmin) {
      return { ok: false, reason: 'Roster signer is not an authorized admin device' };
    }
    const nextAdminEntry = typedBody.devices.find(d => d.id === typedBody.by);
    if (!nextAdminEntry || nextAdminEntry.cert || nextAdminEntry.role !== 'human'
      || nextAdminEntry.memberId !== authAdmin.memberId || nextAdminEntry.sign !== authAdmin.sign) {
      return { ok: false, reason: 'Admin signer entry changed or missing' };
    }
    signerDeviceId = typedBody.by!;
    signerPublicKey = authAdmin.sign;
  }

  // When chaining from `options.previous`, `expectedHostPin` pins the previous roster's host (whose verified roster
  // authorizes either an explicit transfer, a same-member failover, or an admin co-signature); standalone rosters pin
  // `typedBody.host` (which equals `signerDeviceId` when host-signed, or `adminAuthority.body.host` on resumed gap).
  const pinTargetId = options.previous ? options.previous.body.host : typedBody.host;
  if (options.expectedHostPin !== undefined) {
    const pin = options.expectedHostPin;
    if (!HEX_PIN.test(pin)) {
      return { ok: false, reason: 'Invalid expectedHostPin format' };
    }
    if (!pinTargetId.toLowerCase().startsWith(pin)) {
      return { ok: false, reason: `Host pin mismatch: expected ${pin}, got ${pinTargetId.slice(0, pin.length)}` };
    }
  }

  // Verify host signature over canonical RosterBody before inspecting entries.
  const canonicalBody = canonicalize(typedBody);
  let hostSigOk = await verify(signerPublicKey, canonicalBody, signed.signature);
  let isSelfFailover = false;
  if (!hostSigOk && options.previous && typedBody.host !== options.previous.body.host) {
    const prevClaimant = canDeviceFailoverHost(options.previous.body, typedBody.host);
    if (prevClaimant) {
      if (newHostEntry.sign !== prevClaimant.sign) {
        return { ok: false, reason: 'Failover host signing key mismatch with previous roster' };
      }
      if (newHostEntry.memberId !== prevClaimant.memberId || newHostEntry.role !== 'human') {
        return { ok: false, reason: 'Failover host member or role changed' };
      }
      hostSigOk = await verify(prevClaimant.sign, canonicalBody, signed.signature);
      if (hostSigOk) {
        signerDeviceId = typedBody.host;
        signerPublicKey = prevClaimant.sign;
        isSelfFailover = true;
      }
    }
  }
  if (!hostSigOk) {
    return { ok: false, reason: 'Invalid host signature on roster' };
  }
  // Its head, under the same key: what a device shows of the roster it holds (roster-trust.ts RosterClaim).
  const hash = await hashRosterBody(typedBody);
  if (marked && !await verify(signerPublicKey, rosterHead(options.roomId, typedBody.version, hash), signed.head as string)) {
    return { ok: false, reason: 'Roster head does not match its body or signer' };
  }
  // On a host-transfer roster marked with `tv: 1`, verify the compact transfer statement under the old host's key.
  if (hasTransferMark) {
    if (!options.previous || typedBody.host === options.previous.body.host || isSelfFailover) {
      return {
        ok: false,
        reason: isSelfFailover
          ? 'Roster transfer statement requires previous host signature'
          : 'Roster transfer statement on a non-transfer roster',
      };
    }
    if (!await verify(signerPublicKey, rosterTransfer(options.roomId, typedBody.version, hash, newHostEntry.sign), signed.transfer as string)) {
      return { ok: false, reason: 'Roster transfer statement does not match its body or signer' };
    }
  }

  // Verify every device's id/sign/enc/encSig binding and any delegated cert.
  const checks = options.entryChecks;
  for (const entry of known) {
    const entryKey = checks ? `${options.roomId}|${canonicalJson(entry)}` : '';
    const cryptoErr = checks?.has(entryKey) ? checks.get(entryKey) : await verifyEntryCrypto(entry, options.roomId);
    if (checks && !checks.has(entryKey)) { if (checks.size >= 4_096) checks.clear(); checks.set(entryKey, cryptoErr); }
    if (cryptoErr) return { ok: false, reason: cryptoErr };

    if (entry.cert) {
      if (removedIds.has(entry.cert.by)) {
        return { ok: false, reason: `Certifier ${entry.cert.by} is removed` };
      }
      const certifier = typedBody.devices.find(d => d.id === entry.cert!.by);
      if (!certifier) {
        return { ok: false, reason: `Certifier ${entry.cert.by} is not an admitted device in roster` };
      }
      const authErr = checkCertAuthority(entry, certifier, undefined, typedBody.devices);
      if (authErr) return { ok: false, reason: authErr };
      const certKey = checks ? `${entryKey}|cert|${certifier.sign}` : '';
      const certOk = checks?.has(certKey) ? checks.get(certKey) === undefined : await verifyDelegatedEntry(certifier.sign, options.roomId, entry);
      if (checks && !checks.has(certKey)) checks.set(certKey, certOk ? undefined : 'bad');
      if (!certOk) {
        return { ok: false, reason: `Invalid delegation signature for device ${entry.id}` };
      }
    }
  }

  if (typedBody.memberAdks !== undefined) {
    if (!Array.isArray(typedBody.memberAdks) || typedBody.memberAdks.length === 0 || typedBody.memberAdks.length > MAX_ROSTER_MEMBERS) {
      return { ok: false, reason: 'Roster memberAdks must be a non-empty bounded array' };
    }
    let prevMemberId = '';
    for (const record of typedBody.memberAdks as unknown[]) {
      if (!isValidMemberAdkShape(record)) return { ok: false, reason: 'Malformed roster memberAdk entry' };
      if (record.memberId <= prevMemberId) return { ok: false, reason: 'Roster memberAdks must be strictly sorted by memberId' };
      prevMemberId = record.memberId;
      const byDev = typedBody.devices.find(d => d.id === record.by);
      if (!byDev) {
        return { ok: false, reason: `Member ADK for ${record.memberId} names unknown signing device ${record.by}` };
      }
      if (byDev.role !== 'human' || byDev.memberId !== record.memberId) {
        return { ok: false, reason: `Member ADK for ${record.memberId} was signed by a device of another member or role` };
      }
      if (!await verifyMemberAdk(byDev.sign, options.roomId, record)) {
        return { ok: false, reason: `Invalid member ADK signature for ${record.memberId}` };
      }
    }
  }

  return {
    ok: true,
    hostDeviceId: typedBody.host,
    hostPublicKey: newHostEntry.sign,
    hash,
  };
}

// Device capability statements (relay-crypto.ts, DeviceCapability): signed by each device for its own key, checked by
// every member. Here rather than in relay-crypto.ts, so that a room page loads them on first use (roster-check.ts).

function capabilityPayload(input: CapabilityInput) {
  return canonicalize({
    kind: 'device-capability', room: input.room, deviceId: input.deviceId, enc: input.enc, encVersion: input.encVersion,
    level: input.level, at: input.at,
  });
}
export type CapabilityInput = { room: string; deviceId: string; enc: string; encVersion: number; level: number; at: number };
export const validCapabilityShape = (cap: unknown): cap is DeviceCapability => isPlainObj(cap)
  && typeof cap.level === 'number' && Number.isSafeInteger(cap.level) && cap.level >= 1 && cap.level <= 1_000_000
  && typeof cap.at === 'number' && Number.isSafeInteger(cap.at) && cap.at > 0 && cap.at <= MAX_ROSTER_TIME
  && typeof cap.sig === 'string' && cap.sig.length === 88;

/** Signs this device's capability statement for `room` and its current encryption key (DeviceCapability). */
export async function signDeviceCapability(signFn: SignFn, input: Omit<CapabilityInput, 'level'> & { level?: number }): Promise<DeviceCapability> {
  const full = { ...input, level: input.level ?? DEVICE_CAPABILITY_LEVEL };
  if (!full.room || !HEX_64.test(full.deviceId) || full.enc.length !== 88 || !Number.isInteger(full.encVersion) || full.encVersion < 1
    || !Number.isSafeInteger(full.at) || full.at <= 0) throw new Error('Invalid device capability input');
  return { level: full.level, at: full.at, sig: await signFn(capabilityPayload(full)) };
}

/**
 * Whether `cap` is `signPubKey`'s device's statement for exactly this room, device and encryption key: a statement made
 * for another room or device, for an earlier key, or edited to another level or time does not verify.
 */
export async function verifyDeviceCapability(
  signPubKey: string,
  input: { room: string; deviceId: string; enc: string; encVersion: number },
  cap: unknown,
): Promise<boolean> {
  try {
    if (!validCapabilityShape(cap) || typeof signPubKey !== 'string' || signPubKey.length !== 88) return false;
    if (await deviceId(signPubKey) !== input.deviceId) return false;
    return await verify(signPubKey, capabilityPayload({ ...input, level: cap.level, at: cap.at }), cap.sig);
  } catch {
    return false;
  }
}

/**
 * The host's split of its next roster's entries by capability (relay-crypto.ts, DeviceCapability): each entry takes a
 * valid statement for the device's current encryption key, the one `current` carries for it unless the entry's own or
 * the device's record (`offered`, as the room service relays it) has a higher level, and `devices` are those at or
 * above the required level (so a roster does not change with every statement a device signs); the rest are
 * `waiting`, kept with their admission time and member so that presenting one later lists the device again without a
 * new admission. Statements are checked against the device's own key: the room service can drop or replay one, which
 * only ever leaves a device waiting, never lists one, and a statement for another room, device, key or a lower level
 * than one already held does not count.
 */
export async function splitByCapability(
  entries: readonly RosterEntry[],
  input: {
    roomId: string;
    current?: SignedRoster;
    offered: (id: string) => unknown;
    cache?: Map<string, boolean>;
  },
): Promise<{ devices: RosterEntry[]; waiting: RosterEntry[] }> {
  const before = new Map((input.current ? rosterKnown(input.current.body) : []).map(d => [d.id, d]));
  const devices: RosterEntry[] = [], waiting: RosterEntry[] = [];
  for (const entry of entries) {
    const { cap: _ignored, ...bare } = entry;
    let best: DeviceCapability | undefined;
    for (const cap of [before.get(entry.id)?.cap, entry.cap, input.offered(entry.id)]) {
      if (!cap || typeof cap !== 'object') continue;
      const c = cap as DeviceCapability;
      if (best && !(c.level > best.level)) continue;
      const key = `${entry.id}|${entry.sign}|${entry.enc}|${entry.encVersion}|${c.level}|${c.at}|${c.sig}`;
      let ok = input.cache?.get(key);
      if (ok === undefined) {
        ok = await verifyDeviceCapability(entry.sign, { room: input.roomId, deviceId: entry.id, enc: entry.enc, encVersion: entry.encVersion }, c);
        if (input.cache) { if (input.cache.size >= 512) input.cache.clear(); input.cache.set(key, ok); }
      }
      if (ok) best = { level: c.level, at: c.at, sig: c.sig };
    }
    const out: RosterEntry = best ? { ...bare, cap: best } : bare;
    (hasCapability(out) ? devices : waiting).push(out);
  }
  return { devices, waiting };
}

/**
 * Whether `claim` (a version, a body hash and `s`, a roster head) was made by the key `hostKey`: the host of the roster
 * the checking device holds. Only then does a device's claim to hold another roster count (roster-check.ts proveClaim).
 */
export async function verifyRosterHead(hostKey: string, roomId: string, claim: { v: number; h: string; s: string }): Promise<boolean> {
  if (typeof claim.s !== 'string' || claim.s.length !== 88) return false;
  try { return await verify(hostKey, rosterHead(roomId, claim.v, claim.h), claim.s); } catch { return false; }
}

/**
 * Whether `transfer` is a valid host-transfer statement signed by `oldHostKey` handing `roomId` at version `transfer.v`
 * (body hash `transfer.h`) to the new host signing key `transfer.k`.
 */
export async function verifyRosterTransfer(oldHostKey: string, roomId: string, transfer: RosterTransfer): Promise<boolean> {
  if (typeof transfer.s !== 'string' || transfer.s.length !== 88 || typeof transfer.k !== 'string' || transfer.k.length !== 88) return false;
  try { return await verify(oldHostKey, rosterTransfer(roomId, transfer.v, transfer.h, transfer.k), transfer.s); } catch { return false; }
}
