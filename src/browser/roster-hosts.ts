/**
 * When the room went from one person to another, by the host-signed rosters this device verified and keeps
 * (trimRosterHistoryPreservingHandoffs keeps both sides of each change). Never from the room service, whose word on who
 * the host is counts for nothing in a room with a roster (roster-trust.ts, rosterMemberView).
 */
import type { HostHandover } from './protocol';
import type { SignedRoster } from './relay-crypto';

const hostMemberOf = (roster: SignedRoster) => roster.body.devices.find(d => d.id === roster.body.host)?.memberId;

/**
 * The changes of host in `history`, up to `roster`, the one this device verified, that `memberId` was there for: what
 * came before it joined is not told to a member let in without the earlier history, as nothing else from then is. A
 * host that only moves to another of its devices is no change. `from` is named where the one roster follows the other
 * directly, so that the host before signed the change; across rosters this device missed, only who hosts now is known.
 */
export function hostHandovers(history: readonly SignedRoster[], roster: SignedRoster | undefined, memberId: string | undefined): HostHandover[] {
  if (!roster) return [];
  const byVersion = new Map(history.filter(r => r.body.version < roster.body.version).map(r => [r.body.version, r]));
  const chain = [...byVersion.values(), roster].sort((a, b) => a.body.version - b.body.version);
  const join = roster.body.memberJoins?.find(j => j.id === memberId && !j.left);
  return chain.slice(1).flatMap((next, i) => {
    const before = chain[i]!, from = hostMemberOf(before), to = hostMemberOf(next), { version, at } = next.body;
    if (!from || !to || from === to || (join && !join.history && at < join.at)) return [];
    return [{ id: `host:${version}`, at, to, ...(version === before.body.version + 1 ? { from } : {}) }];
  });
}
