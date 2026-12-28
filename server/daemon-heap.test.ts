/** The daemon's memory report: its log line, and the request `daemon heap` leaves for it. */
import { afterEach, expect, test } from 'bun:test';
import { heapStats } from 'bun:jsc';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HEAP_REQUEST, heapAnswerFile, heapLine, heapReport, heapSnapshotFile, pruneHeapArtifacts, requestHeap, takeHeapRequest, writeHeapAnswer, writeHeapSnapshot, type HeapStats } from './daemon-heap';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mr-daemon-heap-')); dirs.push(dir); return dir; };

const MiB = 1024 * 1024;
const usage = (rss: number) => ({ rss: rss * MiB, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 });
const stats = (types: Record<string, number>, heap = 100): HeapStats => ({ heapSize: heap * MiB, heapCapacity: 2 * heap * MiB, extraMemorySize: 20 * MiB,
  objectCount: Object.values(types).reduce((a, b) => a + b, 0), objectTypeCounts: types });

test('the line gives memory and the kinds there are most of, and from the second on what grew', () => {
  const first = heapReport({ stats: stats({ Object: 600_000, Array: 40_000, Function: 9_000 }), usage: usage(800), at: 0, pid: 1, gcMs: 210.6, tookMs: 12.4, rooms: 3 });
  expect(heapLine(first, undefined, 2)).toBe('memory: rss 800 MiB, JS heap 100 MiB in 649 k objects, outside it 20 MiB for 3 hosted room(s); most: Object 600 k, Array 40 k (collected in 211 ms, counted in 12 ms)');
  const second = heapReport({ stats: stats({ Object: 610_000, Array: 1_540_000, Function: 9_000, Map: 12 }, 140), usage: usage(860), at: 15 * 60_000, pid: 1, gcMs: 300, tookMs: 20 });
  expect(heapLine(second, first, 3)).toBe('memory: rss 860 MiB (+60 MiB in 15 min), JS heap 140 MiB in 2.2 M objects, outside it 20 MiB; '
    + 'most: Array 1.5 M, Object 610 k, Function 9 k; grew most: Array +1.5 M, Object +10 k, Map +12 (collected in 300 ms, counted in 20 ms)');
  // Nothing grew, and memory went down.
  const third = heapReport({ stats: stats({ Object: 5 }), usage: usage(700), at: 30 * 60_000, pid: 1, gcMs: 5, tookMs: 1 });
  expect(heapLine(third, second, 1)).toBe('memory: rss 700 MiB (-160 MiB in 15 min), JS heap 100 MiB in 5 objects, outside it 20 MiB; most: Object 5; grew most: nothing (collected in 5 ms, counted in 1 ms)');
});

test('a report is built from what this process holds', () => {
  const report = heapReport({ stats: heapStats(), usage: process.memoryUsage(), at: Date.now(), pid: process.pid, gcMs: 0, tookMs: 1 });
  expect(report.objects).toBeGreaterThan(0);
  expect(report.types.Object).toBeGreaterThan(0);
  expect(report.rss).toBeGreaterThan(report.jsHeap / 2);
});

test('a request is taken once, and one that is not a request is dropped', () => {
  const dir = tempDir();
  expect(takeHeapRequest(dir)).toBeUndefined();
  const id = requestHeap(dir, true);
  expect(takeHeapRequest(dir)).toEqual({ id, snapshot: true });
  expect(existsSync(join(dir, HEAP_REQUEST))).toBe(false);
  expect(takeHeapRequest(dir)).toBeUndefined();
  requestHeap(dir, false, 'plain');
  expect(takeHeapRequest(dir)).toEqual({ id: 'plain', snapshot: false });
  // An id that could name another file, or no JSON at all: dropped, and the file goes.
  writeFileSync(join(dir, HEAP_REQUEST), JSON.stringify({ id: '../../x', snapshot: true }));
  expect(takeHeapRequest(dir)).toBeUndefined();
  writeFileSync(join(dir, HEAP_REQUEST), 'heap please');
  expect(takeHeapRequest(dir)).toBeUndefined();
  expect(existsSync(join(dir, HEAP_REQUEST))).toBe(false);
});

test('heap requests, answers, and snapshots are written atomically with 0600 perms and old artifacts are pruned', () => {
  const dir = tempDir();
  const id = requestHeap(dir, true, 'snap-1');
  if (process.platform !== 'win32') expect(statSync(join(dir, HEAP_REQUEST)).mode & 0o777).toBe(0o600);
  expect(takeHeapRequest(dir)).toEqual({ id, snapshot: true });
  writeHeapSnapshot(dir, id, '{"snapshot":{}}');
  writeHeapAnswer(dir, id, { pid: 1, snapshot: heapSnapshotFile(dir, id) });
  if (process.platform !== 'win32') {
    expect(statSync(heapSnapshotFile(dir, id)).mode & 0o777).toBe(0o600);
    expect(statSync(heapAnswerFile(dir, id)).mode & 0o777).toBe(0o600);
  }
  expect(readFileSync(heapSnapshotFile(dir, id), 'utf8')).toBe('{"snapshot":{}}');
  expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);

  // Create 5 snapshots with distinct mtimes; pruneHeapArtifacts keeps only the newest 3 and removes expired ones.
  const now = Date.now();
  for (let i = 1; i <= 5; i++) {
    const snap = heapSnapshotFile(dir, `s${i}`);
    writeHeapSnapshot(dir, `s${i}`, `snap-${i}`);
    const sec = (now - (6 - i) * 60_000) / 1000;
    utimesSync(snap, sec, sec);
  }
  const expired = heapSnapshotFile(dir, 'ancient');
  writeHeapSnapshot(dir, 'ancient', 'old');
  utimesSync(expired, (now - 48 * 60 * 60_000) / 1000, (now - 48 * 60 * 60_000) / 1000);
  // Keep snap-1 older than s3..s5 so s3, s4, s5 remain.
  utimesSync(heapSnapshotFile(dir, id), (now - 10 * 60_000) / 1000, (now - 10 * 60_000) / 1000);
  const removed = pruneHeapArtifacts(dir, { keepSnapshots: 3, keepReports: 10, maxAgeMs: 24 * 60 * 60_000, now });
  expect(removed).toBe(4);
  expect(readdirSync(dir).filter(n => n.endsWith('.heapsnapshot')).sort()).toEqual(['heap-s3.heapsnapshot', 'heap-s4.heapsnapshot', 'heap-s5.heapsnapshot']);
});
