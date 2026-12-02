import type { ReactionEmoji } from '@domain/browser/reactions';

/** How a chip's reactions reached a row that was already on screen. */
export interface ReactionLanding {
  /** Reactions that landed while the row was shown; each one replays the chip's gesture. */
  readonly beat: number;
  /** The members whose reactions made the latest beat. */
  readonly by: readonly string[];
}

export type ReactionLandings = ReadonlyMap<ReactionEmoji, ReactionLanding>;

interface ReactedRow {
  readonly key: string;
  readonly reactions: readonly {
    readonly emoji: ReactionEmoji;
    readonly memberIds: readonly string[];
  }[];
}

/**
 * A `linkedSignal` computation over a row. A row that renders with its reactions has no landings; a member who
 * reacts afterwards adds a beat to that emoji's chip.
 */
export function reactionLandings(
  row: ReactedRow,
  previous?: { readonly source: ReactedRow; readonly value: ReactionLandings }
): ReactionLandings {
  const landings = new Map<ReactionEmoji, ReactionLanding>();
  if (!previous || previous.source.key !== row.key) return landings;

  const before = new Map(previous.source.reactions.map(chip => [chip.emoji, new Set(chip.memberIds)]));
  for (const chip of row.reactions) {
    const had = before.get(chip.emoji);
    const by = had ? chip.memberIds.filter(id => !had.has(id)) : chip.memberIds;
    const earlier = had ? previous.value.get(chip.emoji) : undefined;
    if (by.length > 0) {
      landings.set(chip.emoji, { beat: (earlier?.beat ?? 0) + 1, by });
    } else if (earlier) {
      landings.set(chip.emoji, earlier);
    }
  }
  return landings;
}
