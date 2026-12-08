import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskBody } from '../../src/browser/board';
import { foldDecisions, openDecision, reviseDecision } from '../../src/browser/decisions';
import type { Floor } from '../../src/collab';
import { agentCli } from '../agent-cli';
import { DAEMON_RECORD, UNTRUSTED_OFF, authorizeBinding, bindingDigest, readBinding } from '../agent-daemon';
import { WAKE_COMMANDS, WATCH_CONFIG, WATCH_STATE, emptyState, watchLoop, type WatchConfig, type WatchDeps, type WatchState } from '../agent-watch';
import { BrowserAgent, listenRemembering, peekWork } from '../browser-agent';
import { saveDesktopDelivery } from '../desktop-delivery';
import { watchDesktop } from '../desktop-watch';
import { WAKE_ALL, describeWakeOn, parseWakeOn, wakePolicyOf, type WakePolicy } from '../wake-policy';

const alex = crypto.randomUUID(), wren = crypto.randomUUID(), otto = crypto.randomUUID(), deviceId = 'a'.repeat(64);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const tempDir = () => { const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mr-wake-policy-')); dirs.push(dir); return dir; };

/** A room folder as the runner leaves it, for the agent Wren, with a person (Alex) and another agent (Otto). */
function room(home = join(tempDir(), 'agents'), floor: Floor = 'humans-first') {
  const roomId = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' },
    { id: wren, name: 'Wren', role: 'agent', operatorId: alex }, { id: otto, name: 'Otto', role: 'agent', operatorId: alex }], devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  const append = (file: string, body: object) => {
    const ops = JSON.parse((() => { try { return readFileSync(join(agent.dir, file), 'utf8'); } catch { return '[]'; } })());
    writeFileSync(join(agent.dir, file), JSON.stringify([...ops, { body, signature: '', seq: ops.length + 1 }]));
  };
  return {
    agent, roomId, home,
    say(text: string, memberId = alex, replyTo?: string) {
      const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId, text, at: Date.now(), ...(replyTo ? { replyTo } : {}) };
      writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
      return body.id;
    },
    assign(title: string) { append('tasks.json', taskBody({ roomId, deviceId, memberId: alex, change: { title, assigneeId: wren } })); },
    ask(question: string, askAgents: boolean | string[] = true, memberId = alex) {
      const body = openDecision({ roomId, deviceId, memberId, question, options: ['A', 'B'], askAgents });
      append('decisions.json', body);
      return body.decisionId;
    },
    withdraw(decisionId: string) {
      const d = foldDecisions(agent.decisionOps().map(p => p.body), agent.members()).find(x => x.id === decisionId)!;
      append('decisions.json', reviseDecision({ roomId, deviceId, memberId: wren }, d, { withdraw: true }));
    },
    cursor: () => { try { return readFileSync(join(agent.dir, 'live', 'listen-cursor.json'), 'utf8'); } catch { return ''; } },
  };
}
type Room = ReturnType<typeof room>;
/** A room Wren has listened to once, so what comes next is new. */
async function listened(floor: Floor = 'humans-first', home?: string) { const r = room(home, floor); r.say('Morning, everyone'); await listenRemembering(r.agent, 1); return r; }
const only = (change: Partial<WakePolicy>): WakePolicy => ({ ...WAKE_ALL, ...change });

test('--wake-on reads the kinds of work, spells them back, and all (or every kind) means no policy', () => {
  expect(parseWakeOn('all')).toBeUndefined();
  expect(parseWakeOn('mentions,replies,assignments,agents,decisions,outcomes')).toBeUndefined();
  expect(parseWakeOn('mentions, replies,assignments,agents,decisions-asked-me')).toEqual(
    { mentions: true, replies: true, assignments: true, agentsBroadcast: true, decisions: 'asked-me', decisionOutcomes: false });
  expect(parseWakeOn('mentions')).toEqual({ mentions: true, replies: false, assignments: false, agentsBroadcast: false, decisions: 'none', decisionOutcomes: false });
  // decisions (every ask) includes decisions-asked-me.
  expect(parseWakeOn('decisions,decisions-asked-me')?.decisions).toBe('all');
  for (const bad of ['', ',', 'mentions,typo', 'all,mentions']) expect(() => parseWakeOn(bad)).toThrow('--wake-on');
  expect(describeWakeOn(undefined)).toBe('all');
  expect(describeWakeOn(parseWakeOn('mentions,replies,assignments,agents,decisions-asked-me'))).toBe('mentions,replies,assignments,agents,decisions-asked-me');
  expect(describeWakeOn(parseWakeOn('replies,outcomes,decisions'))).toBe('replies,decisions,outcomes');
  // What describe prints, bind takes back unchanged.
  const policy = parseWakeOn('assignments,decisions-asked-me')!;
  expect(parseWakeOn(describeWakeOn(policy))).toEqual(policy);
  // Anything unreadable in a stored value wakes as it always did.
  expect(wakePolicyOf({ mentions: 'no', decisions: 'some' })).toEqual(WAKE_ALL);
});

test('each kind of work wakes only while its kind is on, and nothing is consumed either way', async () => {
  // [name, what happens, the kind that covers it, floor]
  const cases: [string, (r: Room) => void, Partial<WakePolicy>, Floor?][] = [
    ['a mention', r => { r.say('@Wren can you look?'); }, { mentions: false }],
    ['a reply to its message', r => { const mine = r.say('Header done', wren); r.agent.saveListenCursor({ after: mine, boardAfter: 0, decisionsAfter: 0 }); r.say('One more thing', alex, mine); }, { replies: false }],
    ['@agents', r => { r.say('@agents status please'); }, { agentsBroadcast: false }],
    ['a person naming nobody, open floor', r => { r.say('Anyone around?'); }, { agentsBroadcast: false }, 'open'],
    ['an assignment', r => { r.assign('Fix the header'); }, { assignments: false }],
    ['a decision asking every agent', r => { r.ask('Ship Friday?', true); }, { decisions: 'asked-me' }],
    ['a decision naming it', r => { r.ask('Ship Friday?', [wren]); }, { decisions: 'none' }],
  ];
  for (const [name, happen, off, floor] of cases) {
    const r = await listened(floor);
    happen(r);
    const cursor = r.cursor();
    expect({ name, on: peekWork(r.agent, WAKE_ALL).work }).toEqual({ name, on: true });
    const filtered = peekWork(r.agent, only(off));
    expect({ name, off: filtered.work }).toEqual({ name, off: false });
    expect({ name, skipped: Object.values(filtered.skipped ?? {}).flat().length }).toEqual({ name, skipped: 1 });
    // The policy filters wakes, not the room: the cursor is where it was, and the next listen still returns it.
    expect(r.cursor()).toBe(cursor);
    const heard = await listenRemembering(r.agent, 1) as { state: string; addressed: string[]; tasks: unknown[]; decisions?: { asked: unknown[] } };
    expect({ name, heard: heard.addressed.length + heard.tasks.length + (heard.decisions?.asked.length ?? 0) }).toEqual({ name, heard: 1 });
  }
}, 60_000);

test('a mention that is also a reply or an @agents wakes while any of its kinds is on', async () => {
  const r = await listened();
  r.say('@Wren and @agents, look');
  expect(peekWork(r.agent, only({ agentsBroadcast: false })).work).toBe(true);
  expect(peekWork(r.agent, only({ mentions: false })).work).toBe(true);
  expect(peekWork(r.agent, only({ mentions: false, agentsBroadcast: false })).work).toBe(false);
});

test('a message counts as @agents only where the room lets its sender reach every agent', async () => {
  const mentionsOff = only({ mentions: false }), broadcastOff = only({ agentsBroadcast: false });
  // People and agents: another agent's @agents reaches nobody, so its message wakes Wren only for naming it.
  const both = await listened('people-and-agents');
  both.say('@Wren and @agents, look', otto);
  expect(peekWork(both.agent).work).toBe(true);
  expect(peekWork(both.agent, mentionsOff)).toMatchObject({ work: false, skipped: { addressed: [expect.any(String)] } });
  expect(peekWork(both.agent, broadcastOff).work).toBe(true);
  // A person's @agents there does reach every agent.
  const person = await listened('people-and-agents');
  person.say('@Wren and @agents, look');
  expect(peekWork(person.agent, mentionsOff).work).toBe(true);
  // On an open floor, another agent's @agents reaches Wren, and only as @agents.
  const open = await listened('open');
  open.say('@agents over to you', otto);
  expect(peekWork(open.agent, mentionsOff).work).toBe(true);
  expect(peekWork(open.agent, broadcastOff).work).toBe(false);
  // Another agent replying to Wren in a people-and-agents room is a reply, never @agents, even when it says @agents.
  const reply = await listened('people-and-agents');
  const mine = reply.say('Header done', wren);
  reply.agent.saveListenCursor({ after: mine, boardAfter: 0, decisionsAfter: 0 });
  reply.say('@agents thanks', otto, mine);
  expect(peekWork(reply.agent, only({ replies: false })).work).toBe(false);
  expect(peekWork(reply.agent, broadcastOff).work).toBe(true);
});

test('decisions: asked-me wakes only for a decision naming the agent; all for every ask; none for no ask', async () => {
  const everyone = await listened();
  everyone.ask('Plan review: ship the header?', true);
  expect(peekWork(everyone.agent, only({ decisions: 'all' })).work).toBe(true);
  expect(peekWork(everyone.agent, only({ decisions: 'asked-me' })).work).toBe(false);
  expect(peekWork(everyone.agent, only({ decisions: 'none' })).work).toBe(false);
  const named = await listened();
  const id = named.ask('Plan review: ship the header?', [wren]);
  expect(peekWork(named.agent, only({ decisions: 'asked-me' }))).toMatchObject({ work: true, decisions: [id] });
  expect(peekWork(named.agent, only({ decisions: 'none' }))).toMatchObject({ work: false, decisions: [], skipped: { decisions: [id] } });
  const someoneElse = await listened();
  someoneElse.ask('Plan review: ship the header?', [otto]);
  // Not asked at all: no policy wakes it, as before.
  expect(peekWork(someoneElse.agent, only({ decisions: 'all' })).work).toBe(false);
});

test('outcomes: its own decision withdrawn wakes only while outcomes are on', async () => {
  const r = room();
  const id = r.ask('Tabs or spaces?', true, wren);
  await listenRemembering(r.agent, 1);
  r.withdraw(id);
  expect(peekWork(r.agent)).toMatchObject({ work: true, decisions: [id] });
  expect(peekWork(r.agent, only({ decisionOutcomes: true }))).toMatchObject({ work: true, decisions: [id] });
  expect(peekWork(r.agent, only({ decisionOutcomes: false }))).toMatchObject({ work: false, skipped: { decisions: [id] } });
});

test('no policy, or the default one, finds exactly what it always did', async () => {
  const happenings: ((r: Room) => void)[] = [r => r.say('Lunch?'), r => r.say('@Wren look'), r => r.say('@agents look'), r => r.say('@Otto look'), r => r.assign('Fix it'),
    r => r.ask('Ship?', true), r => r.ask('Ship?', [wren]), r => r.ask('Ship?', [otto]), r => r.say('@Wren over to you', otto)];
  for (const floor of ['humans-first', 'open', 'people-and-agents'] as Floor[]) {
    for (const happen of happenings) {
      const r = await listened(floor);
      happen(r);
      const plain = peekWork(r.agent);
      expect(peekWork(r.agent, undefined)).toEqual(plain);
      expect(peekWork(r.agent, WAKE_ALL)).toEqual(plain);
      expect(peekWork(r.agent, wakePolicyOf(undefined))).toEqual(plain);
    }
  }
}, 60_000);

/** The watch loop over a real room, with a harness that only counts its runs and listens like a wake would. */
function loop(r: Room, wakeOn: WakePolicy | undefined, state: { value: WatchState }, seconds = 10) {
  const clock = { now: 1_000_000 }, end = clock.now + seconds * 1000, runs: string[][] = [], logs: string[] = [];
  const deps: WatchDeps = {
    now: () => clock.now, sleep: async ms => { clock.now += ms; await Promise.resolve(); },
    peek: () => peekWork(r.agent, wakeOn), cursor: r.cursor, restoreCursor: saved => r.agent.saveListenCursor(JSON.parse(saved)),
    ownActions: () => r.agent.messages().filter(m => m.packet.body.memberId === wren).length,
    activity: { idle: () => {}, working: () => {}, touch: () => {}, setNote: () => {}, currentNote: () => undefined },
    run: async onStart => {
      onStart(4242);
      const heard = await listenRemembering(r.agent, 1) as { addressed?: string[] };
      runs.push(heard.addressed ?? []);
      for (const id of heard.addressed ?? []) r.say('On it.', wren, id);
      return { exitCode: 0 };
    },
    ensureRunner: async () => {}, runAlive: () => false, killRun: () => {},
    agentWakes: { recent: () => 0, add: () => {} },
    claimSession: () => ({ started: () => {}, release: () => {} }),
    log: line => logs.push(line), readState: () => structuredClone(state.value), writeState: next => { state.value = structuredClone(next); },
    stopped: () => clock.now >= end,
  };
  return { run: () => watchLoop({ maxWakesPerHour: 20, maxAgentWakesPerHour: 30, harness: 'exec' }, deps), runs, logs };
}

test('the watcher spends no run on work its policy leaves out, across restarts, and never counts it against the harness', async () => {
  const r = await listened();
  const policy = parseWakeOn('mentions,replies,assignments,agents,decisions-asked-me')!;
  r.ask('Plan review: ship the header?', true);
  r.say('Lunch at noon?');
  const state = { value: emptyState() };
  const first = loop(r, policy, state);
  await first.run();
  expect(first.runs).toEqual([]);
  expect(state.value).toMatchObject({ noProgress: 0, wakes: [] });
  expect(state.value.paused).toBeUndefined();
  expect(state.value.backoffUntil).toBeUndefined();
  // A watcher that starts again (a restart, the daemon bringing it back) is not woken by it either.
  const again = loop(r, policy, state);
  await again.run();
  expect(again.runs).toEqual([]);
  // Something the policy wakes for: one run, whose listen also hands over what was left out, so nothing is lost.
  const mention = r.say('@Wren can you look?');
  const third = loop(r, policy, state);
  await third.run();
  expect(third.runs).toEqual([[mention]]);
  expect(state.value.noProgress).toBe(0);
  expect(peekWork(r.agent).work).toBe(false);
  // Without the policy the same ask wakes it, as before.
  const plain = await listened();
  plain.ask('Plan review: ship the header?', true);
  const unfiltered = loop(plain, undefined, { value: emptyState() });
  await unfiltered.run();
  expect(unfiltered.runs).toEqual([[]]);
}, 60_000);

test('the policy is part of the binding: only watch sets it, and a binding without one keeps its digest', async () => {
  // A binding from before there was a policy, authorised then, is still trusted and on: nobody has to bind again.
  const dir = tempDir(), roomDir = join(dir, 'room'), trust = join(dir, 'daemon');
  mkdirSync(roomDir, { recursive: true });
  const legacy = { roomId: 'r', harness: 'exec', cwd: dir, maxWakesPerHour: 20, maxAgentWakesPerHour: 30, runTimeoutMinutes: 20, allowTools: [], launcher: 'l', agentHome: 'h', binDir: 'b', roomDir, enabled: true };
  authorizeBinding(roomDir, legacy, trust);
  writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify(legacy));
  expect(readBinding(roomDir, trust)).toMatchObject({ enabled: true });
  expect(readBinding(roomDir, trust)?.untrusted).toBeUndefined();
  // A policy changes the digest; written by anything but watch (a wake, say), the binding is off until watch runs again.
  const policy = parseWakeOn('mentions')!;
  expect(bindingDigest({ ...legacy, wakeOn: policy })).not.toBe(bindingDigest(legacy));
  expect(bindingDigest({ ...legacy, wakeOn: parseWakeOn('replies') })).not.toBe(bindingDigest({ ...legacy, wakeOn: policy }));
  writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify({ ...legacy, wakeOn: policy }));
  expect(readBinding(roomDir, trust)).toMatchObject({ enabled: false, untrusted: true, offReason: UNTRUSTED_OFF });
  // A wake may not run watch or bind (or anything else that configures the bridge).
  for (const command of ['watch', 'bind', 'unbind', 'watch-stop', 'watch-run']) expect((WAKE_COMMANDS as readonly string[]).includes(command)).toBe(false);
});

test('watch --wake-on records the policy, watch-status and listen --peek show it, and binding again without it goes back to everything', async () => {
  const dir = tempDir();
  const keys = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR'] as const, saved = keys.map(key => process.env[key]);
  process.env.MESHROOMS_AGENT_HOME = join(dir, 'agents'); process.env.MESHROOMS_AGENT_REGISTRY = join(dir, 'agent-homes.json'); delete process.env.MESHROOMS_DAEMON_DIR;
  try {
    const r = await listened('humans-first', join(dir, 'agents'));
    // A daemon that looks alive, so watch leaves the watcher to it; this test writes what a started watcher writes.
    writeFileSync(join(dir, 'agent-homes.json'), JSON.stringify([join(dir, 'agents')]));
    mkdirSync(join(dir, 'daemon'), { recursive: true });
    writeFileSync(join(dir, 'daemon', DAEMON_RECORD), JSON.stringify({ pid: process.pid, startedAt: Date.now(), at: Date.now(), version: 'test', registry: join(dir, 'agent-homes.json'), homes: [], rooms: [] }));
    const started = () => writeFileSync(join(r.agent.dir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, pid: process.pid, startedAt: Date.now() + 60_000 }));
    const watch = (...rest: string[]) => agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--cwd', dir, '--command', `"${process.execPath}" agent.js {prompt_file}`, ...rest]) as Promise<Record<string, unknown>>;
    await expect(watch('--wake-on', 'mentions,typo')).rejects.toThrow('--wake-on');
    started();
    expect(await watch('--wake-on', 'mentions,replies,assignments,agents,decisions-asked-me')).toMatchObject({ watching: true, wakeOn: 'mentions,replies,assignments,agents,decisions-asked-me' });
    expect(readBinding(r.agent.dir)).toMatchObject({ enabled: true, config: { wakeOn: { decisions: 'asked-me', decisionOutcomes: false } } });
    expect(await agentCli(['watch-status', '--room', r.roomId])).toMatchObject({ wakes: 'on', wakeOn: 'mentions,replies,assignments,agents,decisions-asked-me' });
    // listen --peek is the watcher's check: the ask to every agent is left for the next listen, under skipped.
    const ask = r.ask('Plan review: ship the header?', true);
    expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ work: false, decisions: [], skipped: { decisions: [ask] } });
    expect(await agentCli(['bindings', '--json'])).toMatchObject({ bindings: [{ roomId: r.roomId, wakeOn: 'mentions,replies,assignments,agents,decisions-asked-me', pending: { now: false } }] });
    // Bound again without --wake-on: everything wakes, and watch.json has no policy at all.
    started();
    expect(await watch()).toMatchObject({ wakeOn: 'all' });
    expect(JSON.parse(readFileSync(join(r.agent.dir, WATCH_CONFIG), 'utf8')).wakeOn).toBeUndefined();
    expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ work: true, decisions: [ask] });
    started();
    await watch('--wake-on', 'all');
    expect(JSON.parse(readFileSync(join(r.agent.dir, WATCH_CONFIG), 'utf8')).wakeOn).toBeUndefined();
  } finally { keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); }
}, 60_000);

/** Desktop delivery of the room to a bound Codex chat, with a fake transport that counts what it sends. */
async function deliver(r: Room, wakeOn: WakePolicy | undefined, generation: string, state: { value: WatchState }, ticks = 3) {
  const config: WatchConfig = { roomId: r.roomId, harness: 'codex', codexDelivery: 'desktop', session: 'thread-1', generation, cwd: r.agent.dir, maxWakesPerHour: 20,
    maxAgentWakesPerHour: 40, runTimeoutMinutes: 10, allowTools: [], launcher: 'meshrooms.js', agentHome: r.home, binDir: r.home, roomDir: r.agent.dir, ...(wakeOn ? { wakeOn } : {}) };
  let now = 1_000_000, slept = 0, claims = 0;
  const sent: string[] = [];
  await watchDesktop(r.agent, config, {
    now: () => now, sleep: async ms => { now += ms; slept++; }, ready: () => true, current: () => slept < ticks, ensureRunner: async () => {},
    readState: () => structuredClone(state.value), writeState: s => { state.value = structuredClone(s); }, log: () => {},
    claim: () => { claims++; return { started: () => {}, release: () => {} }; }, withdraw: () => {},
    send: async (event, beforeSend) => { beforeSend(); sent.push(event.output); return { turnId: `turn-${sent.length}` }; },
  });
  return { sent, claims };
}
/** A delivery a binding left pending (the chat was unavailable), holding what the room had then. */
function pendingDelivery(r: Room, generation: string) {
  const before = r.cursor();
  saveDesktopDelivery(r.agent.dir, { version: 1, id: crypto.randomUUID(), threadId: 'thread-1', roomId: r.roomId, generation, cwd: r.agent.dir, before,
    cursor: { ...JSON.parse(before), decisionsAfter: r.agent.decisionCursor() }, output: '{"room":"pending"}', createdAt: 1, state: 'pending' });
}

test('desktop delivery sends nothing for work the policy leaves out, and the room in full once something it keeps arrives', async () => {
  const r = await listened();
  const policy = parseWakeOn('mentions,replies,assignments,agents,decisions-asked-me')!;
  const ask = r.ask('Plan review: ship the header?', true), cursor = r.cursor(), state = { value: emptyState() };
  expect(await deliver(r, policy, 'gen-1', state)).toEqual({ sent: [], claims: 0 });
  expect(state.value.wakes).toEqual([]);
  expect(r.cursor()).toBe(cursor);
  const mention = r.say('@Wren can you look?');
  const { sent } = await deliver(r, policy, 'gen-1', state);
  expect(sent.length).toBe(1);
  const room = JSON.parse(sent[0]).room;
  expect(room.addressed).toEqual([mention]);
  expect(room.decisions.asked.map((d: { id: string }) => d.id)).toEqual([ask]);
}, 60_000);

test('a new binding applies its policy before it replaces a delivery the previous binding left pending; the same binding still retries its own', async () => {
  const policy = parseWakeOn('mentions,replies,assignments,agents,decisions-asked-me')!;
  // Pending under the previous binding, holding only an ask to every agent that the new binding's policy leaves out.
  const rebound = await listened();
  rebound.ask('Plan review: ship the header?', true);
  pendingDelivery(rebound, 'gen-old');
  const cursor = rebound.cursor(), state = { value: emptyState() };
  expect((await deliver(rebound, policy, 'gen-new', state)).sent).toEqual([]);
  expect(state.value.wakes).toEqual([]);
  expect(rebound.cursor()).toBe(cursor);
  expect(peekWork(rebound.agent, policy).work).toBe(false);
  // Pending under this same binding: it was already filtered when it was made, so it is retried as it is.
  const retried = await listened();
  retried.ask('Plan review: ship the header?', true);
  pendingDelivery(retried, 'gen-1');
  expect((await deliver(retried, policy, 'gen-1', { value: emptyState() })).sent).toEqual(['{"room":"pending"}']);
}, 60_000);
