import type { ReactionEmoji } from '@domain/browser/reactions';
import { reactionLandings, type ReactionLandings } from './reaction-landings';

function row(key: string, reactions: Partial<Record<ReactionEmoji, string[]>>) {
  return {
    key,
    reactions: Object.entries(reactions).map(([emoji, memberIds]) => ({
      emoji: emoji as ReactionEmoji,
      memberIds,
    })),
  };
}

function after(steps: ReturnType<typeof row>[]): ReactionLandings {
  let previous: { source: ReturnType<typeof row>; value: ReactionLandings } | undefined;
  for (const source of steps) previous = { source, value: reactionLandings(source, previous) };
  return previous!.value;
}

describe('reactionLandings', () => {
  it('leaves a row that renders with its reactions still', () => {
    expect(after([row('m1', { '👍': ['ada'] })]).size).toBe(0);
  });

  it('records who landed a chip that appears on a shown row', () => {
    const landings = after([row('m1', {}), row('m1', { '🎉': ['agent'] })]);
    expect(landings.get('🎉')).toEqual({ beat: 1, by: ['agent'] });
  });

  it('beats again for each member who joins a chip, naming only the newcomer', () => {
    const landings = after([
      row('m1', { '👍': ['ada'] }),
      row('m1', { '👍': ['ada', 'agent'] }),
      row('m1', { '👍': ['ada', 'agent', 'grace'] }),
    ]);
    expect(landings.get('👍')).toEqual({ beat: 2, by: ['grace'] });
  });

  it('keeps a landing through unrelated updates and removals', () => {
    const landings = after([
      row('m1', {}),
      row('m1', { '👀': ['agent', 'ada'] }),
      row('m1', { '👀': ['agent'] }),
    ]);
    expect(landings.get('👀')).toEqual({ beat: 1, by: ['agent', 'ada'] });
  });

  it('starts a new count of beats when a removed chip comes back', () => {
    const landings = after([
      row('m1', {}),
      row('m1', { '❤️': ['ada'] }),
      row('m1', {}),
      row('m1', { '❤️': ['ada'] }),
    ]);
    expect(landings.get('❤️')).toEqual({ beat: 1, by: ['ada'] });
  });

  it('starts over when the component shows a different row', () => {
    expect(after([row('m1', {}), row('m2', { '😂': ['ada'] })]).size).toBe(0);
  });
});
