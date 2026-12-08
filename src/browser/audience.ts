/**
 * Who an operation on room state was written for (docs/flows/history-replication.md, "Room state"). Every task,
 * decision, vote, reaction, retraction and topic curation operation carries, signed with the rest:
 *
 * - `visibility`: `'room'` when the room's history for newcomers was on, by the author's verified roster, when the
 *   author signed it (members admitted later may receive it), `'members'` otherwise.
 * - `audienceUntil` / `audienceRoster`: the newest join time the author's verified roster records, and that roster's
 *   version (history-sync.ts, messageAudience), as members-only messages carry them. A member whose roster join time is
 *   no later than `audienceUntil` was in the room when the operation was written.
 *
 * The fields are checked as a message's are (history-sync.ts).
 */
import { validAudienceRoster, validAudienceUntil, validMessageVisibility } from './history-sync';

export type StateVisibility = 'members' | 'room';
export type StateAudience = { visibility?: StateVisibility; audienceUntil?: number; audienceRoster?: number };

/** The audience fields of a body, when it has any: each absent or well formed, and `audienceRoster` only beside `audienceUntil`. */
export const validStateAudience = (b: Record<string, unknown>): boolean =>
  validMessageVisibility(b.visibility) && validAudienceUntil(b.audienceUntil) && validAudienceRoster(b.audienceRoster, b.audienceUntil);
