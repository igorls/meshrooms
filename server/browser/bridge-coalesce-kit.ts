/**
 * Shared test harness for bridge-coalesce*.test.ts: a fake clock every loop shares, the fake Bun harness script,
 * and room/watcher factories exercising the real wake path (watchLoop + sessionLedger + wakePrompt + runProgram).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answeredItems, wakePrompt } from '../agent-cli';
import {
  WATCH_TIMING, emptyState, harnessInvocation, readHarnessOutput, replyKey, runProgram, sessionKey, sessionLedger, writeFresh,
  type RunOutcome, type WatchConfig, type WatchDeps, type WatchState,
} from '../agent-watch';
import { BrowserAgent, peekWork } from '../browser-agent';
import { processRuns } from './fake-runner';

export const coalesceDirs: string[] = [];
export const cleanupCoalesceDirs = () => {
  for (const dir of coalesceDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
};
export const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-coalesce-')); coalesceDirs.push(dir); return dir; };
export const alex = crypto.randomUUID(), wren = crypto.randomUUID(), deviceId = 'a'.repeat(64);

/** The fake harness: what a woken agent does, driven by its room's control file. */
export const FAKE = `const fs = require('fs'), path = require('path');
const [promptFile] = process.argv.slice(2);
const startedAt = Date.now();
const control = JSON.parse(fs.readFileSync(process.env.FAKE_CONTROL, 'utf8'));
const pause = ms => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
if (control.startedFile) fs.writeFileSync(control.startedFile, String(startedAt));
const log = entry => fs.appendFileSync(path.join(control.shared, 'deliveries.jsonl'), JSON.stringify({ room: process.env.MESHROOMS_WAKE_ROOM, ...entry }) + '\\n');
if (control.lease && fs.existsSync(control.lease)) { log({ refused: true }); process.stderr.write('SESSION_NOT_OWNED\\n'); process.exit(1); }
if (control.registry && fs.existsSync(control.registry)) { log({ broken: true }); process.stderr.write('ActiveSessionRegistryError: the active session registry is unreadable\\n'); process.exit(1); }
const busy = path.join(control.shared, 'busy');
let overlap = false;
try { fs.writeFileSync(busy, process.env.MESHROOMS_WAKE_ROOM, { flag: 'wx' }); } catch { overlap = true; }
const prompt = fs.readFileSync(promptFile, 'utf8');
const replies = [...prompt.matchAll(/([0-9a-f-]{36}) -> ([0-9a-f-]{36})/g)].map(m => ({ message: m[1], id: m[2] }));
const skip = /Already answered.*?skip unless someone asked again: (.*)\\./.exec(prompt)?.[1]?.split(', ') ?? [];
const file = path.join(control.roomDir, 'messages.json');
const messages = () => JSON.parse(fs.readFileSync(file, 'utf8'));
// listen: everything so far is read (unless this harness never gets that far).
const all = messages();
if (!control.noListen) fs.writeFileSync(path.join(control.roomDir, 'live', 'listen-cursor.json'), JSON.stringify({ after: all.at(-1).packet.body.id, boardAfter: 0, decisionsAfter: 0 }));
const add = (id, text, memberId, replyTo) => {
  const now = messages();
  if (now.some(m => m.packet.body.id === id)) return false;
  now.push({ packet: { body: { kind: 'message', roomId: control.roomId, id, deviceId: '${deviceId}', memberId, text, at: Date.now(), ...(replyTo ? { replyTo } : {}) }, signature: '' }, targets: [], receipts: [] });
  fs.writeFileSync(file, JSON.stringify(now));
  return true;
};
const replied = [];
for (const [i, r] of replies.filter(r => !skip.includes(r.message)).entries()) {
  if (control.noReply || control.noListen || (control.partial && i > 0)) break;
  if (add(r.id, 'On it.', control.agent, r.message)) replied.push(r.message);
}
// A retry that re-sends an answered reply with its fixed id changes nothing (the id is the message's id in the room).
const resent = [];
for (const id of control.resend ?? []) { const again = replies.find(r => r.message === id); if (again) { resent.push(id); add(again.id, 'On it.', control.agent, id); } }
// More mentions arrive while it runs: "during" in its first wake only, "flood" in every one.
const once = path.join(control.shared, 'during-' + control.roomId);
const arriving = (control.flood ?? 0) + (control.during && !fs.existsSync(once) ? control.during : 0);
if (control.during) fs.writeFileSync(once, '1');
for (let i = 0; i < arriving; i++) add(crypto.randomUUID(), '@Wren and another thing', control.human);
if (control.waitFile) {
  const deadline = Date.now() + (control.waitMaxMs ?? 15000);
  while (!fs.existsSync(control.waitFile) && Date.now() < deadline) pause(20);
}
if (control.sleepMs) pause(control.sleepMs);
log({ replied, skip, overlap, resent, offered: replies.map(r => r.message), startedAt, endedAt: Date.now() });
if (!overlap) fs.unlinkSync(busy);
process.exit(control.exitCode ?? 0);
`;

/** A room folder as the runner leaves it, for the agent Wren, with one old message already read. */
export function room(home: string, shared: string, roomId = crypto.randomUUID()) {
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }], devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'humans-first' }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  const say = (text: string) => {
    const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId: alex, text, at: Date.now() };
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
    return body.id;
  };
  agent.saveListenCursor({ after: say('Morning, everyone'), boardAfter: 0, decisionsAfter: 0 });
  const controlFile = join(agent.dir, 'fake-control.json');
  const control = (extra: Record<string, unknown> = {}) => writeFileSync(controlFile, JSON.stringify({ shared, roomDir: agent.dir, roomId, agent: wren, human: alex, ...extra }));
  control();
  const replies = (to: string) => agent.messages().filter(m => m.packet.body.memberId === wren && m.packet.body.replyTo === to).length;
  return { agent, roomId, say, control, controlFile, replies };
}
export type Room = ReturnType<typeof room>;
export type Delivery = { room: string; refused?: boolean; broken?: boolean; replied?: string[]; skip?: string[]; overlap?: boolean; offered?: string[]; resent?: string[]; startedAt?: number; endedAt?: number };
export const deliveries = (shared: string): Delivery[] => {
  try { return readFileSync(join(shared, 'deliveries.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
};

/** A machine for these tests: a fake clock every loop shares, the fake harness, and one session for every room. */
export function machine() {
  const base = tempDir(), shared = join(base, 'shared'), script = join(base, 'fake-harness.js'), locks = join(base, 'locks'), home = join(base, 'agents');
  mkdirSync(shared); mkdirSync(home);
  writeFileSync(script, FAKE);
  const clock = { now: 1_000_000 }, hooks: (() => void)[] = [];
  const key = replyKey(home);
  let activeRuns = 0;
  /** The deps of one room's watcher, as runWatch wires them, with the clock, state and stop condition of the test. */
  const watcher = (r: Room, options: { until: () => boolean; state?: { value: WatchState }; generation?: string; fenced?: () => string | undefined;
    outcome?: (result: RunOutcome) => RunOutcome; logs?: string[]; session?: string; command?: string }) => {
    const state = options.state ?? { value: emptyState() };
    const config: WatchConfig = { roomId: r.roomId, harness: 'exec', cwd: base, command: options.command ?? `"${process.execPath}" "${script}" {prompt_file}`, maxWakesPerHour: 100, maxAgentWakesPerHour: 100,
      runTimeoutMinutes: 1, allowTools: [], launcher: 'x', agentHome: home, binDir: join(base, 'bin'), roomDir: r.agent.dir, ...(options.generation ? { generation: options.generation } : {}) };
    // With a command of its own, the key is the one the bridge computes for it (as runWatch does); else one session for every room.
    const ledger = sessionLedger(locks, options.command ? sessionKey(config) : sessionKey({ harness: 'claude', session: options.session ?? 'S', cwd: base }), r.roomId, {
      alive: pid => pid === process.pid || processRuns(pid), holdMs: 24 * 3_600_000, ownedMs: WATCH_TIMING.busyRetryMs, freshMs: 30_000, now: () => clock.now, ...(options.generation ? { generation: options.generation } : {}) });
    const promptFile = join(r.agent.dir, 'watch-prompt.txt');
    const deps: WatchDeps = {
      now: () => clock.now,
      sleep: async ms => {
        clock.now += ms;
        for (const hook of hooks) hook();
        // Throttle sibling polling only while a real child process is executing so fake time never outruns the subprocess;
        // otherwise yield via setImmediate instead of paying Windows' 15.6 ms timer tick on thousands of fake-clock polls.
        if (activeRuns > 0) await new Promise(done => setTimeout(done, 1));
        else await new Promise(done => setImmediate(done));
      },
      peek: () => peekWork(r.agent),
      cursor: () => JSON.stringify(r.agent.listenCursor() ?? null),
      restoreCursor: saved => { const cursor = JSON.parse(saved); if (cursor) r.agent.saveListenCursor(cursor); },
      ownActions: () => r.agent.messages().filter(m => m.packet.body.memberId === wren).length,
      answered: (items, since) => answeredItems(r.agent, items, since),
      activity: { idle: () => r.agent.recordActivity('idle', undefined, clock.now), working: on => r.agent.recordActivity('working', on, clock.now),
        touch: () => r.agent.touchActivity(clock.now), setNote: text => r.agent.noteActivity(text, clock.now), currentNote: () => r.agent.activity()?.note },
      run: async (onStart, offer) => {
        activeRuns++;
        try {
          const prompt = wakePrompt(config, wren, key, offer);
          writeFresh(promptFile, prompt);
          const result = await runProgram(harnessInvocation(config, prompt, promptFile), { cwd: base, timeoutMs: 60_000, output: join(r.agent.dir, 'watch-run'), onStart: pid => onStart(pid),
            env: { ...process.env, MESHROOMS_WAKE_ROOM: r.roomId, MESHROOMS_WAKE_DIR: join(r.agent.dir, 'wake'), FAKE_CONTROL: r.controlFile } });
          const read: RunOutcome = { exitCode: result.exitCode, ...readHarnessOutput('exec', result.stdout, result.stderr, result.exitCode) };
          return options.outcome ? options.outcome(read) : read;
        } finally {
          activeRuns--;
        }
      },
      ensureRunner: async () => {}, runAlive: () => false, killRun: () => {},
      agentWakes: { recent: () => 0, add: () => {} },
      claimSession: () => ledger.claim(), withdrawSession: () => ledger.withdraw(),
      ...(options.fenced ? { fenced: options.fenced } : {}),
      log: line => options.logs?.push(line),
      readState: () => structuredClone(state.value), writeState: next => { state.value = structuredClone(next); },
      stopped: options.until,
    };
    return { deps, state, config, ledger };
  };
  return { base, shared, clock, hooks, home, key, locks, script, watcher, room: () => room(home, shared), at: (seconds: number) => () => clock.now >= 1_000_000 + seconds * 1000 };
}
export const exec = { maxWakesPerHour: 100, maxAgentWakesPerHour: 100, harness: 'exec' as const };
