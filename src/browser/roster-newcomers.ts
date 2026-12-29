/**
 * What new members can see of the room's past (docs/flows/history-replication.md, "What new members can see"). Judged
 * from the verified roster only, and changed only by the room's host, by signing a roster:
 *
 * - `after` (the default): what is sent after they join;
 * - `since`: everything sent since the host turned it on (RosterBody.historyForNewcomers). Each author signs what it
 *   writes meanwhile for the room (`visibility: 'room'`), so what was written before stays with who was there;
 * - `all`: everything, earlier messages, tasks and decisions included (RosterBody.newcomersSeeAll). Nothing is signed
 *   for the room in this mode: it is what the host's page fills in when it admits a person, whose member record then
 *   carries the share below. An agent gets it only when the host ticks it for that agent.
 *
 * Whatever the setting, the host decides it for each new member as it lets it in: the roster that adds the member says
 * whether it gets the earlier history (MemberJoin.history). Devices then serve that member all they hold, as they serve
 * their own member's devices (history-roster.ts, state-boundary.ts). It is part of joining: a member let in without it
 * never gets it later, by the host's device (withEarlier) and by every device that checks the roster (roster-crypto.ts,
 * memberStepError), and one that has it keeps it for as long as the membership lasts. Everyone in the room is shown who
 * joined with it.
 */
import type { MemberJoin, RosterBody, SignedRoster } from './relay-crypto';
import type { NewcomerMode, NewcomersView } from './protocol';

type SettingBody = Pick<RosterBody, 'historyForNewcomers' | 'historySince' | 'newcomersSeeAll'>;
type JoinsBody = { memberJoins?: readonly Pick<MemberJoin, 'id' | 'at' | 'left' | 'history'>[] };

export const NEWCOMER_MODES: readonly NewcomerMode[] = ['after', 'since', 'all'];
export const isNewcomerMode = (v: unknown): v is NewcomerMode => typeof v === 'string' && (NEWCOMER_MODES as readonly string[]).includes(v);

/** The room's setting by `roster`; the default without one. */
export const newcomerMode = (roster: { body: SettingBody } | undefined): NewcomerMode =>
  roster?.body.historyForNewcomers === true ? 'since' : roster?.body.newcomersSeeAll !== undefined ? 'all' : 'after';

/**
 * The setting's fields in the roster after `current`, under `mode`: carried as they are while the mode stays (the time
 * it was turned on included; none for a room that turned it on before the time was recorded), and stamped `now` when it
 * changes.
 */
export function newcomerFields(current: { body: SettingBody } | undefined, mode: NewcomerMode, now: number): SettingBody {
  const same = newcomerMode(current) === mode, at = Math.max(1, Math.floor(now));
  if (mode === 'since') {
    const since = same ? current!.body.historySince : at;
    return { historyForNewcomers: true, ...(since !== undefined ? { historySince: since } : {}) };
  }
  if (mode === 'all') return { newcomersSeeAll: same ? current!.body.newcomersSeeAll! : at };
  return {};
}

/** Whether the host let `memberId` in with the room's earlier history, by `roster`, in its current membership. */
export const seesEarlier = (roster: { body: JoinsBody } | undefined, memberId: string | undefined): boolean =>
  memberId !== undefined && !!roster?.body.memberJoins?.some(j => j.id === memberId && !j.left && j.history === true);

/**
 * The member record of the host's next roster, with the earlier history for the members in `share` that this roster adds:
 * a membership `current` records already stays as it was let in, with it or without (one who left included). A member
 * that comes back joins anew, and gets it only if it is let in with it.
 */
export function withEarlier(current: { body: JoinsBody } | undefined, joins: readonly MemberJoin[], share: ReadonlySet<string>): MemberJoin[] {
  const had = new Map((current?.body.memberJoins ?? []).map(j => [j.id, j]));
  return joins.map(j => {
    const was = had.get(j.id), { history: _, ...rest } = j;
    return (was?.at === j.at ? was.history : !j.left && share.has(j.id)) ? { ...rest, history: true as const } : rest;
  });
}

/**
 * The members `next` adds with the earlier history, which `before` did not have: a device that takes `next` hands them
 * what it holds, or, when its own member is among them, asks for it again.
 */
export function newlyShared(before: SignedRoster | undefined, next: SignedRoster): Set<string> {
  return new Set((next.body.memberJoins ?? []).filter(j => !j.left && j.history
    && !before?.body.memberJoins?.some(b => b.id === j.id && b.at === j.at && b.history)).map(j => j.id));
}

/**
 * What a member's page shows of all this by `roster`, the roster it verified: the setting and since when, and who joined
 * with the earlier history and when (members who left since included). Nothing without a verified roster.
 */
export function newcomersView(roster: SignedRoster | undefined): NewcomersView | undefined {
  if (!roster) return undefined;
  const b = roster.body, mode = newcomerMode(roster);
  const since = mode === 'since' ? b.historySince : mode === 'all' ? b.newcomersSeeAll : undefined;
  const shared = (b.memberJoins ?? []).flatMap(j => j.history ? [{ id: j.id, at: j.at }] : []);
  return { mode, ...(since !== undefined ? { since } : {}), ...(shared.length ? { shared } : {}) };
}
