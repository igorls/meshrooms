/** Framework-free room history queries shared by the UI fallback and dedicated worker. */
export interface RoomMapEntry {
  readonly authorId?: string;
  readonly harness?: string;
  readonly agent?: boolean;
  readonly filename?: string;
  readonly key: string;
  readonly at: number;
  readonly author: string;
  readonly text: string;
  readonly topic?: string;
  readonly threadId?: string;
  readonly decision?: string;
  readonly mentioned?: boolean;
  readonly file?: boolean;
  readonly outcome?: boolean;
}

export type MapFilter = 'all' | 'mentions' | 'decisions' | 'files' | 'saved';

export interface MapPlace {
  day: number | null;
  offset: number;
  query: string;
  filter: MapFilter;
  selected: string | null;
  resume: string | null;
  pins: ReadonlySet<string>;
}

export function newMapPlace(): MapPlace {
  return {
    day: null,
    offset: 0,
    query: '',
    filter: 'all',
    selected: null,
    resume: null,
    pins: new Set<string>(),
  };
}

export function dayStart(at: number): number {
  return new Date(at).setHours(0, 0, 0, 0);
}

function shiftDay(at: number, shift: number): number {
  const date = new Date(at);
  return date.setDate(date.getDate() + shift);
}

function priority(m: RoomMapEntry): number {
  return m.decision
    ? 5
    : m.mentioned
      ? 4
      : m.outcome
        ? 3
        : m.file
          ? 2
          : /[?？](?:\s|$)/u.test(m.text)
            ? 1
            : 0;
}

export interface MapChapter {
  entry: RoomMapEntry;
  first: number;
  authors: RoomMapEntry[];
  conclusion?: RoomMapEntry;
  last: number;
  count: number;
}

export function singleChapter(entry: RoomMapEntry): MapChapter {
  return { entry, first: entry.at, last: entry.at, count: 1, authors: [entry] };
}

export function inWindow(rows: readonly RoomMapEntry[], start: number, end: number) {
  const until = shiftDay(end, 1);
  return rows.filter((row) => row.at >= start && row.at < until);
}

/** A local day is a hard boundary. Interleaved threads/topics continue independently. */
export function chapters(rows: readonly RoomMapEntry[]): MapChapter[] {
  const open = new Map<string, MapChapter>();
  const list: MapChapter[] = [];
  for (const row of rows) {
    const key = row.threadId ? 'thread:' + row.threadId : 'topic:' + (row.topic ?? '');
    const group = open.get(key);
    if (
      !group ||
      row.at - group.last >= 45 * 60_000 ||
      dayStart(row.at) !== dayStart(group.last) ||
      group.count >= 80 ||
      row.decision ||
      group.entry.decision
    ) {
      const item = singleChapter(row);
      list.push(item);
      open.set(key, item);
    } else {
      group.last = row.at;
      group.count++;
      if (!group.authors.some((a) => (a.authorId ?? a.author) === (row.authorId ?? row.author)))
        group.authors.push(row);
      if (
        row.outcome ||
        (!group.conclusion?.outcome && !group.entry.outcome && row.agent && row.text.trim())
      ) {
        group.conclusion = row;
      }
      if (priority(row) > priority(group.entry)) group.entry = row;
    }
  }
  return list.sort((a, b) => b.last - a.last);
}

export function daysFor(
  entries: readonly RoomMapEntry[],
  newest: number,
  offset: number,
  span = 14,
) {
  const counts = new Map<number, number>();
  for (const entry of entries) {
    const key = dayStart(entry.at);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const days = Array.from({ length: span }, (_, i) => {
    const at = shiftDay(dayStart(newest), i + 1 - span - offset);
    return { at, count: counts.get(at) ?? 0 };
  });
  const peak = Math.max(1, ...days.map((d) => d.count));
  return days.map((d) => ({ ...d, height: d.count ? Math.max(8, (d.count * 100) / peak) : 2 }));
}

export function filterHistory(
  entries: readonly RoomMapEntry[],
  filter: MapFilter,
  query: string,
  pins: ReadonlySet<string>,
) {
  const needle = query.trim().toLowerCase();
  return entries.filter((m) => {
    if (filter === 'saved' && !pins.has(m.key)) return false;
    if (filter === 'files' && !m.file) return false;
    if (filter === 'decisions' && !m.decision) return false;
    if (filter === 'mentions' && !m.mentioned) return false;
    return (
      !needle ||
      m.text.toLowerCase().includes(needle) ||
      m.filename?.toLowerCase().includes(needle) ||
      m.author.toLowerCase().includes(needle) ||
      m.topic?.toLowerCase().includes(needle)
    );
  });
}

export type HistoryQuery = Pick<MapPlace, 'day' | 'filter' | 'offset' | 'query' | 'pins'> & {
  newest: number;
  span: number;
  whole: boolean;
  limit: number;
};

/** Send only the requested page of chapters back across the worker boundary. */
export function queryHistory(rows: readonly RoomMapEntry[], q: HistoryQuery) {
  const filtered = filterHistory(rows, q.filter, q.query, q.pins);
  const days = daysFor(filtered, q.newest, q.offset, q.span);
  const period = q.whole ? filtered : inWindow(filtered, q.day ?? days[0].at, q.day ?? days[days.length - 1].at);
  const grouped = q.filter === 'all' && !q.query.trim() ? chapters(period) : undefined;
  const groups = grouped ? grouped.slice(0, q.limit) : period.slice(-q.limit).reverse().map(singleChapter);
  return { days, count: period.length, groups, more: (grouped ?? period).length > q.limit };
}

export interface HistoryRequest {
  type: 'history';
  id: number;
  rows?: readonly RoomMapEntry[];
  query: HistoryQuery;
}
export interface HistoryResult {
  id: number;
  page: ReturnType<typeof queryHistory>;
}
