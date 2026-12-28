/**
 * Shared test harness for bridge-watch*.test.ts: room fixture, fake clock/harness/watchDeps helpers,
 * wake environment helper, and fake subprocess harness builder.
 */
import type { Floor } from '../../src/collab';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskBody } from '../../src/browser/board';
import { openDecision } from '../../src/browser/decisions';
import { BrowserAgent, listenRemembering, peekWork } from '../browser-agent';
import { answeredItems } from '../agent-cli';
import { emptyState, type WatchConfig, type WatchDeps, type WatchState } from '../agent-watch';

export const alex = crypto.randomUUID(), wren = crypto.randomUUID(), other = crypto.randomUUID(), deviceId = 'a'.repeat(64);
export const roster = (memberId: string) => ({ memberId, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' as const },
  { id: wren, name: 'Wren', role: 'agent' as const, operatorId: alex }, { id: other, name: 'Otto', role: 'agent' as const, operatorId: alex }], devices: [] });

export const watchDirs: string[] = [];
// Windows refuses to remove a folder a process still uses (its working directory, an open file) for a moment after it
// exits: retry rather than fail the test that just passed.
export const cleanupWatchDirs = () => {
  for (const dir of watchDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
};
export const tempHome = () => { const home = mkdtempSync(join(tmpdir(), 'mr-bridge-watch-')); watchDirs.push(home); return home; };

/** A room folder as the runner leaves it, for the agent Wren. */
export function room(home = tempHome(), roomId: string = crypto.randomUUID(), floor: Floor = 'humans-first') {
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(roster(wren)));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  const append = (file: string, packet: object) => {
    const ops = JSON.parse((() => { try { return readFileSync(join(agent.dir, file), 'utf8'); } catch { return '[]'; } })());
    writeFileSync(join(agent.dir, file), JSON.stringify([...ops, { ...packet, seq: ops.length + 1 }]));
  };
  return {
    agent, roomId, home,
    say(text: string, memberId = alex, replyTo?: string) {
      const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId, text, at: Date.now(), ...(replyTo ? { replyTo } : {}) };
      writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
      return body.id;
    },
    assign(title: string) { append('tasks.json', { body: taskBody({ roomId, deviceId, memberId: alex, change: { title, assigneeId: wren } }), signature: '' }); },
    ask(question: string, memberId = alex) { append('decisions.json', { body: openDecision({ roomId, deviceId, memberId, question, options: ['A', 'B'], askAgents: true }), signature: '' }); },
    cursor: () => { try { return readFileSync(join(agent.dir, 'live', 'listen-cursor.json'), 'utf8'); } catch { return ''; } },
  };
}
export type Room = ReturnType<typeof room>;
export type Listened = { state: string; addressed: string[]; tasks: { id: string }[]; decisions?: { asked: unknown[]; resolved: unknown[]; withdrawn?: unknown[] } };
export const listenWork = (l: Listened) => l.state !== 'timeout' && (l.addressed.length > 0 || l.tasks.length > 0 || !!l.decisions?.asked.length || !!l.decisions?.resolved.length || !!l.decisions?.withdrawn?.length);

/** A fake clock and a harness that does what the prompt asks: listen, then reply to what addressed it. */
export function harness(r: Room, behave: { reads?: boolean | (() => boolean); replies?: boolean; exitCode?: () => number; during?: () => void } = {}) {
  const runs: { at: number; addressed: string[] }[] = [];
  let busy = 0, overlapped = false;
  const run = async (onStart: (pid: number) => void) => {
    onStart(4242);
    busy++; if (busy > 1) overlapped = true;
    await Promise.resolve();
    let addressed: string[] = [];
    const reads = typeof behave.reads === 'function' ? behave.reads() : behave.reads !== false;
    const exitCode = behave.exitCode?.() ?? 0;
    if (reads) {
      const listened = await listenRemembering(r.agent, 0.05) as Listened;
      addressed = listened.addressed ?? []; // A timeout lists nothing.
      if (behave.replies !== false && exitCode === 0) for (const id of addressed) r.say('On it.', wren, id);
    }
    behave.during?.();
    runs.push({ at: clock.now, addressed });
    busy--;
    return { exitCode };
  };
  const clock = { now: 1_000_000 };
  return { runs, run, clock, overlapped: () => overlapped };
}

/** One agent's wakes across its rooms, shared by the loops of a test. */
export const ledger = () => { const at: number[] = []; return { recent: (now: number) => at.filter(t => t > now - 3_600_000).length, add: (t: number) => { at.push(t); } }; };

export function deps(r: Room, h: ReturnType<typeof harness>, options: { until: () => boolean; state?: { value: WatchState }; runAlive?: (pid: number) => boolean; logs?: string[];
  killed?: number[]; agentWakes?: ReturnType<typeof ledger>; claim?: () => boolean }): WatchDeps {
  const state = options.state ?? { value: emptyState() };
  return {
    now: () => h.clock.now,
    sleep: async ms => { h.clock.now += ms; await Promise.resolve(); },
    peek: () => peekWork(r.agent),
    cursor: r.cursor,
    restoreCursor: saved => r.agent.saveListenCursor(JSON.parse(saved)),
    ownActions: () => r.agent.messages().filter(m => m.packet.body.memberId === wren).length,
    answered: (items, since) => answeredItems(r.agent, items, since),
    activity: { idle: () => r.agent.recordActivity('idle', undefined, h.clock.now), working: on => r.agent.recordActivity('working', on, h.clock.now),
      touch: () => r.agent.touchActivity(h.clock.now), setNote: text => r.agent.noteActivity(text, h.clock.now), currentNote: () => r.agent.activity()?.note },
    run: h.run,
    ensureRunner: async () => {},
    runAlive: run => options.runAlive?.(run.pid) ?? false,
    killRun: run => { options.killed?.push(run.pid); },
    agentWakes: options.agentWakes ?? ledger(),
    claimSession: () => options.claim && !options.claim() ? { wait: 'running' } : { started: () => {}, release: () => {} },
    log: line => options.logs?.push(line),
    readState: () => structuredClone(state.value),
    writeState: next => { state.value = structuredClone(next); },
    stopped: options.until,
  };
}

export const config = (max = 20, all = 30): Pick<WatchConfig, 'maxWakesPerHour' | 'maxAgentWakesPerHour' | 'harness'> => ({ maxWakesPerHour: max, maxAgentWakesPerHour: all, harness: 'exec' });
/** Stops a loop once `seconds` of fake time passed. */
export const after = (h: ReturnType<typeof harness>, seconds: number) => { const end = h.clock.now + seconds * 1000; return () => h.clock.now >= end; };
export async function listened(r: Room) { r.say('Morning, everyone'); await listenRemembering(r.agent, 0.05); }
export const replies = (r: Room, to: string) => r.agent.messages().filter(m => m.packet.body.memberId === wren && m.packet.body.replyTo === to).length;

/** Runs `work` with wake variables set, as the watcher sets them for a harness. */
export async function inWake<T>(roomId: string, dir: string | undefined, work: () => Promise<T> | T) {
  const saved = { room: process.env.MESHROOMS_WAKE_ROOM, dir: process.env.MESHROOMS_WAKE_DIR };
  process.env.MESHROOMS_WAKE_ROOM = roomId;
  if (dir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = dir;
  try { return await work(); } finally {
    if (saved.room === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = saved.room;
    if (saved.dir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = saved.dir;
  }
}

/**
 * A fake `hermes`: a small Bun script run by this Bun, so it behaves the same on Windows, macOS and Linux (a shell
 * script with a shebang doesn't run on Windows). Output goes through writeSync, so nothing is lost on exit.
 */
export function fakeHarness(dir: string, body: string) {
  const script = join(dir, 'hermes.mjs');
  writeFileSync(script, `import { writeSync } from 'node:fs';\nconst out = text => writeSync(1, text + '\\n'), err = text => writeSync(2, text + '\\n');\n${body}\n`);
  return { file: process.execPath, args: [script] };
}
