/**
 * Members-only history in a room with a verified host-signed roster: join times and audiences from the roster's admission
 * sequence (relay-crypto.ts, RosterBody.memberJoins), never the room service's. history-sync.ts serves by these rules
 * when given them (ServeOptions.rosterRule). A browser reaches this module through roster-check.ts, which it loads before
 * it holds a verified roster, so it stays out of the first page load; the bridge imports it directly.
 */
import { currentAudienceUntil, type HistoryStoredMessage } from './history-sync';
import type { RoomStatus } from './protocol';
import type { SignedRoster } from './relay-crypto';
import { seesEarlier } from './roster-newcomers';

/** The largest time a message may carry (history-sync.ts). */
const MAX_TIME = 8_640_000_000_000_000;

export type RosterLike = { body: { devices: readonly { memberId: string; admittedAt?: number }[]; memberJoins?: readonly { id: string; at: number }[] } };

/**
 * A member's join time by a verified roster: the time the roster records for the member (relay-crypto.ts,
 * RosterBody.memberJoins), the admission time of its first device, kept when that device is replaced or removed. None
 * when the roster records none (a roster from before admission times, or a member it never listed): that member then
 * gets no members-only history from other members. Devices present only by a certificate do not count.
 */
export function rosterJoinedAt(roster: RosterLike | undefined, memberId: string): number | undefined {
  return roster?.body.memberJoins?.find(j => j.id === memberId)?.at;
}

/**
 * The audience a members-only message signs against a verified roster: the newest join time that roster records. Join
 * and admission times form one strictly increasing sequence the host keeps (roster-stamp.ts, stampAdmissions), so every
 * member the author's roster records is within it, and every device admitted after that roster, by any host, is later.
 * Peers compare it with the requester's join time in their own roster (mayServeMessage): values of the same sequence, so
 * no wall clock is involved, and a host clock that ran ahead neither widens nor narrows it. None when the roster records
 * no join times (a roster from before them).
 */
export function rosterAudienceUntil(roster: RosterLike | undefined): number | undefined {
  let newest: number | undefined;
  for (const j of roster?.body.memberJoins ?? []) if (newest === undefined || j.at > newest) newest = j.at;
  return newest === undefined ? undefined : Math.min(newest, MAX_TIME);
}

/**
 * The audience fields an author signs on a `'members'` message: from its verified roster when that roster
 * carries admission times (`audienceRoster` names the roster), otherwise, as before rosters carried them, the newest
 * join time the room service reports (no `audienceRoster`, so peers holding a roster ignore it and serve the message
 * only to members the roster shows admitted by the time it was written).
 */
export function messageAudience(
  status: Pick<RoomStatus, 'devices' | 'members'> | undefined,
  roster: (RosterLike & { body: { version: number } }) | undefined,
): { audienceUntil?: number; audienceRoster?: number } {
  const fromRoster = rosterAudienceUntil(roster);
  if (roster && fromRoster !== undefined) return { audienceUntil: fromRoster, audienceRoster: roster.body.version };
  const fromService = currentAudienceUntil(status);
  return fromService !== undefined ? { audienceUntil: fromService } : {};
}

const validServeTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME;

/** When a message was written, for comparing with a roster join time: the author's signed time, capped by this device's receipt time when it has one. */
function writtenAt(entry: Pick<HistoryStoredMessage, 'packet' | 'receivedAt'>): number | undefined {
  const at = entry.packet.body.at;
  if (!validServeTime(at)) return undefined;
  return validServeTime(entry.receivedAt) ? Math.min(at, entry.receivedAt) : at;
}


/** Builds the rule that serves members-only history in a room with a verified roster (rosterServeRule). */
export type RosterServeRule = typeof rosterServeRule;

/**
 * Which members-only messages a device of member `requesterMemberId` (the member `roster` lists the requesting device
 * under) is served, by the rules history-sync.ts mayServeMessage describes for a room with a verified roster:
 *
 * - everything this device holds, replicated messages included, for a member the host let in with the room's earlier history
 *   with (roster-newcomers.ts, seesEarlier);
 * - its member's own messages, only within the message's audience by the member's recorded join time (all of them when
 *   the roster carries no admission times at all, a roster from before them);
 * - everything this device holds, for the member the roster lists this device (`selfDeviceId`) under;
 * - for any other member, nothing replicated, and otherwise only if its roster join time is within the audience signed
 *   against a roster (`audienceRoster`) or, for an audience on the room service's clock, no later than when the message
 *   was written (the author's signed time capped by this device's receipt time; nothing without one).
 *
 * Retracted messages and `'room'` messages are history-sync.ts's to decide.
 */
export function rosterServeRule(roster: SignedRoster, requesterMemberId: string, selfDeviceId?: string):
  (entry: Pick<HistoryStoredMessage, 'packet' | 'receivedAt' | 'replicated'>) => boolean {
  // With a roster, this device's own member is the one the roster lists it under, not the room service's word.
  const ownMember = selfDeviceId !== undefined ? roster.body.devices.find(d => d.id === selfDeviceId)?.memberId : undefined;
  const hasTimes = roster.body.devices.some(d => d.admittedAt !== undefined);
  const joined = rosterJoinedAt(roster, requesterMemberId);
  if (seesEarlier(roster, requesterMemberId)) return () => true;
  return entry => {
    const body = entry.packet.body;
    // An audience on the roster host's clock is compared with the roster join time.
    const inAudience = (j: number) => body.audienceRoster !== undefined && body.audienceUntil !== undefined ? j <= body.audienceUntil : undefined;
    if (body.memberId === requesterMemberId) {
      if (!hasTimes) return true;
      if (joined === undefined) return false;
      const signed = inAudience(joined);
      if (signed !== undefined) return signed;
      const w = writtenAt(entry);
      return w !== undefined && joined <= w;
    }
    // This device's own member (by the roster) gets what this device holds as it.
    if (ownMember !== undefined && requesterMemberId === ownMember) return true;
    if (entry.replicated || joined === undefined) return false;
    const signed = inAudience(joined);
    if (signed !== undefined) return signed;
    // Any other audience is on the room service's clock: ignore it, and bound by when the message was written
    // instead, the author's signed time capped by when this device stored it.
    const received = entry.receivedAt;
    if (!validServeTime(received) || !validServeTime(body.at)) return false;
    return joined <= Math.min(body.at, received);
  };
}
