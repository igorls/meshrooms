/**
 * Wakes across rooms and sessions, end to end through the real wake path: watchLoop with the real session ledger,
 * prompt, runProgram, harnessInvocation and readHarnessOutput, and a fake harness that is a Bun script (run by
 * process.execPath, so it runs the same on Windows). The fake reads the prompt, "listens" by moving the agent's cursor,
 * replies with the request ids the prompt gives, and logs every delivery. The clock is fake: only the harness runs take
 * real time.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUSY_NOTE, LEDGER_LOCK_MAX_AGE_MS, WATCH_TIMING, emptyState, sessionKey, watchLoop, type WatchState,
} from '../agent-watch';
import { peekWork } from '../browser-agent';
import { cleanupCoalesceDirs, deliveries, exec, machine, type Delivery } from './bridge-coalesce-kit';

afterEach(cleanupCoalesceDirs);

test('coalesce production timing defaults stay unchanged', () => {
  expect(WATCH_TIMING).toEqual({
    pollMs: 1_000,
    heartbeatMs: 15_000,
    runnerCheckMs: 60_000,
    backoffMs: 30_000,
    maxNoProgress: 3,
    busyRetryMs: 5 * 60_000,
    pausedRetryMs: 15 * 60_000,
    runTimeoutMs: 20 * 60_000,
    orphanGraceMs: 60_000,
    maxOffers: 2,
  });
  expect(LEDGER_LOCK_MAX_AGE_MS).toBe(30_000);
});

test('a burst of events while the session is held elsewhere: one pending offer, nothing pushed into it, no work lost', async () => {
  const m = machine(), r = m.room(), lease = join(m.base, 'lease');
  writeFileSync(lease, 'held by a desktop chat');
  r.control({ lease });
  const first = Array.from({ length: 5 }, (_, i) => r.say(`@Wren question ${i}`));
  // More arrive while it is held; the owner lets go at 2 minutes (the harness itself is the only signal).
  let more: string[] = [];
  m.hooks.push(() => { if (!more.length && m.clock.now >= 1_000_000 + 30_000) more = Array.from({ length: 5 }, (_, i) => r.say(`@Wren and ${i}`)); });
  m.hooks.push(() => { if (m.clock.now >= 1_000_000 + 120_000 && existsSync(lease)) unlinkSync(lease); });
  const w = m.watcher(r, { until: m.at(400) });
  // While it is held (at 200 s): one offer refused, nothing delivered or consumed, no obligation lost.
  let during: { sent: Delivery[]; owned: boolean; note?: string; state: WatchState; pending: string[] } | undefined;
  m.hooks.push(() => { if (!during && m.clock.now >= 1_000_000 + 200_000) during = { sent: deliveries(m.shared), owned: !!w.ledger.read().owned, note: r.agent.activity()?.note,
    state: structuredClone(w.state.value), pending: peekWork(r.agent).addressed }; });
  await watchLoop(exec, w.deps);
  expect(during!.sent).toEqual([expect.objectContaining({ refused: true })]);
  expect(during!.owned).toBe(true);
  expect(during!.note).toBe(BUSY_NOTE);
  expect(during!.state).toMatchObject({ noProgress: 0, busy: true });
  expect(during!.state.offer).toBeUndefined();
  expect(Object.keys(during!.state.obligations ?? {})).toEqual([]);
  expect(during!.pending.sort()).toEqual([...first, ...more].sort());
  // Released: exactly one more offer, which takes in everything that waited, each answered once.
  const sent = deliveries(m.shared);
  expect(sent).toHaveLength(2);
  expect(sent[1].replied!.sort()).toEqual([...first, ...more].sort());
  for (const id of [...first, ...more]) expect(r.replies(id)).toBe(1);
}, 60_000);

test('an owner that is idle but holds its lease still refuses: the offer is eligible again only after it lets go', async () => {
  const m = machine(), r = m.room(), lease = join(m.base, 'lease');
  writeFileSync(lease, 'an idle chat window');
  r.control({ lease });
  const mention = r.say('@Wren are you there?');
  const w = m.watcher(r, { until: m.at(620) });
  // The lease is held for 7 minutes: the offers at 0 and 5 minutes are refused by the harness itself.
  m.hooks.push(() => { if (m.clock.now >= 1_000_000 + 420_000 && existsSync(lease)) unlinkSync(lease); });
  await watchLoop(exec, w.deps);
  const sent = deliveries(m.shared);
  expect(sent.filter(d => d.refused)).toHaveLength(2);
  expect(sent.filter(d => d.replied)).toEqual([expect.objectContaining({ replied: [mention] })]);
  expect(r.replies(mention)).toBe(1);
  expect(w.state.value.noProgress).toBe(0);
}, 60_000);

test('two rooms bound to one session: one wake at a time, each confined to its own room, and both served, a flooding room no faster than in turn', async () => {
  const m = machine(), a = m.room(), b = m.room();
  // Room A floods: every wake of A sees more mentions arrive in A while it runs.
  a.control({ flood: 2, sleepMs: 50 }); b.control({ sleepMs: 50 });
  const aMentions = [a.say('@Wren in A')], bMention = b.say('@Wren in B');
  let stop = false;
  const wa = m.watcher(a, { until: () => stop || m.clock.now > 1_000_000 + 3_600_000 }), wb = m.watcher(b, { until: () => stop || m.clock.now > 1_000_000 + 3_600_000 });
  m.hooks.push(() => { if (deliveries(m.shared).filter(d => d.room === a.roomId).length >= 4) stop = true; });
  await Promise.all([watchLoop(exec, wa.deps), watchLoop(exec, wb.deps)]);
  const sent = deliveries(m.shared);
  // Never two at once, across rooms.
  expect(sent.some(d => d.overlap)).toBe(false);
  // Each wake ran for its own room only: the room it was woken for is the room it read and answered.
  for (const d of sent) for (const id of d.replied ?? []) expect((d.room === a.roomId ? a : b).agent.messages().some(msg => msg.packet.body.id === id)).toBe(true);
  // B was served after at most one of A's wakes, however much A keeps getting.
  const order = sent.map(d => d.room);
  expect(order.indexOf(b.roomId)).toBeGreaterThanOrEqual(0);
  expect(order.indexOf(b.roomId)).toBeLessThanOrEqual(1);
  expect(b.replies(bMention)).toBe(1);
  expect(a.replies(aMentions[0])).toBe(1);
}, 60_000);

test('an exec command that names its room ({room}, as a Grok Bot\'s grok wake does) gives each room its own queue: B\'s wake doesn\'t wait for A\'s', async () => {
  // Reproduces a box run: one Grok Bot in two rooms, A's routine slow; B's webhook waited 43.9 s for A's run to end.
  const served = async (command: string, expectOverlap: boolean) => {
    const m = machine(), a = m.room(), b = m.room();
    const bStarted = join(m.shared, 'b-started');
    if (expectOverlap) {
      // Hold A open until B actually starts (rather than a fixed long sleep), proving overlap deterministically without wasting wall time.
      a.control({ waitFile: bStarted, waitMaxMs: 10_000 });
      b.control({ startedFile: bStarted });
    } else {
      a.control({ sleepMs: 150 });
      b.control({});
    }
    const aMention = a.say('@Wren in A'), bMention = b.say('@Wren in B');
    const full = command.replace('SCRIPT', m.script);
    const wa = m.watcher(a, { until: () => deliveries(m.shared).length >= 2 || m.clock.now > 1_000_000 + 3_600_000, command: full });
    const wb = m.watcher(b, { until: () => deliveries(m.shared).length >= 2 || m.clock.now > 1_000_000 + 3_600_000, command: full });
    // A starts first and is mid-run when B's watcher asks for the session.
    const aLoop = watchLoop(exec, wa.deps);
    while (!existsSync(join(m.shared, 'busy'))) await new Promise(done => setTimeout(done, 10));
    await Promise.all([aLoop, watchLoop(exec, wb.deps)]);
    expect(a.replies(aMention)).toBe(1);
    expect(b.replies(bMention)).toBe(1);
    const sent = deliveries(m.shared), ofA = sent.find(d => d.room === a.roomId)!, ofB = sent.find(d => d.room === b.roomId)!;
    return { aKey: sessionKey(wa.config), bKey: sessionKey(wb.config), bStartedBeforeAEnded: ofB.startedAt! < ofA.endedAt! };
  };
  const own = await served(`"${process.execPath}" "SCRIPT" {prompt_file} --room {room}`, true);
  expect(own.aKey).not.toBe(own.bKey);
  expect(own.bStartedBeforeAEnded).toBe(true);
  // A command without {room} is one session for every room still: B waits its turn.
  const shared = await served(`"${process.execPath}" "SCRIPT" {prompt_file}`, false);
  expect(shared.aKey).toBe(shared.bKey);
  expect(shared.bStartedBeforeAEnded).toBe(false);
}, 60_000);

test('events that arrive during a wake are covered by exactly one follow-up wake', async () => {
  const m = machine(), r = m.room();
  // The wake reads the room, then five more mentions arrive before it ends; after that, none.
  r.control({ during: 5 });
  const mention = r.say('@Wren first');
  const w = m.watcher(r, { until: m.at(600) });
  await watchLoop(exec, w.deps);
  const sent = deliveries(m.shared);
  expect(sent).toHaveLength(2);
  expect(sent[0].replied).toEqual([mention]);
  expect(sent[1].replied).toHaveLength(5);
  expect(peekWork(r.agent).work).toBe(false);
}, 60_000);

test('unbinding or binding again while a wake runs: the old binding\'s outcome never touches the new binding\'s state', async () => {
  const m = machine(), r = m.room();
  const mention = r.say('@Wren can you look?');
  // The binding is replaced while the run is in progress, and the run then fails.
  let rebound = false;
  r.control({ exitCode: 1, noReply: true });
  const before = { ...emptyState(), noProgress: 1, wakes: [] as number[] };
  const old = m.watcher(r, { until: m.at(600), generation: 'g1', state: { value: before }, fenced: () => rebound ? 'the room was bound again' : undefined });
  const run = old.deps.run;
  old.deps.run = async (onStart, offer) => { const out = await run(onStart, offer); rebound = true; return out; };
  await watchLoop({ ...exec, generation: 'g1' }, old.deps, { ...WATCH_TIMING, pollMs: 10_000, heartbeatMs: 300_000 });
  // Its counters and last result are untouched; its offer and run stay written down.
  expect(old.state.value.noProgress).toBe(0);
  expect(old.state.value.lastResult).toBeUndefined();
  expect(old.state.value.offer).toMatchObject({ generation: 'g1', items: [{ id: mention, kind: 'message' }] });
  expect(old.state.value.activeRun).toBeDefined();
  // The new binding's watcher settles that offer (read, failed, unanswered: offered again) and answers it once.
  r.control({});
  const next = m.watcher(r, { until: m.at(1200), generation: 'g2', state: { value: structuredClone(old.state.value) } });
  await watchLoop({ ...exec, generation: 'g2' }, next.deps, { ...WATCH_TIMING, pollMs: 10_000, heartbeatMs: 300_000 });
  expect(r.replies(mention)).toBe(1);
  expect(next.state.value).toMatchObject({ noProgress: 0 });
  expect(next.state.value.lastResult).toMatchObject({ exitCode: 0, progress: true });
}, 60_000);

test('a wake that fails after listening, or after answering part of its work, gets the rest offered again and never repeats an answer', async () => {
  const m = machine(), r = m.room();
  const first = r.say('@Wren first question'), second = r.say('@Wren second question');
  // First wake: reads both, answers the first, then fails. Its retry would send the first again, by the same id.
  r.control({ partial: true, exitCode: 1 });
  let wakes = 0;
  m.hooks.push(() => { const n = deliveries(m.shared).length; if (n !== wakes) { wakes = n; r.control({ resend: [first] }); } });
  const logs: string[] = [];
  const w = m.watcher(r, { until: m.at(600), logs });
  await watchLoop(exec, w.deps);
  const sent = deliveries(m.shared);
  expect(sent).toHaveLength(2);
  expect(sent[0].replied).toEqual([first]);
  // The second wake is told the first is answered, with the fixed id of each reply. Its retry sends the first reply
  // again anyway, under that id: the same message, not a second one.
  expect(sent[1].skip).toEqual([first]);
  expect(sent[1].offered!.sort()).toEqual([first, second].sort());
  expect(sent[1].replied).toEqual([second]);
  expect(sent[1].resent).toEqual([first]);
  expect(r.replies(first)).toBe(1);
  expect(r.replies(second)).toBe(1);
  expect(logs.some(line => line.includes('offered again'))).toBe(true);
  expect(w.state.value.obligations ?? {}).toEqual({});
  // Past its tries, unanswered work stays pending and flagged, never dropped.
  const g = m.room(), stuck = g.say('@Wren will you ever answer?');
  g.control({ exitCode: 1, noReply: true });
  const gw = m.watcher(g, { until: m.at(1800) });
  await watchLoop(exec, gw.deps, { ...WATCH_TIMING, pollMs: 10_000, heartbeatMs: 300_000 });
  expect(gw.state.value.obligations?.[stuck]).toMatchObject({ kind: 'message', offers: 2, flaggedAt: expect.any(Number) });
}, 60_000);

test('work offered again names what the failed wake did answer, a task or decision too, by counting answers from its first offer', async () => {
  const m = machine(), r = m.room(), message = crypto.randomUUID(), task = crypto.randomUUID();
  const w = m.watcher(r, { until: m.at(600) });
  let cursor = 'before', taskAnsweredAt: number | undefined;
  const offers: { items: string[]; answered: string[] }[] = [];
  w.deps.cursor = () => cursor;
  w.deps.restoreCursor = saved => { cursor = saved; };
  w.deps.peek = () => cursor === 'before' ? { admitted: true, work: true, state: 'addressed', addressed: [message], tasks: [task], decisions: [] }
    : { admitted: true, work: false, state: 'waiting', addressed: [], tasks: [], decisions: [] };
  w.deps.answered = (items, since) => items.filter(item => item.kind === 'task' && taskAnsweredAt !== undefined && taskAnsweredAt >= since).map(item => item.id);
  w.deps.run = async (_onStart, offer) => {
    offers.push({ items: offer!.items.map(item => item.id), answered: offer!.answered });
    cursor = 'after';
    // The first wake updates the task, then fails before replying to the message.
    if (offers.length === 1) { taskAnsweredAt = m.clock.now; return { exitCode: 1 }; }
    return { exitCode: 0 };
  };
  await watchLoop(exec, w.deps);
  expect(offers).toHaveLength(2);
  expect(offers[1].items.sort()).toEqual([message, task].sort());
  expect(offers[1].answered).toEqual([task]);
  expect(w.state.value.obligations ?? {}).toEqual({});
}, 60_000);
