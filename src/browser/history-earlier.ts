/**
 * The messages from before this device's member joined (roster-newcomers.ts): whether some may exist that it does not
 * hold, and where fetching them stands when the host let it in with them. Decided from the verified roster and from what the
 * device holds: every author numbers its messages in a room from 1, so an author whose first message here has a later
 * number wrote earlier ones, and of one who was there before and has written nothing since, nothing is known. Shared by
 * the browser's room engine and the bridge, reached through state-boundary.ts.
 */
import type { HistoryAnalysis, HistoryStoredMessage } from './history-sync';
import type { SignedRoster } from './relay-crypto';
import { newcomerMode } from './roster-newcomers';

/** A device keeps this many messages of a room (history.ts, MAX_STORED_MESSAGES): with a full window, older ones left it here. */
const FULL_WINDOW = 5000;

const memberOf = (roster: SignedRoster, deviceId: string) => roster.body.devices.find(d => d.id === deviceId)?.memberId;
const joinOf = (roster: SignedRoster, memberId: string | undefined) =>
  memberId === undefined ? undefined : roster.body.memberJoins?.find(j => j.id === memberId && !j.left);

/**
 * `unshared`: what was sent before this member joined, if anything, was not shared with it. `getting`: it is shared, and
 * a device is handing it over. `waiting`: it is shared, and no device that has it has answered yet. Nothing for the
 * host's member and the room's first members, for whom there is nothing earlier, where what is held shows that nothing is
 * missing, once a device that has the shared messages handed them all over (`fetched`), or with a full window.
 */
export function earlierState(input: {
  roster: SignedRoster | undefined;
  deviceId: string;
  messages: readonly { readonly packet: { readonly body: Pick<HistoryStoredMessage['packet']['body'], 'memberId' | 'at'> }; readonly replicated?: true }[];
  gapsByDevice: HistoryAnalysis['gapsByDevice'];
  /** The join time of the membership a device handed over all it may to (earlierGiver). */
  fetched?: number;
  /** A page of history is being asked for or waited on now. */
  busy: boolean;
}): 'unshared' | 'getting' | 'waiting' | undefined {
  const { roster, deviceId, messages } = input;
  if (!roster || messages.length >= FULL_WINDOW) return undefined;
  const own = roster.body.devices.find(d => d.id === deviceId), join = joinOf(roster, own?.memberId);
  if (!own || !join || own.memberId === memberOf(roster, roster.body.host)) return undefined;
  if (roster.body.memberJoins!.every(j => j.at >= join.at)) return undefined;
  const gap = [...input.gapsByDevice.values()].some(ranges => ranges[0]?.[0] === 1);
  const heard = new Set(messages.map(m => m.packet.body.memberId));
  if (!gap && !roster.body.memberJoins!.some(j => j.at < join.at && !heard.has(j.id))) return undefined;
  const handed = input.fetched === join.at;
  if (join.history) return handed ? undefined : input.busy ? 'getting' : 'waiting';
  // A device its member added later first gets what the member may see, so until then nothing can be said.
  if (own.admittedAt !== join.at && (input.busy || !messages.some(m => m.replicated))) return undefined;
  // In a room open since some time, what was sent since then comes first: known once a device handed over all it may.
  if (!gap && newcomerMode(roster) === 'since' && (!handed || messages.some(m => m.packet.body.at < join.at))) return undefined;
  return 'unshared';
}

/**
 * The join time of this device's member (`fetched`) when `fromDeviceId`, having handed over all it may, settles what came
 * before it: that device's member was there earlier, or joined with the earlier messages too. What it did not hold,
 * nobody is known to hold.
 */
export function earlierGiver(roster: SignedRoster | undefined, deviceId: string, fromDeviceId: string): number | undefined {
  if (!roster) return undefined;
  const own = memberOf(roster, deviceId), from = memberOf(roster, fromDeviceId);
  const join = joinOf(roster, own), giver = joinOf(roster, from);
  if (!join || !giver || own === from) return undefined;
  return giver.at < join.at || giver.history ? join.at : undefined;
}
