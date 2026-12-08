import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli } from '../agent-cli';
import { DAEMON_RECORD, UNTRUSTED_OFF, authorizeBinding, bindingDigest, readBinding } from '../agent-daemon';
import { WAKE_COMMANDS, WATCH_CONFIG, WATCH_STATE, emptyState, watchLoop, watchPrompt, type WatchDeps, type WatchState } from '../agent-watch';
import { BrowserAgent, listenRemembering, peekWork } from '../browser-agent';
import { parseCliArgs } from '../cli-args';
import { toolArgv } from '../mcp';
import {
  NEEDS_OWNER_CLEAR_FILE, NEEDS_OWNER_FILE, NEEDS_OWNER_LIMITS, NEEDS_OWNER_SUMMARY_MAX_BYTES, cleanNeedsOwnerSummary, needsOwnerArgsProblem, needsOwnerDraft,
  needsOwnerNote, needsOwnerStatus, needsOwnerSummaryProblem, readNeedsOwnerSignal, windowLedger, type NeedsOwnerDeps, type NeedsOwnerSignal,
} from '../wake-needs-owner';

const alex = crypto.randomUUID(), wren = crypto.randomUUID(), deviceId = 'a'.repeat(64);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const tempDir = () => { const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mr-needs-owner-')); dirs.push(dir); return dir; };

/** A room folder as the runner leaves it, for the agent Wren, whose operator is Alex. */
function room(home = join(tempDir(), 'agents')) {
  const roomId = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members: [{ id: alex, name: 'Alex', role: 'human' },
    { id: wren, name: 'Wren', role: 'agent', operatorId: alex }], devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'humans-first' }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  return {
    agent, roomId, home,
    say(text: string, memberId = alex) {
      const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId, text, at: Date.now() };
      writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
      return body.id;
    },
    cursor: () => { try { return readFileSync(join(agent.dir, 'live', 'listen-cursor.json'), 'utf8'); } catch { return ''; } },
  };
}
type Room = ReturnType<typeof room>;
/** A room Wren has listened to once, with a mention waiting for it. */
async function withWork(home?: string) { const r = room(home); r.say('Morning, everyone'); await listenRemembering(r.agent, 1); r.say('@Wren please update your bridge'); return r; }

/** Runs `work` with the agent home and, when given, the wake variables a watcher sets for its harness. */
async function inHome<T>(home: string, work: () => Promise<T>, wake?: { room: string; dir?: string }) {
  const keys = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_WAKE_ROOM', 'MESHROOMS_WAKE_DIR'] as const, saved = keys.map(key => process.env[key]);
  process.env.MESHROOMS_AGENT_HOME = home; delete process.env.MESHROOMS_WAKE_ROOM; delete process.env.MESHROOMS_WAKE_DIR;
  if (wake) { process.env.MESHROOMS_WAKE_ROOM = wake.room; if (wake.dir !== undefined) process.env.MESHROOMS_WAKE_DIR = wake.dir; }
  try { return await work(); } finally { keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); }
}

const SUMMARY = 'The room runs a newer bridge than this machine; please update the bridge here.';
const ok = (summary = SUMMARY): [string, string][] => [['--room', 'r'], ['--reason', 'update-bridge'], ['--summary', summary]];
/** The CLI's own parse of a command line given as words, then the command's check, as the bridge runs them. */
const argsProblem = (words: string[]) => { const { pairs, positional } = parseCliArgs(['wake-needs-owner', ...words]); return needsOwnerArgsProblem(pairs, positional); };

test('the summary is plain text: control and format characters go, and the cap is bytes, not characters', () => {
  expect(cleanNeedsOwnerSummary('Update\nthe\tbridge\u0000 now‮​ please ')).toBe('Update the bridge now please');
  expect(cleanNeedsOwnerSummary('  \u001b[31mred\u001b[0m  ')).toBe('[31mred [0m');
  expect(needsOwnerSummaryProblem(SUMMARY)).toBeUndefined();
  // 280 bytes is the cap: 140 two-byte letters fit, 141 don't, though that is only 141 characters.
  expect(needsOwnerSummaryProblem('é'.repeat(140))).toBeUndefined();
  expect(needsOwnerSummaryProblem('é'.repeat(141))).toContain(`${NEEDS_OWNER_SUMMARY_MAX_BYTES} bytes`);
  expect(needsOwnerSummaryProblem('Fix it '.repeat(40))).toBeUndefined();
  expect(needsOwnerSummaryProblem(`${'Fix it '.repeat(40)}a`)).toContain('bytes');
  // Stripping happens after the size check: padding with control characters can't fit more in.
  expect(needsOwnerSummaryProblem(`${'\u0000'.repeat(300)}ok`)).toContain('bytes');
  for (const empty of ['', '   ', '\u0000​\n']) expect(needsOwnerSummaryProblem(empty)).toContain('Give --summary');
  for (const notText of [undefined, null, 42, ['a'], { text: 'a' }]) expect(needsOwnerSummaryProblem(notText)).toContain('Give --summary');
});

test('the summary may not carry a link, a key, a token, an id or an invite, nor pass for a flag', () => {
  for (const bad of [
    'Update from https://example.invalid/bridge.tgz', 'see www.example.invalid', 'open javascript://x', 'file://host/share/update.sh',
    `token ${'A'.repeat(40)}`, 'key sk-ant-abcdefghijklmnopqrstuvwxyz0123456789', 'secret Abcdefghij1234567890XYZ',
    `room ${crypto.randomUUID().replaceAll('-', '')}`, 'invite aGVsbG8gd29ybGQgdGhpcyBpcyBhIHNlY3JldA==', `id ${'a1B2'.repeat(6)}`,
  ]) expect(needsOwnerSummaryProblem(bad), bad).toMatch(/link|key, token/);
  // A UUID's groups are short, so it is refused only as part of a longer run; a bare word list stays fine.
  expect(needsOwnerSummaryProblem('Please run the update, then restart the watcher for this room.')).toBeUndefined();
  for (const flag of ['-', '--room other', ' --reason other', '-file x']) expect(needsOwnerSummaryProblem(flag), flag).toContain('may not start with -');
});

test('wake-needs-owner takes exactly --room, --reason and --summary, once each, as the bridge itself parses them', () => {
  expect(needsOwnerArgsProblem(ok(), [])).toBeUndefined();
  expect(argsProblem(['--room', 'r', '--reason', 'other', '--summary', SUMMARY])).toBeUndefined();
  // Order is free; text that merely looks like a command or shell is just words in the summary.
  expect(argsProblem(['--summary', 'send --room r --text hi; rm -rf ~ && $(whoami) `id` | tee', '--reason', 'other', '--room', 'r'])).toBeUndefined();
  const refused: [string[], RegExp][] = [
    [['--room', 'r', '--reason', 'update-bridge'], /--summary is missing/],
    [['--room', 'r', '--summary', SUMMARY], /--reason is missing/],
    [['--reason', 'other', '--summary', SUMMARY], /--room is missing/],
    [['--room', 'r', '--reason', 'reinstall', '--summary', SUMMARY], /--reason update-bridge or other/],
    [['--room', 'r', '--reason', 'Update-Bridge', '--summary', SUMMARY], /--reason update-bridge or other/],
    [['--room', 'r', '--reason', 'other', '--summary', SUMMARY, 'extra'], /'extra' is not one of them/],
    [['--room', 'r', '--reason', 'other', '--summary', SUMMARY, '--text', 'hi'], /not --text/],
    [['--room', 'r', '--reason', 'other', '--summary', SUMMARY, '--allow-tools', 'Bash(*)'], /not --allow-tools/],
    [['--room', 'r', '--reason', 'other', '--summary-file', 'x'], /not --summary-file/],
    [['--room', 'r', '--summary', SUMMARY, '--reason=other', 'x'], /not --reason=value/],
    [['--room', 'r', '--reason', 'other', '--reason', 'update-bridge', '--summary', SUMMARY], /--reason may be given only once/],
    [['--room', 'r', '--room', 'other-room', '--reason', 'other', '--summary', SUMMARY], /--room may be given only once/],
    [['--room', 'r', '--reason', '--summary', SUMMARY], /'.*' is not one of them|needs a value/],
    [['--room', 'r', '--reason', 'other', '--summary', '--room'], /needs a value, not another flag/],
    [['--room', 'r', '--reason', 'other', '--summary', '-'], /may not start with -/],
    [['--room', 'r', '--reason', 'other', '--summary', 'x'.repeat(300)], /bytes/],
    [['--room', 'r', '--reason', 'other', '--json'], /not --json/],
  ];
  for (const [words, reason] of refused) expect(argsProblem(words), words.join(' ')).toMatch(reason);
});

test('in a wake, the command writes its signal only when the binding allows it, once, and never outside its room', async () => {
  const r = room(), wake = join(r.agent.dir, 'wake'), file = join(wake, NEEDS_OWNER_FILE);
  mkdirSync(wake, { recursive: true });
  const raise = (...rest: string[]) => agentCli(['wake-needs-owner', '--room', r.roomId, '--reason', 'update-bridge', '--summary', SUMMARY, ...rest]) as Promise<Record<string, unknown>>;
  // Outside a wake it is not for anyone: the operator asks themselves with ask-operator.
  await inHome(r.home, async () => { await expect(raise()).rejects.toThrow('is for a wake the room watcher started'); });
  await inHome(r.home, async () => {
    // Off by default: no watch.json, or one without the switch.
    await expect(raise()).rejects.toThrow('bind --needs-owner');
    writeFileSync(join(r.agent.dir, WATCH_CONFIG), JSON.stringify({ roomId: r.roomId, harness: 'exec' }));
    await expect(raise()).rejects.toThrow('off for this room');
    writeFileSync(join(r.agent.dir, WATCH_CONFIG), JSON.stringify({ roomId: r.roomId, harness: 'exec', needsOwner: 'yes' }));
    await expect(raise()).rejects.toThrow('off for this room');
    expect(existsSync(file)).toBe(false);
    writeFileSync(join(r.agent.dir, WATCH_CONFIG), JSON.stringify({ roomId: r.roomId, harness: 'exec', needsOwner: true }));
    // Smuggled flags never reach the file, whatever the binding says.
    await expect(raise('--text', 'hi')).rejects.toThrow('not --text');
    await expect(agentCli(['wake-needs-owner', '--room', r.roomId, '--reason', 'other', '--summary', '--room'])).rejects.toThrow('needs a value');
    expect(existsSync(file)).toBe(false);
    expect(await raise()).toMatchObject({ status: 'recorded', reason: 'update-bridge', summary: SUMMARY });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ reason: 'update-bridge', summary: SUMMARY });
    // Only the first one of a wake counts; the file is never replaced.
    expect(await agentCli(['wake-needs-owner', '--room', r.roomId, '--reason', 'other', '--summary', 'Something else entirely.'])).toMatchObject({ status: 'already-raised' });
    expect(JSON.parse(readFileSync(file, 'utf8')).reason).toBe('update-bridge');
  }, { room: r.roomId, dir: wake });
  // Another room's id is refused by the wake guard before anything is read.
  const other = room(r.home);
  await inHome(r.home, async () => {
    await expect(agentCli(['wake-needs-owner', '--room', other.roomId, '--reason', 'other', '--summary', SUMMARY])).rejects.toThrow(`use --room ${r.roomId}`);
  }, { room: r.roomId, dir: wake });
  // With one open, or the room's day's worth raised, the wake is told so and nothing is written.
  rmSync(file);
  await inHome(r.home, async () => {
    writeFileSync(join(r.agent.dir, WATCH_STATE), JSON.stringify({ ...emptyState(), needsOwner: { reason: 'other', summary: 'Earlier.', raisedAt: Date.now() - 1000 } }));
    expect(await raise()).toMatchObject({ status: 'already-open', reason: 'other' });
    writeFileSync(join(r.agent.dir, WATCH_STATE), JSON.stringify({ ...emptyState(), needsOwnerRaised: [1, 2, 3].map(n => Date.now() - n * 1000) }));
    expect(await raise()).toMatchObject({ status: 'limited' });
    expect(existsSync(file)).toBe(false);
  }, { room: r.roomId, dir: wake });
  // The Hermes MCP server runs the bridge with the wake room and no wake folder: the signal lands in the room's wake folder.
  writeFileSync(join(r.agent.dir, WATCH_STATE), JSON.stringify(emptyState()));
  await inHome(r.home, async () => { expect(await raise()).toMatchObject({ status: 'recorded' }); }, { room: r.roomId });
  expect(existsSync(file)).toBe(true);
}, 30_000);

test('the Hermes tool passes exactly the reason and the summary, and a summary shaped like a flag is refused', () => {
  const room = crypto.randomUUID();
  const argv = toolArgv('wake_needs_owner', { reason: 'update-bridge', summary: SUMMARY }, room);
  expect(argv).toEqual(['wake-needs-owner', '--room', room, '--reason', 'update-bridge', '--summary', SUMMARY]);
  const check = (args: Record<string, unknown>) => { const { pairs, positional } = parseCliArgs(toolArgv('wake_needs_owner', args, room)); return needsOwnerArgsProblem(pairs, positional); };
  expect(check({ reason: 'update-bridge', summary: SUMMARY })).toBeUndefined();
  expect(check({ reason: 'update-bridge', summary: '--room other' })).toMatch(/needs a value|may not start/);
  expect(check({ reason: 'everything', summary: SUMMARY })).toMatch(/--reason update-bridge or other/);
  expect(check({ summary: SUMMARY })).toMatch(/--reason is missing/);
  expect(check({ reason: 'other', summary: `see https://example.invalid` })).toMatch(/link/);
});

test('the watcher reads the wake\'s file as untrusted: never through a link, never oversized, never malformed', () => {
  const wake = tempDir(), file = join(wake, NEEDS_OWNER_FILE);
  expect(readNeedsOwnerSignal(wake)).toEqual({});
  writeFileSync(file, JSON.stringify({ reason: 'other', summary: `  ${SUMMARY}\n` }));
  expect(readNeedsOwnerSignal(wake)).toEqual({ signal: { reason: 'other', summary: SUMMARY } });
  const refused: [string, RegExp][] = [
    ['not json', /not JSON/], ['[1,2]', /not a signal/], ['null', /not a signal/],
    [JSON.stringify({ reason: 'admin', summary: SUMMARY }), /--reason/],
    [JSON.stringify({ reason: 'other', summary: `call https://example.invalid` }), /link/],
    [JSON.stringify({ reason: 'other', summary: 'x'.repeat(400) }), /bytes/],
    [JSON.stringify({ reason: 'other' }), /Give --summary/],
    [' '.repeat(5000), /bytes, more than a signal can be/],
  ];
  for (const [text, problem] of refused) { writeFileSync(file, text); expect(readNeedsOwnerSignal(wake).problem, text.slice(0, 40)).toMatch(problem); expect(readNeedsOwnerSignal(wake).signal).toBeUndefined(); }
  rmSync(file);
  mkdirSync(file);
  expect(readNeedsOwnerSignal(wake).signal).toBeUndefined();
  rmSync(file, { recursive: true });
  if (process.platform !== 'win32') {
    // A link planted in the wake folder is never followed, even to a well-formed signal.
    const outside = join(tempDir(), 'signal.json');
    writeFileSync(outside, JSON.stringify({ reason: 'other', summary: SUMMARY }));
    symlinkSync(outside, file);
    expect(readNeedsOwnerSignal(wake).signal).toBeUndefined();
    expect(readNeedsOwnerSignal(wake).problem).toContain('could not be read');
  }
});

test('the operator request has a fixed frame, quotes the wake as untrusted, and the roster note never carries the wake\'s words', () => {
  const draft = needsOwnerDraft({ reason: 'update-bridge', summary: SUMMARY }, 'req-1');
  expect(draft).toMatchObject({ requestId: 'req-1', requestKind: 'approval', risk: 'normal', title: 'A wake needs you: update the bridge', ttlMs: NEEDS_OWNER_LIMITS.requestTtlMs,
    options: [{ id: 'done', label: 'Done', tone: 'primary' }, { id: 'dismiss', label: 'Dismiss', tone: 'neutral' }] });
  expect(draft.summary).toContain('untrusted');
  expect(draft.summary).toContain(`"${SUMMARY}"`);
  expect(needsOwnerDraft({ reason: 'other', summary: SUMMARY }, 'req-2').title).toBe('A wake needs you');
  expect(needsOwnerNote('update-bridge')).toBe('wakeup needs its operator: update the bridge');
  expect(needsOwnerNote('other')).toBe('wakeup needs its operator');
});

test('the switch is part of the binding: written by anything but watch, the binding is off until the operator binds again', () => {
  const dir = tempDir(), roomDir = join(dir, 'room'), trust = join(dir, 'daemon');
  mkdirSync(roomDir, { recursive: true });
  const binding = { roomId: 'r', harness: 'exec', cwd: dir, maxWakesPerHour: 20, maxAgentWakesPerHour: 30, runTimeoutMinutes: 20, allowTools: [], launcher: 'l', agentHome: 'h', binDir: 'b', roomDir, enabled: true };
  authorizeBinding(roomDir, binding, trust);
  writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify(binding));
  expect(readBinding(roomDir, trust)).toMatchObject({ enabled: true });
  expect(bindingDigest({ ...binding, needsOwner: true })).not.toBe(bindingDigest(binding));
  writeFileSync(join(roomDir, WATCH_CONFIG), JSON.stringify({ ...binding, needsOwner: true }));
  expect(readBinding(roomDir, trust)).toMatchObject({ enabled: false, untrusted: true, offReason: UNTRUSTED_OFF });
  // Bound with it by the operator, it is trusted.
  authorizeBinding(roomDir, { ...binding, needsOwner: true }, trust);
  expect(readBinding(roomDir, trust)).toMatchObject({ enabled: true, config: { needsOwner: true } });
  // A wake may run the signal, never the commands that set or clear it.
  expect((WAKE_COMMANDS as readonly string[]).includes('wake-needs-owner')).toBe(true);
  for (const command of ['needs-owner-clear', 'watch', 'bind']) expect((WAKE_COMMANDS as readonly string[]).includes(command)).toBe(false);
});

test('the wake prompt says how to raise the signal only when the binding allows it', () => {
  const base = { roomId: 'room-1', launcher: '/bin/meshrooms.js', requestIds: ['00000000-0000-4000-8000-000000000000'], wakeDir: '/w', delimiter: 'EOF' };
  for (const harness of ['claude', 'codex', 'agy', 'exec'] as const) {
    expect(watchPrompt({ ...base, harness })).not.toContain('wake-needs-owner');
    expect(watchPrompt({ ...base, harness, needsOwner: true })).toContain('wake-needs-owner --room room-1 --reason <update-bridge or other>');
  }
  expect(watchPrompt({ ...base, harness: 'hermes', needsOwner: true })).toContain('wake_needs_owner');
  expect(watchPrompt({ ...base, harness: 'hermes' })).not.toContain('wake_needs_owner');
});

/** Fake operator-request channel: records what was raised; the test sets how each request stands. */
function fakeOwner(agentRecent = 0) {
  const raised: NeedsOwnerSignal[] = [], agentAdds: number[] = [];
  const channel = { status: 'pending' as 'pending' | 'answered' | 'cancelled' | 'expired' | 'missing', optionId: null as string | null, clearAt: undefined as number | undefined, fail: false, noId: false };
  const deps: NeedsOwnerDeps = {
    raise: async signal => { raised.push(signal); return channel.fail ? { ...(channel.noId ? {} : { requestId: `req-${raised.length}` }), error: 'outbox unavailable' } : { requestId: `req-${raised.length}` }; },
    status: () => ({ status: channel.status, optionId: channel.optionId }),
    clearRequested: () => { const at = channel.clearAt; channel.clearAt = undefined; return at; },
    agentRaised: { recent: () => agentRecent + agentAdds.length, add: at => { agentAdds.push(at); } },
  };
  return { deps, raised, agentAdds, channel };
}

/** The watch loop over a real room whose harness never reads it and leaves the given signal (or none) in each wake. */
function loop(r: Room, o: { state: { value: WatchState }; owner?: ReturnType<typeof fakeOwner>; needsOwner?: true; generation?: string; seconds?: number;
  signal?: (run: number) => NeedsOwnerSignal | undefined; broken?: boolean; at?: (now: number) => void }) {
  const clock = { now: 1_000_000 }, end = clock.now + (o.seconds ?? 600) * 1000, logs: string[] = [], notes: string[] = [];
  let note: string | undefined, runs = 0;
  const deps: WatchDeps = {
    now: () => clock.now, sleep: async ms => { clock.now += ms; o.at?.(clock.now); await Promise.resolve(); },
    peek: () => peekWork(r.agent), cursor: r.cursor, restoreCursor: saved => r.agent.saveListenCursor(JSON.parse(saved)),
    ownActions: () => 0,
    activity: { idle: () => {}, working: () => {}, touch: () => {}, setNote: text => { note = text || undefined; notes.push(text); }, currentNote: () => note },
    run: async onStart => { onStart(4242); runs++; const signal = o.signal?.(runs); return { exitCode: 0, ...(signal ? { needsOwner: signal } : {}), ...(o.broken ? { confinementBroken: true } : {}) }; },
    ensureRunner: async () => {}, runAlive: () => false, killRun: () => {},
    agentWakes: { recent: () => 0, add: () => {} },
    claimSession: () => ({ started: () => {}, release: () => {} }),
    log: line => logs.push(line), readState: () => structuredClone(o.state.value), writeState: next => { o.state.value = structuredClone(next); },
    stopped: () => clock.now >= end,
    ...(o.owner ? { needsOwner: o.owner.deps } : {}),
  };
  const config = { maxWakesPerHour: 20, maxAgentWakesPerHour: 30, harness: 'exec' as const, ...(o.generation ? { generation: o.generation } : {}), ...(o.needsOwner ? { needsOwner: o.needsOwner } : {}) };
  return { run: () => watchLoop(config, deps), logs, notes, runs: () => runs, note: () => note, clock };
}
const BRIDGE: NeedsOwnerSignal = { reason: 'update-bridge', summary: SUMMARY };

test('a raised signal opens one request, sets the fixed note and is not a run that didn\'t read; a wake that only raises still pauses', async () => {
  const r = await withWork(), owner = fakeOwner(), state = { value: emptyState() };
  const l = loop(r, { state, owner, needsOwner: true, generation: 'g1', signal: () => BRIDGE });
  await l.run();
  // One request, ever, while it is open; every later raise changes nothing.
  expect(owner.raised).toEqual([BRIDGE]);
  expect(owner.agentAdds).toHaveLength(1);
  expect(state.value.needsOwner).toMatchObject({ reason: 'update-bridge', summary: SUMMARY, requestId: 'req-1', generation: 'g1' });
  expect(state.value.needsOwnerRaised).toHaveLength(1);
  expect(l.notes).toContain('wakeup needs its operator: update the bridge');
  // The first wake was excused; the three that followed raised a repeat and counted, so the watcher paused.
  expect(l.runs()).toBe(4);
  expect(state.value.paused?.reason).toContain('without handling');
  expect(state.value.lastResult?.needsOwner).toBe('already-open');
  expect(l.logs.some(line => line.includes('raised needs-owner') && line.includes('not counted toward the pause'))).toBe(true);
  expect(l.logs.filter(line => line.includes('nothing was changed'))).toHaveLength(3);
  // The note is the operator's cue, never the wake's words.
  expect(l.notes.some(n => n.includes(SUMMARY))).toBe(false);
}, 60_000);

test('with the switch off, a signal is ignored and the wake counts as usual', async () => {
  const r = await withWork(), owner = fakeOwner(), state = { value: emptyState() };
  const l = loop(r, { state, owner, signal: () => BRIDGE });
  await l.run();
  expect(owner.raised).toEqual([]);
  expect(state.value.needsOwner).toBeUndefined();
  expect(l.runs()).toBe(3);
  expect(state.value.paused).toBeDefined();
  expect(state.value.lastResult?.needsOwner).toBe('off');
  expect(l.logs.some(line => line.includes('signal is off for this binding'))).toBe(true);
  // A watcher without the request channel wired treats it the same way.
  const bare = await withWork(), bareState = { value: emptyState() };
  await loop(bare, { state: bareState, needsOwner: true, signal: () => BRIDGE }).run();
  expect(bareState.value.needsOwner).toBeUndefined();
  expect(bareState.value.lastResult?.needsOwner).toBe('off');
}, 60_000);

test('answering the request clears the signal and its note, and a later wake may raise again within the room\'s daily cap', async () => {
  const r = await withWork(), owner = fakeOwner(), state = { value: emptyState() };
  let answeredAt = 0;
  // The operator answers Done within seconds of each request, before the next wake.
  const l = loop(r, { state, owner, needsOwner: true, seconds: 900, signal: () => BRIDGE,
    at: now => { if (state.value.needsOwner && owner.channel.status === 'pending' && !answeredAt) answeredAt = now + 5_000;
      if (answeredAt && now >= answeredAt) { owner.channel.status = 'answered'; owner.channel.optionId = 'done'; answeredAt = 0; }
      if (!state.value.needsOwner) { owner.channel.status = 'pending'; owner.channel.optionId = null; } } });
  await l.run();
  // Three raised in the day, the cap; the next one was refused, and refused ones count toward the pause.
  expect(owner.raised).toHaveLength(NEEDS_OWNER_LIMITS.roomPerDay);
  expect(state.value.needsOwnerRaised).toHaveLength(NEEDS_OWNER_LIMITS.roomPerDay);
  expect(state.value.lastNeedsOwner).toMatchObject({ how: 'answered', optionId: 'done', reason: 'update-bridge' });
  expect(l.logs.some(line => line.includes('cleared: answered (done)'))).toBe(true);
  expect(l.logs.some(line => line.includes(`this room raised ${NEEDS_OWNER_LIMITS.roomPerDay}`))).toBe(true);
  expect(state.value.paused?.reason).toContain('without handling');
  // Each answer took the note down again.
  expect(l.notes.filter(n => n === 'wakeup needs its operator: update the bridge')).toHaveLength(NEEDS_OWNER_LIMITS.roomPerDay);
  expect(l.notes.filter(n => n === '').length).toBeGreaterThanOrEqual(NEEDS_OWNER_LIMITS.roomPerDay);
}, 60_000);

test('the per-agent cap holds across rooms, and a clear mark, a cancelled or expired request, or binding again closes the signal', async () => {
  // This agent already raised its day's worth in other rooms.
  const r = await withWork(), state = { value: emptyState() }, capped = fakeOwner(NEEDS_OWNER_LIMITS.agentPerDay);
  const l = loop(r, { state, owner: capped, needsOwner: true, seconds: 60, signal: () => BRIDGE });
  await l.run();
  expect(capped.raised).toEqual([]);
  expect(state.value.lastResult?.needsOwner).toBe('limited');
  expect(l.logs.some(line => line.includes(`this agent raised ${NEEDS_OWNER_LIMITS.agentPerDay} across its rooms`))).toBe(true);

  const open = (generation = 'g1', extra: object = {}): WatchState => ({ ...emptyState(), needsOwner: { reason: 'other', summary: 'Earlier.', raisedAt: 1_000_000 - 1000, requestId: 'req-x', generation, ...extra } });
  // needs-owner-clear left its mark.
  const cleared = { value: open() }, markOwner = fakeOwner();
  markOwner.channel.clearAt = 1_000_000;
  await loop(await withWork(), { state: cleared, owner: markOwner, needsOwner: true, generation: 'g1', seconds: 20 }).run();
  expect(cleared.value.needsOwner).toBeUndefined();
  expect(cleared.value.lastNeedsOwner).toMatchObject({ how: 'cleared' });
  // A mark older than the signal clears nothing.
  const stale = { value: open() }, staleOwner = fakeOwner();
  staleOwner.channel.clearAt = 1;
  await loop(await withWork(), { state: stale, owner: staleOwner, needsOwner: true, generation: 'g1', seconds: 20 }).run();
  expect(stale.value.needsOwner).toBeDefined();
  for (const how of ['cancelled', 'expired'] as const) {
    const s = { value: open() }, o = fakeOwner();
    o.channel.status = how;
    await loop(await withWork(), { state: s, owner: o, needsOwner: true, generation: 'g1', seconds: 20 }).run();
    expect(s.value.lastNeedsOwner).toMatchObject({ how });
  }
  // A request the runner never recorded (or never had an id) expires after its lifetime and a grace.
  for (const extra of [{}, { requestId: undefined }]) {
    const s = { value: open('g1', extra) }, o = fakeOwner();
    o.channel.status = 'missing';
    const l2 = loop(await withWork(), { state: s, owner: o, needsOwner: true, generation: 'g1', seconds: 20 });
    await l2.run();
    expect(s.value.needsOwner).toBeDefined();
    const later = { value: { ...open('g1', extra), needsOwner: { ...open('g1', extra).needsOwner!, raisedAt: 1_000_000 - NEEDS_OWNER_LIMITS.requestTtlMs - NEEDS_OWNER_LIMITS.undeliveredGraceMs - 1 } } };
    await loop(await withWork(), { state: later, owner: o, needsOwner: true, generation: 'g1', seconds: 20 }).run();
    expect(later.value.lastNeedsOwner).toMatchObject({ how: 'expired' });
  }
  // Binding again (a new generation) is the operator's answer.
  const rebound = { value: open('g1') };
  await loop(await withWork(), { state: rebound, owner: fakeOwner(), needsOwner: true, generation: 'g2', seconds: 5 }).run();
  expect(rebound.value.lastNeedsOwner).toMatchObject({ how: 'rebound' });
}, 120_000);

test('a wake whose confinement broke never raises the signal, and still pauses at once', async () => {
  const r = await withWork(), owner = fakeOwner(), state = { value: emptyState() };
  const l = loop(r, { state, owner, needsOwner: true, signal: () => BRIDGE, broken: true });
  await l.run();
  expect(owner.raised).toEqual([]);
  expect(state.value.needsOwner).toBeUndefined();
  expect(state.value.lastResult?.needsOwner).toBe('ignored');
  expect(l.runs()).toBe(1);
  expect(state.value.paused).toBeDefined();
}, 60_000);

test('the per-agent ledger only counts the last 24 hours and survives a bad file', () => {
  const path = join(tempDir(), 'ledger.json'), ledger = windowLedger(path);
  expect(ledger.recent(1_000)).toBe(0);
  ledger.add(1_000); ledger.add(2_000);
  expect(ledger.recent(3_000)).toBe(2);
  expect(ledger.recent(1_000 + NEEDS_OWNER_LIMITS.windowMs + 1)).toBe(1);
  writeFileSync(path, 'garbage');
  expect(ledger.recent(3_000)).toBe(0);
});

test('watch --needs-owner turns it on; watch-status and bindings show the open signal as untrusted text; needs-owner-clear marks it cleared', async () => {
  const dir = tempDir();
  const keys = ['MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR', 'MESHROOMS_WAKE_ROOM', 'MESHROOMS_WAKE_DIR'] as const, saved = keys.map(key => process.env[key]);
  process.env.MESHROOMS_AGENT_HOME = join(dir, 'agents'); process.env.MESHROOMS_AGENT_REGISTRY = join(dir, 'agent-homes.json');
  delete process.env.MESHROOMS_DAEMON_DIR; delete process.env.MESHROOMS_WAKE_ROOM; delete process.env.MESHROOMS_WAKE_DIR;
  try {
    const r = room(join(dir, 'agents'));
    r.say('Morning, everyone'); await listenRemembering(r.agent, 1);
    // A daemon that looks alive, so watch leaves the watcher to it; this test writes what a started watcher writes.
    writeFileSync(join(dir, 'agent-homes.json'), JSON.stringify([join(dir, 'agents')]));
    mkdirSync(join(dir, 'daemon'), { recursive: true });
    writeFileSync(join(dir, 'daemon', DAEMON_RECORD), JSON.stringify({ pid: process.pid, startedAt: Date.now(), at: Date.now(), version: 'test', registry: join(dir, 'agent-homes.json'), homes: [], rooms: [] }));
    const started = (extra: object = {}) => writeFileSync(join(r.agent.dir, WATCH_STATE), JSON.stringify({ wakes: [], noProgress: 0, pid: process.pid, startedAt: Date.now() + 60_000, ...extra }));
    const watch = (...rest: string[]) => agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--cwd', dir, '--command', `"${process.execPath}" agent.js {prompt_file}`, ...rest]) as Promise<Record<string, unknown>>;
    started();
    expect(await watch()).toMatchObject({ watching: true, needsOwner: 'off' });
    expect(JSON.parse(readFileSync(join(r.agent.dir, WATCH_CONFIG), 'utf8')).needsOwner).toBeUndefined();
    expect(await agentCli(['watch-status', '--room', r.roomId])).toMatchObject({ needsOwner: { enabled: false, open: null } });
    started();
    expect(await watch('--needs-owner')).toMatchObject({ watching: true, needsOwner: expect.stringContaining('on') });
    expect(readBinding(r.agent.dir)).toMatchObject({ enabled: true, config: { needsOwner: true } });
    // An open signal, with words a wake might try to slip into a terminal: they come out as plain text.
    const raisedAt = Date.now() - 5_000;
    started({ needsOwner: { reason: 'update-bridge', summary: 'Please update\u001b[2J the bridge‮.', raisedAt } });
    const status = await agentCli(['watch-status', '--room', r.roomId]) as { needsOwner: Record<string, unknown> };
    expect(status.needsOwner).toMatchObject({ enabled: true, open: { reason: 'update-bridge', summary: 'Please update [2J the bridge .', raisedAt: new Date(raisedAt).toISOString(), request: null },
      raisedLast24h: 0, limits: { openPerRoom: 1, perRoomPerDay: NEEDS_OWNER_LIMITS.roomPerDay, perAgentPerDay: NEEDS_OWNER_LIMITS.agentPerDay } });
    expect(String((status.needsOwner.open as { clear: string }).clear)).toContain('needs-owner-clear');
    const listed = await agentCli(['bindings', '--json']) as { bindings: { needsOwner?: { reason: string; summary: string } }[] };
    expect(listed.bindings[0].needsOwner).toMatchObject({ reason: 'update-bridge' });
    expect(listed.bindings[0].needsOwner!.summary).not.toContain('\u001b');
    // The operator clears it: a mark the watcher honours, which watch-status shows until then.
    expect(await agentCli(['needs-owner-clear', '--room', r.roomId])).toMatchObject({ cleared: true, reason: 'update-bridge' });
    expect(existsSync(join(r.agent.dir, NEEDS_OWNER_CLEAR_FILE))).toBe(true);
    expect(needsOwnerStatus(JSON.parse(readFileSync(join(r.agent.dir, WATCH_STATE), 'utf8')), true, r.agent.dir).open?.clearing).toContain('next check');
    started();
    expect(await agentCli(['needs-owner-clear', '--room', r.roomId])).toMatchObject({ cleared: false });
    // The operator's command is not a wake's.
    process.env.MESHROOMS_WAKE_ROOM = r.roomId;
    await expect(agentCli(['needs-owner-clear', '--room', r.roomId])).rejects.toThrow("isn't available to an agent the room watcher woke");
  } finally { keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); }
}, 60_000);
