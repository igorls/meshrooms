/**
 * The admission and join times a roster host stamps into its next roster (RosterBody.memberJoins, RosterEntry.admittedAt):
 * carried from the roster before, the host's clock for what it lists for the first time, and the departures of members
 * left with no device. Only a device that hosts the room runs this, so a room page loads it with roster-publish.ts, on
 * first use, out of its first page load; verifiers check the times in roster-crypto.ts.
 */
import { MAX_ROSTER_MEMBERS, MAX_ROSTER_TIME, type MemberJoin, type RosterEntry, type SignedRoster } from './relay-crypto';
import { admissionFloor, rosterKnown, validAdmittedAt } from './roster-crypto';

/** The `at` a roster host signs (roster-crypto.ts, with the capability statements that take it too). */
export { rosterSignedAt } from './roster-crypto';

/**
 * The roster host's admission times for the entries of its next roster (`entries`, built on `current`, the roster it
 * verified last; none for the room's first roster). Members-only history follows the join times these give
 * (RosterBody.memberJoins, history-sync.ts), so the room service's record of when someone joined counts only once:
 *
 * - An entry `current` lists with an admission time keeps it, unchanged (verifiers refuse a roster that changes it).
 * - An entry of the first roster, or one `current` lists when `current` carries no admission times at all (a roster from
 *   before them), takes the room service's time (`serviceTime`) once (trust on first use), never later than `now` and, for one `current` lists,
 *   never later than `current` was signed: it was in the room by then. Without a service time, that latest bound. For
 *   one `current` lists, also never earlier than the newest roster kept before it (`kept`) that lists no device of its
 *   member: the member was not in the room then. Only the rosters still kept bound it from below.
 * - Any other entry (a device `current` does not list: new, certified until now, or listed again after a removal)
 *   takes the host's clock, `now`, but never earlier than just after the newest admission or join time `current`
 *   carries (admissionFloor). So the times form a strictly increasing sequence: a host whose clock runs behind cannot
 *   place a newcomer before anyone already recorded, and a newcomer is always later than the audience of a message
 *   signed against an earlier roster (rosterAudienceUntil), which is the newest join time that roster records. Once a
 *   host's clock ran ahead, later admissions stay after that reading, one millisecond apart if need be: audiences are
 *   compared within the sequence only, so this costs no members-only history signed against a roster.
 * The host's clock is taken no later than MAX_ROSTER_TIME.
 */
export function stampAdmissions(
  entries: readonly RosterEntry[],
  input: { current?: SignedRoster; now: number; serviceTime: (entry: RosterEntry) => number | undefined; kept?: readonly SignedRoster[] },
): RosterEntry[] {
  const { current } = input;
  // The newest time a roster kept before `current` shows the member absent (none: no such roster is kept).
  const absentAt = (memberId: string): number | undefined => {
    let at: number | undefined;
    for (const r of input.kept ?? []) {
      if (!current || r.body.version >= current.body.version || rosterKnown(r.body).some(d => d.memberId === memberId)) continue;
      const t = Math.floor(r.body.at);
      if (validAdmittedAt(t) && (at === undefined || t > at)) at = t;
    }
    return at;
  };
  const now = clampAdmissionClock(input.now);
  const before = new Map((current ? rosterKnown(current.body) : []).map(d => [d.id, d]));
  const ceiling = current ? Math.max(1, Math.min(now, Math.floor(current.body.at))) : now;
  const fresh = freshAdmissionTime(current, now);
  // The service's time counts only while `current` carries no admission times at all (verifyRoster refuses a roster
  // that carries some but not all), so first-use trust cannot be triggered again later.
  const currentTimed = !!current && rosterKnown(current.body).some(d => d.admittedAt !== undefined);
  return entries.map(entry => {
    const listed = before.get(entry.id);
    let admittedAt: number;
    if (listed?.admittedAt !== undefined) admittedAt = listed.admittedAt;
    else if (!current || (listed && !currentTimed)) {
      const told = input.serviceTime(entry);
      const floor = listed ? absentAt(entry.memberId) : undefined;
      admittedAt = validAdmittedAt(told) ? Math.min(floor !== undefined ? Math.max(told, floor) : told, ceiling) : ceiling;
    } else admittedAt = fresh;
    return { ...entry, admittedAt };
  });
}

/** The host's clock as an admission time: a whole number of milliseconds, at least 1 and before MAX_ROSTER_TIME. */
const clampAdmissionClock = (now: number): number => {
  const t = Math.floor(now);
  return validAdmittedAt(t) ? t : t >= MAX_ROSTER_TIME ? MAX_ROSTER_TIME - 1 : 1;
};

/**
 * The time a host's next roster gives whatever it admits or records as departed now: its clock, or just after the newest
 * time `current` carries if that is later (admissionFloor), so the sequence keeps increasing.
 */
export function freshAdmissionTime(current: SignedRoster | undefined, now: number): number {
  return Math.max(clampAdmissionClock(now), current ? admissionFloor(current.body) + 1 : 1);
}

/**
 * The members the host's next roster records (RosterBody.memberJoins), for `entries` already stamped (stampAdmissions),
 * waiting devices included (a member whose devices all wait has not departed):
 * every member `current` recorded, and every member `entries` list that it did not, joining at the earliest admission
 * time among its entries. A member that still has an entry keeps its join time (a device replaced in the same roster, or
 * while another of its devices stays, included). A member left with no entry departs in this roster (`left`: the next
 * version, at `departure.at`, by default just after the newest time `current` carries), and stays recorded, so a
 * newcomer is never admitted as a new member under its id (bindingHolds). A departed member that has an entry again
 * starts a new membership at the earliest admission time among its entries, whatever brought the device in.
 * The first roster that records them starts from the members it lists; members that left before then are not known.
 *
 * The record holds at most MAX_ROSTER_MEMBERS. Once it is full, a new member stays out of the roster: its entries are
 * left out of `entries` and its id is in `refused` (the host's device's own member never is). Nothing is ever dropped
 * from the record, so a roster that only removes devices, or lists more devices of recorded members, still publishes.
 */
export function nextMemberJoins(
  current: SignedRoster | undefined,
  entries: readonly RosterEntry[],
  hostMemberId?: string,
  departure: { at?: number } = {},
): { memberJoins: MemberJoin[]; entries: RosterEntry[]; refused: string[] } {
  const joins = new Map<string, MemberJoin>((current?.body.memberJoins ?? []).map(j => [j.id, j]));
  const earliest = new Map<string, number>();
  for (const e of entries) {
    if (e.admittedAt === undefined) continue;
    const at = earliest.get(e.memberId);
    if (at === undefined || e.admittedAt < at) earliest.set(e.memberId, e.admittedAt);
  }
  const version = (current?.body.version ?? 0) + 1;
  const leftAt = current ? Math.max(departure.at ?? 0, admissionFloor(current.body) + 1) : 0;
  for (const [id, j] of joins) {
    const at = earliest.get(id);
    if (at === undefined) {
      if (!j.left) joins.set(id, { id, at: j.at, left: { version, at: leftAt } });
    } else if (j.left) joins.set(id, { id, at });
    earliest.delete(id);
  }
  // The host's own member first, then by join time: the members that came first are the ones recorded.
  const order = [...earliest].sort((a, b) => (a[0] === hostMemberId ? -1 : b[0] === hostMemberId ? 1 : a[1] - b[1] || (a[0] < b[0] ? -1 : 1)));
  const refused = new Set<string>();
  for (const [id, at] of order) {
    if (joins.size >= MAX_ROSTER_MEMBERS) refused.add(id);
    else joins.set(id, { id, at });
  }
  return {
    memberJoins: [...joins.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    entries: refused.size ? entries.filter(e => !refused.has(e.memberId)) : [...entries],
    refused: [...refused],
  };
}

/**
 * How far ahead of the roster it follows a host's clock may be before the host warns that its clock may be wrong:
 * 30 days. A host that was offline that long sees the warning too; it is a log line only (hostClockWarning).
 */
export const HOST_CLOCK_AHEAD_WARN_MS = 30 * 24 * 3600_000;

/**
 * What a roster host logs before signing, when its clock reads more than HOST_CLOCK_AHEAD_WARN_MS after the roster it
 * follows was signed, or past MAX_ROSTER_TIME. Admissions it stamps stay after that reading for good (stampAdmissions),
 * which costs newcomers only members-only messages from peers that do not sign roster audiences; the roster's `at`
 * goes back to the right time with the next roster once the clock is fixed. Undefined when nothing looks wrong.
 */
export function hostClockWarning(current: SignedRoster | undefined, now: number): string | undefined {
  if (!Number.isFinite(now) || now >= MAX_ROSTER_TIME) return `Roster host clock reads ${now}, past the latest time a roster may carry: not signing.`;
  if (current && now - current.body.at > HOST_CLOCK_AHEAD_WARN_MS) {
    return `Roster host clock reads ${new Date(now).toISOString()}, more than 30 days after roster ${current.body.version} was signed (${new Date(current.body.at).toISOString()}): if this clock is wrong, admissions stamped now stay after it.`;
  }
  return undefined;
}
