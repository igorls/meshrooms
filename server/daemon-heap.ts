/**
 * What the daemon's memory holds, for finding what grows in it. A daemon that hosts every room's runner holds every
 * room's objects, so a leak in any room shows here, and the memory ceiling (daemon-lifecycle.ts memoryCeiling) only
 * restarts it once it is too late to see what grew. So:
 *
 * - every HEAP_LOG_MS the daemon logs one line (heapLine), after a full collection so it counts what lives: its resident
 *   memory, the JavaScript heap and the memory its objects hold outside it, the kinds of objects there are most of, and
 *   the kinds that grew most since the line before;
 * - `daemon heap` asks the running daemon, with HEAP_REQUEST in its folder, for the same count at once, every kind in
 *   it (`heap-<id>.json`), and with --snapshot for a heap snapshot as well (`heap-<id>.heapsnapshot`, the V8 format
 *   DevTools opens). Every room waits for the collection, and longer for a snapshot of a large heap.
 *
 * The counts come from JavaScriptCore (bun:jsc heapStats), which counts the heap's objects by kind in one walk.
 */
import { lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from './browser-agent';

/** How often the daemon logs its memory. */
export const HEAP_LOG_MS = 15 * 60_000;
/** What `daemon heap` writes in the daemon's folder to ask it for a full count (and a snapshot). */
export const HEAP_REQUEST = 'heap-request.json';

/** What heapStats (bun:jsc) gives that this reads. */
export type HeapStats = { heapSize: number; heapCapacity: number; extraMemorySize: number; objectCount: number; objectTypeCounts: Record<string, number> };
export type HeapReport = {
  at: number; pid: number; rooms?: number;
  /** Resident memory, and what process.memoryUsage says of the heap and of buffers. */
  rss: number; heapUsed: number; external: number; arrayBuffers: number;
  /** The JavaScript heap's size and capacity, the memory its objects hold outside it, and its object count. */
  jsHeap: number; jsCapacity: number; outside: number; objects: number;
  /** How long the full collection before it and the count took (every room waits for both). */
  gcMs: number; tookMs: number;
  types: Record<string, number>;
};

export function heapReport(input: { stats: HeapStats; usage: NodeJS.MemoryUsage; at: number; pid: number; gcMs: number; tookMs: number; rooms?: number }): HeapReport {
  const { stats, usage } = input;
  return {
    at: input.at, pid: input.pid, ...(input.rooms !== undefined ? { rooms: input.rooms } : {}),
    rss: usage.rss, heapUsed: usage.heapUsed, external: usage.external, arrayBuffers: usage.arrayBuffers,
    jsHeap: stats.heapSize, jsCapacity: stats.heapCapacity, outside: stats.extraMemorySize, objects: stats.objectCount,
    gcMs: Math.round(input.gcMs), tookMs: Math.round(input.tookMs), types: { ...stats.objectTypeCounts },
  };
}

const MiB = (bytes: number) => Math.round(bytes / 1024 / 1024);
const count = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${Math.round(n / 1e3)} k` : String(n);
const signed = (n: number, format: (n: number) => string) => `${n < 0 ? '-' : '+'}${format(Math.abs(n))}`;

/**
 * One log line: `memory: rss 812 MiB (+40 MiB in 15 min), JS heap 310 MiB in 2.1 M objects, outside it 120 MiB; most:
 * Object 600 k, …; grew most: Array +12 k, …`. Without a report before it, no growth is given.
 */
export function heapLine(report: HeapReport, previous?: HeapReport, top = 6): string {
  const since = previous ? Math.round((report.at - previous.at) / 60_000) : 0;
  const rss = `rss ${MiB(report.rss)} MiB${previous ? ` (${signed(report.rss - previous.rss, n => `${MiB(n)} MiB`)} in ${since} min)` : ''}`;
  const most = Object.entries(report.types).sort((a, b) => b[1] - a[1]).slice(0, top).map(([type, n]) => `${type} ${count(n)}`).join(', ');
  let line = `memory: ${rss}, JS heap ${MiB(report.jsHeap)} MiB in ${count(report.objects)} objects, outside it ${MiB(report.outside)} MiB`
    + `${report.rooms !== undefined ? ` for ${report.rooms} hosted room(s)` : ''}; most: ${most}`;
  if (previous) {
    const grew = Object.entries(report.types).map(([type, n]) => [type, n - (previous.types[type] ?? 0)] as const)
      .filter(([, delta]) => delta > 0).sort((a, b) => b[1] - a[1]).slice(0, top);
    line += `; grew most: ${grew.length ? grew.map(([type, delta]) => `${type} ${signed(delta, count)}`).join(', ') : 'nothing'}`;
  }
  return `${line} (collected in ${report.gcMs} ms, counted in ${report.tookMs} ms)`;
}

/** A request `daemon heap` left: its id, and whether it wants a snapshot. Taken (removed) as it is read. */
export function takeHeapRequest(dir: string): { id: string; snapshot: boolean } | undefined {
  const file = join(dir, HEAP_REQUEST);
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
  try { unlinkSync(file); } catch { /* Taken by now. */ }
  try {
    const value = JSON.parse(text) as { id?: unknown; snapshot?: unknown };
    return typeof value.id === 'string' && /^[\w-]{1,64}$/.test(value.id) ? { id: value.id, snapshot: value.snapshot === true } : undefined;
  } catch { return undefined; }
}

/** Where the daemon puts its answer to request `id`: the report, and the snapshot when one was asked for. */
export const heapAnswerFile = (dir: string, id: string) => join(dir, `heap-${id}.json`);
export const heapSnapshotFile = (dir: string, id: string) => join(dir, `heap-${id}.heapsnapshot`);

/** Asks the daemon in `dir` for a full count (and a snapshot); returns the request's id. Atomic + 0o600 so readers never see a torn file. */
export function requestHeap(dir: string, snapshot: boolean, id: string = crypto.randomUUID()) {
  replaceFile(join(dir, HEAP_REQUEST), JSON.stringify({ id, snapshot, at: Date.now() }));
  return id;
}

/** Writes the daemon's heap report answer atomically with 0o600 permissions. */
export function writeHeapAnswer(dir: string, id: string, answer: Record<string, unknown>) {
  replaceFile(heapAnswerFile(dir, id), JSON.stringify(answer));
}

/** Writes a V8 heap snapshot atomically with 0o600 permissions (snapshots contain in-memory keys and room messages). */
export function writeHeapSnapshot(dir: string, id: string, snapshot: string | Uint8Array) {
  replaceFile(heapSnapshotFile(dir, id), snapshot);
}

const HEAP_ARTIFACT = /^heap-[\w-]{1,64}\.(json|heapsnapshot)$/;
/**
 * Prunes old heap reports and sensitive `.heapsnapshot` dumps from `dir`, deleting anything older than `maxAgeMs` and
 * keeping at most `keepSnapshots` snapshots and `keepReports` JSON reports (newest first). Never follows symlinks.
 */
export function pruneHeapArtifacts(
  dir: string,
  options: { keepSnapshots?: number; keepReports?: number; maxAgeMs?: number; now?: number } = {},
): number {
  const keepSnapshots = Math.max(0, options.keepSnapshots ?? 3);
  const keepReports = Math.max(0, options.keepReports ?? 10);
  const maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60_000;
  const now = options.now ?? Date.now();
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  const snapshots: { file: string; mtimeMs: number }[] = [];
  const reports: { file: string; mtimeMs: number }[] = [];
  let removed = 0;
  for (const name of names) {
    const match = HEAP_ARTIFACT.exec(name);
    if (!match) continue;
    const file = join(dir, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs >= maxAgeMs) { rmSync(file, { force: true }); removed++; continue; }
      (match[1] === 'heapsnapshot' ? snapshots : reports).push({ file, mtimeMs: stat.mtimeMs });
    } catch { /* Gone or unreadable. */ }
  }
  const trim = (list: { file: string; mtimeMs: number }[], keep: number) => {
    list.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of list.slice(keep)) {
      try { rmSync(item.file, { force: true }); removed++; } catch { /* Best effort. */ }
    }
  };
  trim(snapshots, keepSnapshots);
  trim(reports, keepReports);
  return removed;
}
