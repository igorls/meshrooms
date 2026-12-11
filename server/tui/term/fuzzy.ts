/** Subsequence fuzzy matcher and stable ranker for TUI palettes. */

export interface FuzzyMatch {
  readonly score: number;
  readonly positions: readonly number[];
}

export function fuzzyMatch(query: string, candidate: string): FuzzyMatch | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return { score: 0, positions: [] };
  const haystack = candidate.toLowerCase();

  const positions: number[] = [];
  let score = 0;
  let cursor = 0;
  let previous = -2;
  for (const char of needle) {
    if (char === " ") continue;
    const found = haystack.indexOf(char, cursor);
    if (found < 0) return null;
    const before = found > 0 ? (haystack[found - 1] ?? " ") : " ";
    const wordStart = found === 0 || /[\s/\-_.:·(]/.test(before);
    score += 10;
    if (found === previous + 1) score += 14;
    if (wordStart) score += 12;
    score -= Math.min(6, found - cursor);
    positions.push(found);
    previous = found;
    cursor = found + 1;
  }
  if (haystack.startsWith(needle) || haystack === `/${needle}`) score += 30;
  score -= Math.min(10, Math.floor(candidate.length / 12));
  return { score, positions };
}

export interface RankedItem<T> {
  readonly item: T;
  readonly positions: readonly number[];
}

export function fuzzyRank<T>(
  query: string,
  items: readonly T[],
  text: (item: T) => string,
  extra?: (item: T) => string,
): RankedItem<T>[] {
  if (!query.trim()) return items.map((item) => ({ item, positions: [] }));
  const ranked: { item: T; positions: readonly number[]; score: number; order: number }[] = [];
  items.forEach((item, order) => {
    const direct = fuzzyMatch(query, text(item));
    if (direct) {
      ranked.push({ item, positions: direct.positions, score: direct.score + 20, order });
      return;
    }
    const secondary = extra ? fuzzyMatch(query, extra(item)) : null;
    if (secondary) ranked.push({ item, positions: [], score: secondary.score, order });
  });
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked.map(({ item, positions }) => ({ item, positions }));
}
