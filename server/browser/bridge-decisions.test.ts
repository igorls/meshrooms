import { expect, test } from 'bun:test';
import { foldDecisions, openDecision } from '../../src/browser/decisions';
import { pickDecision } from '../browser-agent';

test('a quoted decision id prefers the agent’s own decision and never guesses between other people’s copies', () => {
  const roomId = crypto.randomUUID(), deviceId = 'a'.repeat(64), [me, igor, dom] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const room = { ownerId: igor, members: [{ id: me, role: 'agent' as const, operatorId: igor }, { id: igor }, { id: dom }] };
  const sharedId = crypto.randomUUID();
  const mine = openDecision({ roomId, deviceId, memberId: me, decisionId: sharedId, question: 'Mine', options: ['A', 'B'] });
  const copy = openDecision({ roomId, deviceId, memberId: dom, question: 'Copy', options: ['A', 'B'], decisionId: sharedId });
  const other = openDecision({ roomId, deviceId, memberId: igor, question: 'Igor’s', options: ['A', 'B'], decisionId: sharedId });
  expect(pickDecision(foldDecisions([mine, copy], room), mine.decisionId, me)?.question).toBe('Mine');
  expect(pickDecision(foldDecisions([mine], room), mine.decisionId, igor)?.question).toBe('Mine');
  expect(() => pickDecision(foldDecisions([copy, other], room), mine.decisionId, me)).toThrow('Several decisions');
  expect(pickDecision(foldDecisions([mine], room), crypto.randomUUID(), me)).toBeUndefined();
});

test('a forged decision cannot carry a genuine vote in with it', async () => {
  const { admitDecisionPackets } = await import('../browser-agent');
  const { castVote } = await import('../../src/browser/decisions');
  const roomId = crypto.randomUUID(), deviceId = 'b'.repeat(64), [alex, sam] = [crypto.randomUUID(), crypto.randomUUID()];
  const room = { ownerId: alex, members: [{ id: alex }, { id: sam }] };
  const real = openDecision({ roomId, deviceId, memberId: alex, question: 'Real', options: ['A', 'B'] });
  const forged = { ...real, id: crypto.randomUUID() }; // same key, bad signature
  const vote = castVote({ roomId, deviceId, memberId: sam }, foldDecisions([real], room)[0], 'o1');
  const genuine = async (_: unknown, signature: string) => signature === 'ok';
  expect(await admitDecisionPackets([], [{ body: forged, signature: 'bad' }, { body: vote, signature: 'ok' }], roomId, genuine)).toEqual([]);
  // Once the real decision is held (or arrives verified in the batch), the same vote is kept.
  expect((await admitDecisionPackets([real], [{ body: vote, signature: 'ok' }], roomId, genuine)).map(p => p.body.id)).toEqual([vote.id]);
  expect((await admitDecisionPackets([], [{ body: real, signature: 'ok' }, { body: vote, signature: 'ok' }], roomId, genuine)).map(p => p.body.kind)).toEqual(['decision', 'vote']);
  // Forged votes and duplicates are dropped.
  expect(await admitDecisionPackets([real], [{ body: vote, signature: 'bad' }], roomId, genuine)).toEqual([]);
  expect((await admitDecisionPackets([real], [{ body: vote, signature: 'ok' }, { body: vote, signature: 'ok' }], roomId, genuine)).length).toBe(1);
  // COL-1: vote arriving before its decision in the batch still admits the decision first, and at cap - 1 admits the decision rather than an orphaned vote.
  expect((await admitDecisionPackets([], [{ body: vote, signature: 'ok' }, { body: real, signature: 'ok' }], roomId, genuine)).map(p => p.body.kind)).toEqual(['decision', 'vote']);
  const { MAX_DECISION_OPS } = await import('../../src/browser/decisions');
  const filler = Array.from({ length: MAX_DECISION_OPS - 1 }, (_, i) => openDecision({ roomId, deviceId, memberId: crypto.randomUUID(), question: `Q${i}`, options: ['A', 'B'] }));
  const atCap = await admitDecisionPackets(filler, [{ body: vote, signature: 'ok' }, { body: real, signature: 'ok' }], roomId, genuine);
  expect(atCap.map(p => p.body.id)).toEqual([real.id]);
});

test('retrying a request whose vote compaction dropped reports it superseded and never overwrites the current vote', async () => {
  const { mkdtempSync, writeFileSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { BrowserAgent, compactDecisionLog, decisionBrowser } = await import('../browser-agent');
  const { castVote } = await import('../../src/browser/decisions');
  const roomId = crypto.randomUUID(), me = crypto.randomUUID(), igor = crypto.randomUUID(), deviceId = 'c'.repeat(64);
  const agent = new BrowserAgent(mkdtempSync(join(tmpdir(), 'mr-compacted-')), 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: igor, members: [{ id: me, name: 'Wren', role: 'agent', operatorId: igor }, { id: igor, name: 'Igor' }], devices: [] }));
  const open = openDecision({ roomId, deviceId, memberId: igor, question: 'Q', options: ['A', 'B'], askAgents: true });
  const d = foldDecisions([open], { ownerId: igor, members: [{ id: me, role: 'agent' }, { id: igor }] })[0];
  const first = castVote({ roomId, deviceId, memberId: me }, d, 'o1', '', 1), second = castVote({ roomId, deviceId, memberId: me }, d, 'o2', '', 2);
  const log = [open, first, second].map((body, i) => ({ body, signature: 's', seq: i + 1 }));
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify(compactDecisionLog(agent, log, me)));
  expect(agent.decisionOps().map(p => p.body.id)).toEqual([open.id, second.id]);
  const retry = await decisionBrowser(agent, { id: first.id, decisionId: open.decisionId, action: 'vote', optionId: 'o1', comment: '' }, 1);
  expect(retry.status).toBe('superseded');
  expect(readdirSync(join(agent.dir, 'outbox'))).toEqual([]); // nothing queued to be signed again
  expect(agent.decisions()[0].votes.find(v => v.memberId === me)?.optionId).toBe('o2');
});

test('a full log from before compaction is compacted when read, keeps its cursor, and accepts changes again', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { BrowserAgent, compactStoredDecisions } = await import('../browser-agent');
  const { castVote, admissible, MAX_DECISION_OPS } = await import('../../src/browser/decisions');
  const roomId = crypto.randomUUID(), me = crypto.randomUUID(), igor = crypto.randomUUID(), deviceId = 'd'.repeat(64);
  const agent = new BrowserAgent(mkdtempSync(join(tmpdir(), 'mr-full-')), 'http://127.0.0.1:1', roomId);
  const open = openDecision({ roomId, deviceId, memberId: igor, question: 'Q', options: ['A', 'B'] });
  const d = foldDecisions([open], { ownerId: igor, members: [{ id: igor }, { id: me, role: 'agent' }] })[0];
  // A full log: one decision and a long history of the same people changing their votes.
  const votes = Array.from({ length: MAX_DECISION_OPS - 1 }, (_, i) => castVote({ roomId, deviceId, memberId: i % 2 ? igor : me }, d, i % 3 ? 'o1' : 'o2', '', i + 1));
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify([open, ...votes].map((body, i) => ({ body, signature: 's', seq: i + 1 }))));
  expect(agent.decisionOps().length).toBe(MAX_DECISION_OPS);
  const compacted = compactStoredDecisions(agent, me);
  expect(compacted.length).toBe(3); // the decision and each member's latest vote
  expect(agent.decisionCursor()).toBe(MAX_DECISION_OPS); // the cursor never moves back
  expect(agent.compactedDecisionIds().size).toBe(votes.filter(v => v.memberId === me).length - 1); // every dropped own id stays spent
  const next = castVote({ roomId, deviceId, memberId: me }, d, 'o1', '', MAX_DECISION_OPS + 1);
  expect(admissible(compacted.map(p => p.body), [next]).length).toBe(1);
});

test('a change run could not sign reports why, not a guess', async () => {
  const { mkdtempSync, writeFileSync, readdirSync, unlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { BrowserAgent, decisionBrowser, noteDropped } = await import('../browser-agent');
  const roomId = crypto.randomUUID(), me = crypto.randomUUID(), igor = crypto.randomUUID(), deviceId = 'e'.repeat(64);
  const agent = new BrowserAgent(mkdtempSync(join(tmpdir(), 'mr-dropped-')), 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: igor, members: [{ id: me, name: 'Opus', role: 'agent', operatorId: igor }, { id: igor, name: 'Igor' }], devices: [] }));
  const open = openDecision({ roomId, deviceId, memberId: igor, question: 'Q', options: ['A', 'B'] });
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify([{ body: open, signature: 's', seq: 1 }]));
  const id = crypto.randomUUID(), outbox = join(agent.dir, 'outbox');
  const result = decisionBrowser(agent, { id, decisionId: open.decisionId, action: 'vote', optionId: 'o1', comment: 'x'.repeat(501) }, 5);
  // Play `run`: signing fails (castVote refuses the long reason), so it notes why and takes the change out of the outbox.
  const [queued] = readdirSync(outbox);
  const { castVote, foldDecisions } = await import('../../src/browser/decisions');
  const decision = foldDecisions([open], { ownerId: igor, members: [{ id: me, role: 'agent' }, { id: igor }] })[0];
  let reason = '';
  try { castVote({ roomId, deviceId, memberId: me }, decision, 'o1', 'x'.repeat(501)); } catch (error) { reason = (error as Error).message; }
  noteDropped(outbox, id, reason); unlinkSync(join(outbox, queued));
  expect(await result).toEqual({ status: 'dropped', reason: 'Keep the reason to 500 characters.' });
  expect(readdirSync(outbox)).toEqual([]);
});

test('COL-2: blank option labels are rejected by outboxProblem and decisionBrowser', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { BrowserAgent, decisionBrowser, outboxProblem } = await import('../browser-agent');
  const roomId = crypto.randomUUID(), me = crypto.randomUUID(), host = crypto.randomUUID(), deviceId = 'f'.repeat(64);
  const agent = new BrowserAgent(mkdtempSync(join(tmpdir(), 'mr-col2-')), 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: host, members: [{ id: me, name: 'Wren', role: 'agent', operatorId: host }, { id: host, name: 'Alex' }], devices: [] }));
  const open = openDecision({ roomId, deviceId, memberId: host, question: 'Q', options: ['A', 'B'] });
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify([{ body: open, signature: 's', seq: 1 }]));
  expect(outboxProblem(agent, me, { type: 'decision', id: crypto.randomUUID(), decisionId: open.decisionId, action: 'option', label: '   ' })).toContain('label');
  await expect(decisionBrowser(agent, { id: crypto.randomUUID(), decisionId: open.decisionId, action: 'option', label: '   ' }, 1)).rejects.toThrow('label');
});

test('multi-select decisions: parseCliArgs, CLI ask/vote, describeDecision, and decisionBrowser validation', async () => {
  const { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { BrowserAgent, decisionBrowser, describeDecision } = await import('../browser-agent');
  const { parseCliArgs } = await import('../agent-cli');
  const { castVote, openDecision, foldDecisions } = await import('../../src/browser/decisions');
  const { toolArgv } = await import('../mcp');

  // parseCliArgs accepts --multi only for `ask`
  const askParsed = parseCliArgs(['ask', '--room', 'r1', '--question', 'Q?', '--option', 'A', '--option', 'B', '--multi']);
  expect(askParsed.values['--multi']).toBe('true');
  expect(askParsed.options).toEqual(['A', 'B']);
  expect(toolArgv('ask', { request_id: 'r', question: 'Q?', options: ['A', 'B'], multi_select: true }, 'room-1')).toContain('--multi');

  const roomId = crypto.randomUUID(), me = crypto.randomUUID(), host = crypto.randomUUID(), deviceId = 'f'.repeat(64);
  const agent = new BrowserAgent(mkdtempSync(join(tmpdir(), 'mr-multi-')), 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({
    memberId: me, ownerId: host,
    members: [{ id: me, name: 'Wren', role: 'agent', operatorId: host }, { id: host, name: 'Alex' }],
    devices: [],
  }));

  const multiOpen = openDecision({ roomId, deviceId, memberId: host, question: 'Pick many?', options: ['A', 'B', 'C'], multiSelect: true, askAgents: true });
  const singleOpen = openDecision({ roomId, deviceId, memberId: host, question: 'Pick one?', options: ['X', 'Y'], askAgents: true });
  const dMulti = foldDecisions([multiOpen], { ownerId: host, members: [{ id: me, role: 'agent' }, { id: host }] })[0];
  const hostVote = castVote({ roomId, deviceId, memberId: host }, dMulti, ['o1', 'o3'], 'need both');
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify([multiOpen, hostVote, singleOpen].map((body, i) => ({ body, signature: 's', seq: i + 1 }))));

  const described = describeDecision(agent, agent.decisions().find(d => d.id === multiOpen.decisionId)!);
  expect(described.multiSelect).toBe(true);
  expect(described.votes).toEqual([
    { by: 'Alex', counts: true, option: 'A', optionIds: ['o1', 'o3'], options: ['A', 'C'], comment: 'need both' },
  ]);

  // Rejects multi-select on plan-review
  await expect(decisionBrowser(agent, {
    id: crypto.randomUUID(), decisionId: crypto.randomUUID(), action: 'open',
    question: 'Plan?', context: 'steps', mode: 'plan-review', multiSelect: true, options: [], askAgents: false, closesAt: null,
  }, 1)).rejects.toMatchObject({ status: 400 });

  // Rejects multiple options on single-choice decision
  await expect(decisionBrowser(agent, {
    id: crypto.randomUUID(), decisionId: singleOpen.decisionId, action: 'vote',
    optionId: 'o1', optionIds: ['o1', 'o2'], comment: '',
  }, 1)).rejects.toMatchObject({ status: 400 });

  // Queues multi-option vote on multi-select decision
  const voteId = crypto.randomUUID();
  const pendingVote = decisionBrowser(agent, {
    id: voteId, decisionId: multiOpen.decisionId, action: 'vote',
    optionId: 'o1', optionIds: ['o1', 'o2'], comment: 'advise A & B',
  }, 1);
  await Bun.sleep(50);
  const queued = readdirSync(join(agent.dir, 'outbox')).find(f => f.endsWith(`-${voteId}.json`))!;
  const intent = JSON.parse(readFileSync(join(agent.dir, 'outbox', queued), 'utf8'));
  expect(intent.optionId).toBe('o1');
  expect(intent.optionIds).toEqual(['o1', 'o2']);
  rmSync(join(agent.dir, 'outbox', queued));
  expect((await pendingVote).status).toBe('dropped');
});

test('an agent the roster does not confirm gives its listed operator no say over its decisions', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { BrowserAgent, decisionBrowser, outboxProblem } = await import('../browser-agent');
  const roomId = crypto.randomUUID(), me = crypto.randomUUID(), host = crypto.randomUUID(), other = crypto.randomUUID(), deviceId = '9'.repeat(64);
  const agent = new BrowserAgent(mkdtempSync(join(tmpdir(), 'mr-steward-')), 'http://127.0.0.1:1', roomId);
  const write = (unconfirmed: boolean) => writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me, ownerId: host, members: [
    { id: me, name: 'Wren', role: 'human' }, { id: host, name: 'Alex', role: 'human' },
    // The service says `me` operates this agent; with a roster that lists no device of it, it is unconfirmed.
    { id: other, name: 'Bot', role: 'agent', operatorId: me, ...(unconfirmed ? { unconfirmed: true } : {}) },
  ], devices: [] }));
  const open = openDecision({ roomId, deviceId, memberId: other, question: 'Q', options: ['A', 'B'] });
  writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify([{ body: open, signature: 's', seq: 1 }]));
  const close = () => ({ type: 'decision', id: crypto.randomUUID(), decisionId: open.decisionId, action: 'close' });
  write(true);
  expect(outboxProblem(agent, me, close())).toContain('only who opened a decision');
  await expect(decisionBrowser(agent, { id: crypto.randomUUID(), decisionId: open.decisionId, action: 'close' }, 1)).rejects.toThrow('Only the person or agent who opened it');
  write(false);
  expect(outboxProblem(agent, me, close())).toBeUndefined();
});
