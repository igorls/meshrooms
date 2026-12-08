// The bridge folds decisions as browsers do, with the same close rule, and keeps its own change bookkeeping by member
// and id.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { castVote, foldDecisions, openDecision, reviseDecision, COMPACT_DECISIONS_AT, type DecisionBody, type VoteBody } from '../../src/browser/decisions';
import { BrowserAgent, compactDecisionLog } from '../browser-agent';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const roomId = crypto.randomUUID();
const [A, B, E, F] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const dev = (m: string) => m.replace(/-/g, '').slice(0, 8).padEnd(64, '0');
const author = (m: string) => ({ roomId, deviceId: dev(m), memberId: m });
const room = { ownerId: A, members: [A, B, E, F].map(id => ({ id, role: 'human' as const })), former: [] };
type Op = DecisionBody | VoteBody;

function agentWith(ops: Op[], members: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), 'mr-bridge-close-')); dirs.push(home);
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  mkdirSync(agent.dir, { recursive: true });
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(members));
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify(ops.map((body, i) => ({ body, signature: 's', seq: i + 1 }))));
  return agent;
}

test('a bridge and a browser fold the same operations to the same decisions under the close rule', () => {
  const opened = { ...openDecision({ ...author(B), question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500 };
  const d0 = foldDecisions([opened], room)[0]!;
  const votes = [A, B, E].map((m, i) => ({ ...castVote(author(m), d0, 'o1'), at: 600 + i }));
  const close = { ...reviseDecision(author(B), foldDecisions([opened, ...votes], room)[0]!, { close: true }), at: 700 };
  const ops: Op[] = [opened, ...votes, close];
  expect(agentWith(ops, { memberId: A, ...room, devices: [] }).decisions()).toEqual(foldDecisions(ops, room));
  expect(foldDecisions(ops, room)[0]).toMatchObject({ state: 'closed', verified: true, uncounted: 0 });
  // E changes their vote after B's close counted it: the close no longer pins E's latest vote, on both.
  const late = { ...castVote(author(E), d0, 'o2', '', 2), at: 800 };
  const after: Op[] = [...ops, late];
  expect(agentWith(after, { memberId: A, ...room, devices: [] }).decisions()).toEqual(foldDecisions(after, room));
  expect(foldDecisions(after, room)[0]!.state).toBe('open');
});

test('the bridge’s own change bookkeeping goes by member and id: another member’s operation carrying the same id is not this device’s change', () => {
  const opened = { ...openDecision({ ...author(B), question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500 };
  const id = crypto.randomUUID();
  const theirs = { ...castVote(author(E), foldDecisions([opened], room)[0]!, 'o1'), id, at: 600 };
  const agent = agentWith([opened, theirs], { memberId: A, members: [], devices: [] });
  expect(agent.madeDecisionOp(id)).toBe(false);
  const mine = { ...theirs, deviceId: dev(A), memberId: A };
  expect(agent.madeDecisionOp(id, [{ body: mine, signature: 's', seq: 1 }])).toBe(true);
  // Compaction drops this member's older vote, while another member's operation under the same id stays: the drop is
  // still recorded, so the request is never signed again.
  const d0 = foldDecisions([opened], room)[0]!;
  const older = { ...castVote(author(A), d0, 'o1'), id: crypto.randomUUID(), at: 610 };
  const newer = { ...castVote(author(A), d0, 'o2', '', 2), at: 620 };
  const twin = { ...castVote(author(E), d0, 'o2', '', 3), id: older.id, at: 630 };
  const filler = Array.from({ length: COMPACT_DECISIONS_AT }, (_, i) => ({ body: { ...openDecision({ ...author(F), question: `Q${i}`, options: ['a', 'b'] }), at: 700 + i }, signature: 's', seq: 10 + i }));
  const log = [opened, older, newer, twin].map((body, i) => ({ body, signature: 's', seq: i + 1 }));
  const next = compactDecisionLog(agent, [...log, ...filler], A);
  expect(next.some(p => p.body === older)).toBe(false);
  expect(next.some(p => p.body === twin)).toBe(true);
  expect(agent.compactedDecisionIds().has(older.id)).toBe(true);
  expect(agent.madeDecisionOp(older.id, next)).toBe(true);
});

test('a close counting a voter under a vote id they never signed: open where the voter has a vote held, and closed but not checked where none is, on the bridge as on a browser', () => {
  const opened = { ...openDecision({ ...author(A), question: 'Ship v2?', options: ['Yes', 'No'] }), at: 500 };
  const d0 = foldDecisions([opened], room)[0]!;
  const vA = { ...castVote(author(A), d0, 'o2'), at: 600 }, vB = { ...castVote(author(B), d0, 'o1'), at: 610 }, vE = { ...castVote(author(E), d0, 'o1'), at: 620 };
  const d1 = foldDecisions([opened, vA, vB, vE], room)[0]!;
  const forge = (counted: { vote: string; memberId: string; optionId: string }[], at: number) => ({
    ...reviseDecision(author(A), d1, { close: true }), id: crypto.randomUUID(), at, counted,
    outcome: { result: 'decided' as const, optionIds: ['o2'], tally: { o1: 0, o2: counted.length }, voters: counted.length, people: 4 },
  });
  // B has a vote held: the close is set aside. F has none: it stands, marked as not checked.
  const forged = forge([{ vote: vA.id, memberId: A, optionId: 'o2' }, { vote: crypto.randomUUID(), memberId: B, optionId: 'o2' }], 700);
  const ops: Op[] = [opened, vA, vB, vE, forged];
  const browser = foldDecisions(ops, room);
  expect(agentWith(ops, { memberId: A, ...room, devices: [] }).decisions()).toEqual(browser);
  expect(browser[0]).toMatchObject({ state: 'open', tally: { tally: { o1: 2, o2: 1 } } });
  const opened2 = { ...openDecision({ ...author(A), question: 'Lunch?', options: ['a', 'b'] }), at: 800 };
  const d2 = foldDecisions([opened2], room)[0]!;
  const vA2 = { ...castVote(author(A), d2, 'o2'), at: 810 };
  const unheld = { ...reviseDecision(author(A), foldDecisions([opened2, vA2], room)[0]!, { close: true }), id: crypto.randomUUID(), at: 900,
    counted: [{ vote: vA2.id, memberId: A, optionId: 'o2' }, { vote: crypto.randomUUID(), memberId: F, optionId: 'o2' }],
    outcome: { result: 'decided' as const, optionIds: ['o2'], tally: { o1: 0, o2: 2 }, voters: 2, people: 4 } };
  const ops2: Op[] = [opened2, vA2, unheld];
  const browser2 = foldDecisions(ops2, room);
  expect(agentWith(ops2, { memberId: A, ...room, devices: [] }).decisions()).toEqual(browser2);
  expect(browser2[0]).toMatchObject({ state: 'closed', verified: false, outcome: unheld.outcome });
});
