/** The hosting daemon's process table: answers from one background read, never a stale one, and a miss is looked up. */
import { expect, test } from 'bun:test';
import { createProcessTable, parseProcessRows, PROCESS_TABLE_TIMING, type ProcessRow } from './process-table';
import { pickSessionProcess } from './session-process';

const rows = (entries: [number, string, string][]) => new Map<number, ProcessRow>(entries.map(([pid, command, started]) => [pid, { command, started }]));

test('PowerShell\'s JSON becomes rows by pid, one object or many, with what isn\'t a process left out', () => {
  expect(parseProcessRows('{"p":4,"s":"","c":null}')).toEqual(rows([[4, '', '']]));
  const many = parseProcessRows(JSON.stringify([
    { p: 100, s: '2026-12-17T11:01:00.0000000Z', c: '  C:\\bun.exe --no-env-file C:\\meshrooms.js run --room x  ' },
    { p: 'x', s: '', c: 'not a pid' }, { p: -1, s: '', c: 'negative' }, null,
  ]));
  expect(many).toEqual(rows([[100, 'C:\\bun.exe --no-env-file C:\\meshrooms.js run --room x', '2026-12-17T11:01:00.0000000Z']]));
  expect(parseProcessRows('')).toEqual(new Map());
});

test('answers come from the table once it is read, misses and an old table are looked up, and it is read again in the background', async () => {
  let clock = 1_000, reads = 0, lookups = 0;
  const tables = [rows([[10, 'bun run --room a', 't10']]), rows([[10, 'bun run --room a', 't10'], [11, 'bun watch-run --room a', 't11']])];
  const table = createProcessTable({ now: () => clock, refreshMs: 10_000, maxAgeMs: 60_000, read: async () => tables[Math.min(reads++, tables.length - 1)] });
  const lookup = (pid: number) => { lookups++; return `looked up ${pid}`; };
  // Before a first read: looked up (and a read starts).
  expect(table.commandLine(10, lookup)).toBe('looked up 10');
  await table.refresh();
  expect(table.commandLine(10, lookup)).toBe('bun run --room a');
  expect(lookups).toBe(1);
  // A pid the table doesn't list (it started after the read): looked up, as before.
  expect(table.commandLine(11, lookup)).toBe('looked up 11');
  // Older than refreshMs: still answered, and read again meanwhile.
  clock += 15_000;
  expect(table.commandLine(10, lookup)).toBe('bun run --room a');
  await table.refresh();
  expect(table.commandLine(11, lookup)).toBe('bun watch-run --room a');
  // Older than maxAgeMs (nothing asked for a while): never answered from it.
  clock += 61_000;
  expect(table.commandLine(10, lookup)).toBe('looked up 10');
});

test('processInfo from the table carries the start time, and a process listed without a command line is no process to look into', async () => {
  const table = createProcessTable({ read: async () => rows([[20, 'bun meshrooms.js listen --room r', '2026-12-17T10:00:00.0000000Z'], [4, '', '']]) });
  await table.refresh();
  const lookup = () => ({ command: 'from lookup' });
  expect(table.processInfo(20, lookup)).toEqual({ command: 'bun meshrooms.js listen --room r', started: '2026-12-17T10:00:00.0000000Z' });
  expect(table.processInfo(4, lookup)).toBeUndefined();
  expect(table.processInfo(21, lookup)).toEqual({ command: 'from lookup' });
});

test('a read that fails leaves lookups as they were, is logged once per spell, and is tried again later', async () => {
  let clock = 0, fail = true, reads = 0;
  const logs: string[] = [];
  const table = createProcessTable({ now: () => clock, refreshMs: 10_000, log: line => logs.push(line),
    read: async () => { reads++; if (fail) throw new Error('Access denied'); return rows([[30, 'bun daemon run', 't']]); } });
  await table.refresh();
  expect(table.commandLine(30, () => 'looked up')).toBe('looked up');
  await table.refresh();
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('Access denied');
  // Not tried again on every look, only once refreshMs has passed since the failure.
  const before = reads;
  table.commandLine(30, () => '');
  expect(reads).toBe(before);
  clock += 10_000; fail = false;
  table.commandLine(30, () => '');
  await table.refresh();
  expect(table.commandLine(30, () => 'looked up')).toBe('bun daemon run');
});

test('one read at a time: lookups while a read is under way share it', async () => {
  let reads = 0, finish!: () => void;
  const table = createProcessTable({ read: () => { reads++; return new Promise(done => { finish = () => done(rows([])); }); } });
  const first = table.refresh(), second = table.refresh();
  table.commandLine(1, () => '');
  expect(reads).toBe(1);
  finish();
  await Promise.all([first, second]);
});

test.if(process.platform === 'win32')('Windows: the real read lists this process, with the start time and command line one lookup gives', async () => {
  const { inspectProcess } = await import('./agent-watch');
  const table = createProcessTable();
  await table.refresh();
  const mine = table.row(process.pid);
  expect(mine?.command).toBeTruthy();
  const looked = inspectProcess(process.pid);
  expect(mine).toEqual({ command: looked!.command!, started: looked!.started!, ppid: process.ppid, name: expect.stringMatching(/^bun/i) });
}, 120_000);

test('fresh waits for a read that began after it was asked, not one already under way', async () => {
  let reads = 0, clock = 0;
  const pending: (() => void)[] = [];
  const table = createProcessTable({ now: () => clock, read: () => { const n = ++reads; return new Promise(done => { pending.push(() => done(rows([[1, `read ${n}`, 't']]))); }); } });
  // A read under way, begun before the question.
  const first = table.refresh();
  let settled = false;
  const fresh = table.fresh().then(() => { settled = true; });
  pending.shift()!();
  await first;
  await Bun.sleep(0);
  // The read begun earlier ended: fresh still waits, for the one it started after it.
  expect(settled).toBe(false);
  expect(reads).toBe(2);
  pending.shift()!();
  await fresh;
  expect(table.commandLine(1, () => 'looked up')).toBe('read 2');
});

test('each synchronous look at a process is timed for whoever observes them, and nobody once removed', async () => {
  const { lookupRun, observeLookups } = await import('./agent-watch');
  const seen: number[] = [];
  observeLookups(ms => seen.push(ms));
  try { lookupRun(process.execPath, ['-e', ''], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  finally { observeLookups(undefined); }
  expect(seen).toHaveLength(1);
  expect(seen[0]).toBeGreaterThan(0);
  lookupRun(process.execPath, ['-e', ''], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  expect(seen).toHaveLength(1);
  // A look that fails is timed too.
  observeLookups(ms => seen.push(ms));
  try { expect(() => lookupRun(process.execPath, ['-e', 'process.exit(3)'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).toThrow(); }
  finally { observeLookups(undefined); }
  expect(seen).toHaveLength(2);
});

test('a pid the table does not list yet is asked for later, once: after a read that still does not list it, it is looked up', async () => {
  let clock = 0, listed: [number, string, string][] = [[1, 'one', 't']];
  const table = createProcessTable({ now: () => clock, read: async () => rows(listed) });
  // No table yet: looked up.
  expect(table.rowOrLater(7)).toBeUndefined();
  await table.refresh();
  expect(table.rowOrLater(1)).toMatchObject({ command: 'one' });
  // Not listed by the read: later, and later again until a read begins after that answer.
  expect(table.rowOrLater(7)).toBe('later');
  clock += 1_000;
  expect(table.rowOrLater(7)).toBe('later');
  // A read since lists it: its row. (Being put off began a read; a fresh one, begun after the change, lists it.)
  listed = [[1, 'one', 't'], [7, 'seven', 't']];
  await table.fresh();
  expect(table.rowOrLater(7)).toMatchObject({ command: 'seven' });
  // One a read since still doesn't list: looked up, not put off for good.
  expect(table.rowOrLater(9)).toBe('later');
  clock += 1_000;
  await table.fresh();
  expect(table.rowOrLater(9)).toBeUndefined();
  // A table too old to trust (nobody asked it for a while): read again, and the answer waits for that read.
  clock += PROCESS_TABLE_TIMING.maxAgeMs;
  expect(table.rowOrLater(11)).toBe('later');
  // One that can't be read: looked up.
  const failing = createProcessTable({ now: () => clock, read: async () => { throw new Error('no'); }, log: () => {} });
  await failing.refresh();
  expect(failing.rowOrLater(11)).toBeUndefined();
});

test('a table kept warm reads again on its own, until stopped', async () => {
  let reads = 0;
  const table = createProcessTable({ keepWarmMs: 20, read: async () => { reads++; return rows([]); } });
  await Bun.sleep(110);
  table.stop();
  const after = reads;
  expect(after).toBeGreaterThanOrEqual(3);
  await Bun.sleep(80);
  expect(reads).toBe(after);
});

test('the table carries each process\'s parent and name, so a served listen\'s session is found without a lookup that holds the daemon', async () => {
  const at = (minutesAgo: number) => new Date(Date.UTC(2026, 11, 19, 12, 0) - minutesAgo * 60_000).toISOString();
  const json = JSON.stringify([
    { p: 300, q: 200, n: 'bun.exe', s: at(0), c: 'bun meshrooms.js listen --room r --until-addressed' },
    { p: 200, q: 100, n: 'pwsh.exe', s: at(0), c: 'pwsh -c ...' },
    { p: 100, q: 50, n: 'claude.exe', s: at(90), c: 'claude' },
    { p: 50, q: 1, n: 'Code.exe', s: at(600), c: 'Code' },
    { p: 7, s: at(1), c: 'no parent listed' },
  ]);
  const parsed = parseProcessRows(json);
  expect(parsed.get(300)).toMatchObject({ ppid: 200, name: 'bun.exe' });
  expect(parsed.get(7)).not.toHaveProperty('ppid');
  let clock = 0;
  const table = createProcessTable({ now: () => clock, maxAgeMs: 60_000, read: async () => parsed });
  expect(table.startedRows()).toBeUndefined();
  await table.refresh();
  const started = table.startedRows()!;
  expect(started.map(row => row.pid).sort((a, b) => a - b)).toEqual([50, 100, 200, 300]);
  expect(pickSessionProcess(started, 300)).toEqual({ pid: 100, name: 'claude.exe' });
  // Never from a table too old to trust.
  clock += 60_000;
  expect(table.startedRows()).toBeUndefined();
});

test('its own row is answered at any age, so a table that can no longer be read never has the daemon look itself up', async () => {
  let clock = 0, fail = false;
  const table = createProcessTable({ now: () => clock, refreshMs: 10_000, maxAgeMs: 60_000, self: 7,
    read: async () => { if (fail) throw new Error('timed out'); return rows([[7, 'bun meshrooms.js daemon run', '2026-12-20T02:52:46.0000000Z'], [30, 'bun meshrooms.js listen', 't']]); } });
  expect(table.current()).toBe(false);
  await table.refresh();
  expect(table.current()).toBe(true);
  // The machine is too busy to answer a read in time: the table grows old and stops answering for others.
  fail = true; clock += 120_000;
  await table.refresh();
  expect(table.current()).toBe(false);
  expect(table.commandLine(30, () => 'looked up')).toBe('looked up');
  // Its own process can't have been replaced while it runs: no lookup.
  expect(table.commandLine(7, () => { throw new Error('looked itself up'); })).toBe('bun meshrooms.js daemon run');
  expect(table.processInfo(7, () => { throw new Error('looked itself up'); })).toEqual({ command: 'bun meshrooms.js daemon run', started: '2026-12-20T02:52:46.0000000Z' });
});
