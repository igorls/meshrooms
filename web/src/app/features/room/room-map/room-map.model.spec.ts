import { describe, expect, it } from 'vitest';
import type { RoomMapEntry } from '../../../data-plane/protocol.model';
import {
  chapterCopy,
  queryHistory,
  newMapPlace,
  inWindow,
  chapters,
  contextFor,
  dayStart,
  daysFor,
  filterHistory,
} from './room-map.model';

const noon = new Date(2026, 10, 1, 12).getTime();
function msg(n: number, props: Partial<RoomMapEntry> = {}): RoomMapEntry {
  return { key: String(n), at: noon + n * 60_000, author: 'Alex', text: 'Results', ...props };
}

describe('Room map', () => {
  it('keeps interleaved topics and threads separate and preserves the most significant excerpt', () => {
    const groups = chapters([
      msg(1, { topic: 'a', mentioned: true }),
      msg(2, { topic: 'b' }),
      msg(3, { topic: 'a', threadId: 't' }),
      msg(4, { topic: 'a' }),
      msg(49, { topic: 'a' }),
      msg(50, { topic: 'a', decision: 'd' }),
      msg(51, { topic: 'a' }),
    ]);
    expect(groups.map((g) => [g.entry.key, g.count])).toEqual([
      ['51', 1],
      ['50', 1],
      ['49', 1],
      ['1', 2],
      ['3', 1],
      ['2', 1],
    ]);
  });

  it('counts calendar days including empty ones and splits at midnight', () => {
    const midnight = dayStart(noon);
    const rows = [msg(0, { at: midnight - 1 }), msg(1, { at: midnight }), msg(2)];
    expect(chapters(rows)).toHaveLength(3);
    const days = daysFor(rows, noon, 0);
    expect(days).toHaveLength(14);
    expect(days.slice(-3).map((d) => d.count)).toEqual([0, 1, 2]);
    expect(daysFor(rows, noon, 14).at(-1)?.at).toBeLessThan(days[0].at);
  });

  it('pairs the request with its outcome and preserves the contributors and time span', () => {
    const [chapter] = chapters([
      msg(1, { text: '@Lee **Keep this baseline?**', mentioned: true }),
      msg(2, { text: 'Reduced memory by **34%**.', author: 'Nova', outcome: true, agent: true }),
      msg(3, { text: 'Looking into logs.', author: 'Nova', agent: true }),
    ]);
    expect(chapterCopy(chapter)).toEqual({
      title: 'Keep this baseline?',
      excerpt: 'Reduced memory by 34%.',
    });
    expect(chapter.authors.map((m) => m.author)).toEqual(['Alex', 'Nova']);
    expect([chapter.first, chapter.last, chapter.count]).toEqual([msg(1).at, msg(3).at, 3]);
  });

  it('leads with the question and preserves a short follow-up qualification', () => {
    const [chapter] = chapters([
      msg(1, { text: 'One more thing.' }),
      msg(2, { text: 'Ready to ship?' }),
      msg(3, { text: 'Build passes. **Two tests** still fail.', agent: true }),
    ]);
    expect(chapterCopy(chapter)).toEqual({
      title: 'Ready to ship?',
      excerpt: 'Build passes. Two tests still fail.',
    });
  });

  it('keeps list results inside the selected local calendar range and finds unnamed uploads by filename', () => {
    const rows = [
      msg(-7 * 1440),
      msg(0, { text: '', file: true, filename: 'build_log.md' }),
      msg(1440),
    ];
    const days = daysFor(rows, noon, 0, 7);
    expect(days).toHaveLength(7);
    expect(inWindow(rows, days[0].at, days[6].at)).toEqual([rows[1]]);
    expect(chapterCopy(chapters([rows[1]])[0]).title).toBe('build_log.md');
    expect(filterHistory(rows, 'files', 'LOG.MD', new Set())).toEqual([rows[1]]);
  });

  it('filters the original messages before grouping', () => {
    const rows = [
      msg(1, { topic: 'Rust', file: true }),
      msg(2, { decision: 'vote' }),
      msg(3, { mentioned: true }),
    ];
    const pins = new Set(['2']);
    expect(filterHistory(rows, 'files', 'rust', pins)).toEqual([rows[0]]);
    expect(filterHistory(rows, 'saved', 'Alex', pins)).toEqual([rows[1]]);
    expect(filterHistory(rows, 'decisions', 'results', pins)).toEqual([rows[1]]);
    expect(filterHistory(rows, 'mentions', '', pins)).toEqual([rows[2]]);
  });

  it('bounds the chapter size and the open context on a long day, and handles missing anchors', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => msg(i, { at: noon + i }));
    expect(chapters(rows)).toHaveLength(63);
    const context = contextFor(rows, '3500');
    expect(context?.rows).toHaveLength(33);
    expect(context?.rows[16].key).toBe('3500');
    expect(context?.before).toBe('3483');
    expect(context?.after).toBe('3517');
    expect(contextFor(rows, 'removed')).toBeNull();
  });
});

it('limits worker replies while keeping the full count and the newest matching results', () => {
  const rows = Array.from({length: 3000}, (_, i) => msg(i));
  const request = { ...newMapPlace(), newest: rows[2999].at, limit: 25, span: 14, whole: true, query: 'results' };
  const page = queryHistory(rows, request);
  expect(page.groups).toHaveLength(25);
  expect(page.count).toBe(3000);
  expect(page.more).toBe(true);
  expect(page.groups[0].entry.key).toBe('2999');
  const grouped = queryHistory(rows, { ...request, whole: false, query: '' });
  expect(grouped.groups).toEqual(chapters(rows).slice(0, 25));
});
