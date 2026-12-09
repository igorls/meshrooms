import { expect, test } from 'bun:test';
import { compactBoard, foldBoard, issueFromTitle, issueLabel, issueLinkFrom, mentionedRepositories, newIssueUrl, repositoryFrom, syncChunks, taskBody, taskTimeline, validIssueLink, validTaskBody, type TaskBody } from '../../src/browser/board';

const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), sam = crypto.randomUUID(), codex = crypto.randomUUID();
const device = 'a'.repeat(64);
const op = (memberId: string, change: Parameters<typeof taskBody>[0]['change'], current?: ReturnType<typeof foldBoard>[number], extra: Partial<TaskBody> = {}) =>
  ({ ...taskBody({ roomId, deviceId: device, memberId, current, change }), ...extra });

test('the last revision of each task wins, and every device folds concurrent edits the same way', () => {
  const create = op(alex, { title: 'Fix header', assigneeId: codex });
  const [task] = foldBoard([create]);
  expect(task).toMatchObject({ title: 'Fix header', status: 'todo', assigneeId: codex, assignedBy: alex, assignedRevision: 1, createdBy: alex, revision: 1 });
  // Two people edit revision 1 at once: both produce revision 2; time, then operation id, picks the same winner everywhere.
  const a = op(alex, { status: 'doing' }, task, { at: 2000, id: '00000000-0000-4000-8000-000000000001' });
  const b = op(sam, { notes: 'use flex' }, task, { at: 2000, id: '00000000-0000-4000-8000-000000000002' });
  const one = foldBoard([create, a, b]), other = foldBoard([b, create, a]);
  expect(one).toEqual(other);
  expect(one[0]).toMatchObject({ revision: 2, notes: 'use flex', status: 'todo', updatedBy: sam });
  const next = op(sam, { status: 'done', assigneeId: null }, one[0]);
  expect(foldBoard([create, a, b, next])[0]).toMatchObject({ revision: 3, status: 'done', notes: 'use flex' });
  expect(foldBoard([create, a, b, next])[0].assigneeId).toBeUndefined();
});

test('a done task keeps who finished it and when; later edits leave it, reopening clears it', () => {
  const create = op(alex, { title: 'Fix header', assigneeId: codex }, undefined, { at: 1000 });
  const done = op(codex, { status: 'done' }, foldBoard([create])[0], { at: 2000 });
  const finished = foldBoard([create, done])[0];
  expect(finished.finished).toEqual({ by: codex, at: new Date(2000).toISOString(), revision: 2 });
  const noted = op(sam, { notes: 'shipped in #12' }, finished, { at: 3000 });
  expect(foldBoard([create, done, noted])[0]).toMatchObject({ revision: 3, updatedBy: sam, finished: { by: codex, revision: 2 } });
  const reopened = op(alex, { status: 'doing' }, foldBoard([create, done, noted])[0], { at: 4000 });
  expect(foldBoard([create, done, noted, reopened])[0].finished).toBeUndefined();
  const again = op(codex, { status: 'done' }, foldBoard([create, done, noted, reopened])[0], { at: 5000 });
  expect(foldBoard([create, done, noted, reopened, again])[0].finished).toEqual({ by: codex, at: new Date(5000).toISOString(), revision: 5 });
});

test('a removed task disappears for everyone, and boards keep creation order', () => {
  const first = op(alex, { title: 'First' }, undefined, { at: 1000 }), second = op(sam, { title: 'Second' }, undefined, { at: 2000 });
  expect(foldBoard([second, first]).map(t => t.title)).toEqual(['First', 'Second']);
  const removed = { ...taskBody({ roomId, deviceId: device, memberId: sam, current: foldBoard([first])[0], change: {}, removed: true }) };
  expect(foldBoard([first, second, removed]).map(t => t.title)).toEqual(['Second']);
});

test('operations are validated, and board exchange stays under the data channel limit', () => {
  const good = op(alex, { title: 'Valid', notes: 'n'.repeat(2000) });
  expect(validTaskBody(good, roomId)).toBe(true);
  expect(validTaskBody({ ...good, roomId: crypto.randomUUID() }, roomId)).toBe(false);
  expect(validTaskBody({ ...good, status: 'blocked' }, roomId)).toBe(false);
  expect(validTaskBody({ ...good, title: ' ' }, roomId)).toBe(false);
  expect(validTaskBody({ ...good, notes: 'n'.repeat(2001) }, roomId)).toBe(false);
  expect(validTaskBody({ ...good, assigneeId: 'someone' }, roomId)).toBe(false);
  // A time no Date can hold is refused, and one already stored cannot stop the board from folding.
  expect(validTaskBody({ ...good, at: 8_640_000_000_000_000 }, roomId)).toBe(true);
  expect(validTaskBody({ ...good, at: 8_640_000_000_000_001 }, roomId)).toBe(false);
  expect(foldBoard([{ ...good, at: Number.MAX_SAFE_INTEGER }])[0].title).toBe('Valid');
  expect(() => taskBody({ roomId, deviceId: device, memberId: alex, change: { title: '' } })).toThrow('title');
  const packets = Array.from({ length: 40 }, () => ({ body: op(alex, { title: 'T', notes: 'x'.repeat(1900) }), signature: 's'.repeat(88) }));
  const chunks = syncChunks(roomId, packets);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.flatMap(c => c.ops)).toHaveLength(40);
  for (const chunk of chunks) expect(JSON.stringify(chunk).length).toBeLessThan(20_000);
});

test("Gemini's review: removal wins, clocks never decide, and a losing edit does not take assignment credit", () => {
  const create = op(alex, { title: 'Review', assigneeId: codex }, undefined, { at: 1000 });
  const [task] = foldBoard([create]);
  // 2. A removal wins over a simultaneous edit, and over a later edit made without seeing the removal.
  const removal = { ...taskBody({ roomId, deviceId: device, memberId: sam, current: task, change: {}, removed: true }), at: 1500, id: '00000000-0000-4000-8000-000000000001' };
  const edit = op(alex, { notes: 'later' }, task, { at: 9000, id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
  expect(foldBoard([create, removal, edit])).toEqual([]);
  expect(foldBoard([create, edit, op(alex, { status: 'done' }, foldBoard([create, edit])[0]), removal])).toEqual([]);
  // 3. At the same revision the operation id decides, not the clock: a device far in the future still loses.
  const future = op(sam, { title: 'Future clock' }, task, { at: 9_999_999_999_999, id: '00000000-0000-4000-8000-00000000000a' });
  const now = op(alex, { title: 'Normal clock' }, task, { at: 2000, id: '00000000-0000-4000-8000-00000000000b' });
  expect(foldBoard([create, future, now])[0].title).toBe('Normal clock');
  // 5. A losing concurrent reassignment does not move the credit away from whoever assigned the current assignee.
  const reassign = op(sam, { assigneeId: sam }, task, { id: '00000000-0000-4000-8000-000000000001' });
  const retitle = op(alex, { title: 'Review v2' }, task, { id: '00000000-0000-4000-8000-000000000002' });
  expect(foldBoard([create, reassign, retitle])[0]).toMatchObject({ title: 'Review v2', assigneeId: codex, assignedBy: alex, assignedRevision: 1 });
});

test('compaction keeps the same board with far fewer operations', () => {
  let ops: TaskBody[] = [];
  const apply = (memberId: string, change: Parameters<typeof taskBody>[0]['change'], taskId?: string, removed = false) => {
    const current = taskId ? foldBoard(ops).find(t => t.id === taskId) : undefined;
    const body = taskBody({ roomId, deviceId: device, memberId, current, taskId, change, removed });
    ops.push(body); return body.taskId;
  };
  const a = apply(alex, { title: 'A', assigneeId: codex }), b = apply(sam, { title: 'B' }), c = apply(sam, { title: 'C' });
  for (let i = 0; i < 120; i++) apply(i % 2 ? alex : sam, { status: (['todo', 'doing', 'done'] as const)[i % 3], notes: `step ${i}` }, a);
  apply(sam, { assigneeId: sam }, b); apply(alex, { assigneeId: null }, b); apply(alex, { assigneeId: sam }, b); apply(sam, { status: 'doing' }, b);
  apply(alex, {}, c, true);
  const packets = ops.map(body => ({ body, signature: 's' }));
  const compacted = compactBoard(packets);
  expect(compacted.length).toBeLessThan(40);
  expect(foldBoard(compacted.map(p => p.body))).toEqual(foldBoard(ops));
  expect(foldBoard(ops).find(t => t.id === b)).toMatchObject({ assigneeId: sam, assignedBy: alex });
  expect(compactBoard(compacted)).toEqual(compacted);
});

test("Copilot's review: a late concurrent edit decides the same way on compacted and full boards", () => {
  const ops: TaskBody[] = [op(alex, { title: 'Late edits', assigneeId: codex })];
  for (let i = 0; i < 80; i++) ops.push(op(i % 2 ? alex : sam, { notes: `step ${i}` }, foldBoard(ops)[0]));
  const compacted = compactBoard(ops.map(body => ({ body, signature: 's' }))).map(p => p.body);
  expect(compacted.length).toBeLessThan(ops.length);
  // An offline peer's edit made at an older revision reassigns the task; its id loses or wins against the kept winner.
  const at = ops[ops.length - 5];
  for (const id of ['00000000-0000-4000-8000-000000000000', 'ffffffff-ffff-4fff-bfff-ffffffffffff']) {
    const late = { ...at, id, memberId: sam, assigneeId: sam, notes: 'offline edit' };
    expect(foldBoard([...compacted, late])).toEqual(foldBoard([...ops, late]));
  }
});

test('the task timeline describes each winning change against the state before it', () => {
  const ops: TaskBody[] = [];
  const at = (minutes: number) => 1_000_000 + minutes * 60_000;
  const apply = (memberId: string, minutes: number, change: Parameters<typeof taskBody>[0]['change'], taskId?: string, removed = false) => {
    const current = taskId ? foldBoard(ops).find(t => t.id === taskId) : undefined;
    const body = { ...taskBody({ roomId, deviceId: device, memberId, current, taskId, change, removed }), at: at(minutes) };
    ops.push(body); return body.taskId;
  };
  const strip = ({ id: _, deviceId: ____, taskId: __, at: ___, ...event }: ReturnType<typeof taskTimeline>[number]) => event;
  const fix = apply(alex, 0, { title: 'Fix header' });
  apply(alex, 10, { assigneeId: codex }, fix);
  apply(codex, 20, { status: 'doing' }, fix);
  // Quick consecutive changes by one person read as one line with the net change.
  apply(codex, 21, { status: 'done' }, fix);
  apply(codex, 22, { notes: 'shipped' }, fix);
  apply(sam, 30, { title: 'Fix the header' }, fix);
  apply(sam, 40, { assigneeId: sam }, fix);
  apply(sam, 50, { assigneeId: null, status: 'todo' }, fix);
  // Changed and changed back within the window: nothing to say.
  apply(alex, 60, { status: 'doing' }, fix); apply(alex, 61, { status: 'todo' }, fix);
  const quick = apply(sam, 70, { title: 'Scratch', assigneeId: codex });
  apply(sam, 71, {}, quick, true);
  expect(taskTimeline(ops).map(strip)).toEqual([
    { memberId: alex, title: 'Fix header', created: true },
    { memberId: alex, title: 'Fix header', assigneeId: codex },
    { memberId: codex, title: 'Fix header', status: 'done', notes: true },
    { memberId: sam, title: 'Fix the header', renamedFrom: 'Fix header' },
    { memberId: sam, title: 'Fix the header', assigneeId: sam },
    { memberId: sam, title: 'Fix the header', assigneeId: null, status: 'todo' },
    // Created and removed by one person moments apart: only the removal is shown.
    { memberId: sam, title: 'Scratch', removed: true },
  ]);
  // Compaction drops intermediate history once a task is long; the lines left never claim a change they cannot see.
  for (let i = 0; i < 40; i++) apply(sam, 100 + i * 10, { notes: `pass ${i}` }, fix);
  const compacted = taskTimeline(compactBoard(ops.map(body => ({ body, signature: 's' }))).map(p => p.body)).filter(e => e.taskId === fix).map(strip);
  expect(compacted[0]).toEqual({ memberId: alex, title: 'Fix header', created: true });
  expect(compacted[1]).toMatchObject({ memberId: sam, updated: true });
  expect(taskTimeline([])).toEqual([]);
});

test('a task links one GitHub issue or pull request, and only a real one', () => {
  const link = 'https://github.com/igorls/meshrooms/issues/42';
  // Pasted forms become the one link a task keeps.
  expect(issueLinkFrom(' https://github.com/igorls/meshrooms/issues/42#issuecomment-1 ')).toBe(link);
  expect(issueLinkFrom('https://www.github.com/igorls/meshrooms/pull/7/files?diff=split')).toBe('https://github.com/igorls/meshrooms/pull/7');
  expect(issueLinkFrom('igorls/meshrooms#42')).toBe(link);
  for (const bad of ['http://github.com/igorls/meshrooms/issues/42', 'https://github.com.evil.dev/igorls/meshrooms/issues/42', 'https://gitlab.com/a/b/issues/1',
    'https://github.com/igorls/meshrooms/issues/x', 'https://github.com/igorls/../issues/1', 'igorls/..#1', 'javascript:alert(1)', 'meshrooms#42'])
    expect(issueLinkFrom(bad)).toBeUndefined();
  expect(validIssueLink('https://github.com/igorls/../issues/1')).toBe(false);
  expect(issueLabel('https://github.com/igorls/meshrooms/pull/7')).toBe('igorls/meshrooms#7');
  expect(repositoryFrom('https://github.com/igorls/meshrooms/tree/main/src')).toBe('igorls/meshrooms');
  expect(repositoryFrom('igorls/meshrooms.git')).toBe('igorls/meshrooms');
  expect(repositoryFrom('igorls')).toBeUndefined();
  // GitHub's own form, prefilled; the person submits it with their account.
  const opened = new URL(newIssueUrl('igorls/meshrooms', 'Fix header & footer', 'Line one\nLine two'));
  expect(opened.origin + opened.pathname).toBe('https://github.com/igorls/meshrooms/issues/new');
  expect([opened.searchParams.get('title'), opened.searchParams.get('body')]).toEqual(['Fix header & footer', 'Line one\nLine two']);
  expect(() => newIssueUrl('igorls/..', 't', '')).toThrow('owner/name');

  // Linking and unlinking are signed task changes like any other; an edit keeps the link.
  const created = op(alex, { title: 'Header', issue: link });
  const linked = foldBoard([created])[0];
  expect(linked.issue).toBe(link);
  const renamed = op(sam, { title: 'Header, again' }, linked);
  expect(foldBoard([created, renamed])[0].issue).toBe(link);
  const unlinked = op(sam, { issue: null }, foldBoard([created, renamed])[0]);
  expect(unlinked.issue).toBeUndefined();
  expect(foldBoard([created, renamed, unlinked])[0].issue).toBeUndefined();
  expect(() => op(alex, { title: 'Bad', issue: 'https://example.com/issues/1' })).toThrow('GitHub issue');
  expect(validTaskBody({ ...created, issue: 'https://example.com/igorls/meshrooms/issues/1' }, roomId)).toBe(false);
  expect(validTaskBody(created, roomId)).toBe(true);
  // The conversation says so.
  const later = (body: TaskBody, at: number) => ({ ...body, at });
  const events = taskTimeline([later(created, 1_000), later(renamed, 500_000), later(unlinked, 1_000_000)]);
  expect(events.map(e => e.issue)).toEqual([link, undefined, null]);
});

test('repositories mentioned in the conversation are suggested for pinning, most recent first', () => {
  expect(mentionedRepositories([
    'see https://github.com/igorls/wormdb/issues/3.',
    'and https://github.com/igorls/meshrooms/pull/22, https://github.com/igorls/wormdb',
    'not https://github.com.evil.dev/x/y or http://github.com/a/b',
  ])).toEqual(['igorls/meshrooms', 'igorls/wormdb']);
  expect(mentionedRepositories(Array.from({ length: 9 }, (_, i) => `https://github.com/org/r${i}`), 3)).toEqual(['org/r8', 'org/r7', 'org/r6']);
});

test('a bare #42 in a title names an issue only when the room pins exactly one repository', () => {
  const one = ['example/app'];
  expect(issueFromTitle('#42 Review the contract', one)).toBe('https://github.com/example/app/issues/42');
  expect(issueFromTitle('Review the contract (#42)', one)).toBe('https://github.com/example/app/issues/42');
  // No pinned repository, or several: ambiguous, so nothing.
  expect(issueFromTitle('#42 Review', [])).toBeUndefined();
  expect(issueFromTitle('#42 Review', undefined)).toBeUndefined();
  expect(issueFromTitle('#42 Review', ['example/app', 'example/docs'])).toBeUndefined();
  // Not a bare reference: inside a web link, another repository's, glued to letters, zero, or over 9 digits.
  expect(issueFromTitle('See https://example.com/page#42', one)).toBeUndefined();
  expect(issueFromTitle('See https://example.com/#42 again', one)).toBeUndefined();
  expect(issueFromTitle('Port example/other#42', one)).toBeUndefined();
  expect(issueFromTitle('Rename #42abc', one)).toBeUndefined();
  expect(issueFromTitle('Item#42 and &#42;', one)).toBeUndefined();
  expect(issueFromTitle('#0 and #1234567890', one)).toBeUndefined();
  expect(issueFromTitle('No reference here', one)).toBeUndefined();
  // Several references: the first one counts.
  expect(issueFromTitle('Merge #12 into #34', one)).toBe('https://github.com/example/app/issues/12');
  expect(issueFromTitle('Port example/other#5, then #6', one)).toBe('https://github.com/example/app/issues/6');
});

test('a task created or retitled with #42 links that issue, and an unlink stays unlinked', () => {
  const repositories = ['example/app'], link = 'https://github.com/example/app/issues/42';
  const auto = (memberId: string, change: Parameters<typeof taskBody>[0]['change'], current?: ReturnType<typeof foldBoard>[number]) =>
    taskBody({ roomId, deviceId: device, memberId, current, change, repositories });
  // Created with a reference: linked. Without exactly one pinned repository: not.
  const created = auto(alex, { title: '#42 Review the contract' });
  expect(created.issue).toBe(link);
  expect(taskBody({ roomId, deviceId: device, memberId: alex, change: { title: '#42 Review' }, repositories: ['example/app', 'example/docs'] }).issue).toBeUndefined();
  expect(taskBody({ roomId, deviceId: device, memberId: alex, change: { title: '#42 Review' } }).issue).toBeUndefined();
  // An explicit link, or an explicit none, wins over the title.
  expect(auto(alex, { title: '#42 Review', issue: 'https://github.com/example/app/pull/7' }).issue).toBe('https://github.com/example/app/pull/7');
  expect(auto(alex, { title: '#42 Review', issue: null }).issue).toBeUndefined();
  // Retitling a task without a link links the new reference.
  const plain = auto(alex, { title: 'Review the contract' });
  expect(auto(sam, { title: 'Review the contract (#43)' }, foldBoard([plain])[0]).issue).toBe('https://github.com/example/app/issues/43');
  // A change that doesn't touch the title links nothing, so existing tasks aren't migrated.
  const older = op(alex, { title: '#44 Older task' });
  expect(auto(sam, { status: 'doing' }, foldBoard([older])[0]).issue).toBeUndefined();
  // Someone unlinks: a later retitle keeping the same reference doesn't bring the link back; a new reference does.
  const unlinked = auto(sam, { issue: null }, foldBoard([created])[0]);
  expect(unlinked.issue).toBeUndefined();
  const kept = auto(alex, { title: '#42 Review the contract, v2' }, foldBoard([created, unlinked])[0]);
  expect(kept.issue).toBeUndefined();
  expect(auto(alex, { title: '#45 Review the contract' }, foldBoard([created, unlinked, kept])[0]).issue).toBe('https://github.com/example/app/issues/45');
  // A task that links an issue keeps it when retitled with another reference.
  expect(auto(alex, { title: '#46 Review' }, foldBoard([created])[0]).issue).toBe(link);
  // A derived link passes validation, so peers accept the operation.
  expect(validTaskBody(created, roomId)).toBe(true);
});

test('compaction keeps each member\'s newest removal markers only, so create-and-remove pairs cannot fill the board', () => {
  const removedTask = (memberId: string, at: number) => {
    const created = op(memberId, { title: `T${at}` }, undefined, { at });
    const removal = { ...taskBody({ roomId, deviceId: device, memberId, current: foldBoard([created])[0], change: {}, removed: true }), at: at + 1 };
    return [created, removal];
  };
  // Sam removes 150 tasks, Alex removes 3, and one live task stays.
  const samOps = Array.from({ length: 150 }, (_, i) => removedTask(sam, 10_000 + i * 10)).flat();
  const mine = Array.from({ length: 3 }, (_, i) => removedTask(alex, 50_000 + i * 10)).flat();
  const live = op(alex, { title: 'Keep me' }, undefined, { at: 60_000 });
  const packets = [...samOps, ...mine, live].map(body => ({ body, signature: 's' }));
  const compacted = compactBoard(packets, 100).map(p => p.body);
  const markers = compacted.filter(b => b.removed);
  // Sam's newest 100 removals stay, the 50 oldest go with their tasks; Alex's three stay; the live task is untouched.
  expect(markers.filter(b => b.memberId === sam)).toHaveLength(100);
  expect(Math.min(...markers.filter(b => b.memberId === sam).map(b => b.at))).toBe(10_000 + 50 * 10 + 1);
  expect(markers.filter(b => b.memberId === alex)).toHaveLength(3);
  expect(compacted.filter(b => !b.removed).map(b => b.title)).toEqual(['Keep me']);
  expect(foldBoard(compacted).map(t => t.title)).toEqual(['Keep me']);
  // Every device picks the same markers, whatever order it holds them in.
  expect(compactBoard([...packets].reverse(), 100).map(p => p.body.id).sort()).toEqual(compacted.map(b => b.id).sort());
  // A device that still holds a forgotten task's removal sends it back with the task: the task stays removed.
  const forgotten = samOps.slice(0, 2);
  expect(foldBoard([...compacted, ...forgotten]).map(t => t.title)).toEqual(['Keep me']);

  // A flood, compacted as devices compact (past COMPACT_AT): the board never reaches MAX_TASK_OPS.
  let board: { body: TaskBody; signature: string }[] = [];
  for (let i = 0; i < 3000; i++) {
    board = [...board, ...removedTask(sam, i * 10).map(body => ({ body, signature: 's' }))];
    if (board.length > 1000) board = compactBoard(board);
    expect(board.length).toBeLessThanOrEqual(2000);
  }
  expect(foldBoard(board.map(p => p.body))).toEqual([]);
});

test('a removal signed by someone else cannot make another member\'s removal forgettable', () => {
  const created = op(alex, { title: 'Removed by Alex' }, undefined, { at: 1000 });
  const byAlex = { ...taskBody({ roomId, deviceId: device, memberId: alex, current: foldBoard([created])[0], change: {}, removed: true }), at: 2000 };
  // Sam signs a removal of the same task that sorts before Alex's (lower revision and id) and is dated long ago, then
  // makes 100 newer removals of his own, so his marker for this task is the first he forgets.
  const bySam = { ...byAlex, id: '00000000-0000-4000-8000-000000000000', memberId: sam, revision: 1, at: 1 };
  const flood = Array.from({ length: 100 }, (_, i) => {
    const mine = op(sam, { title: `S${i}` }, undefined, { at: 10_000 + i * 10 });
    return [mine, { ...taskBody({ roomId, deviceId: device, memberId: sam, current: foldBoard([mine])[0], change: {}, removed: true }), at: 10_001 + i * 10 }];
  }).flat();
  const compacted = compactBoard([created, byAlex, bySam, ...flood].map(body => ({ body, signature: 's' })), 100).map(p => p.body);
  // Sam's marker is forgotten; Alex's stays, so the task stays removed and a device that sends its creation back
  // cannot bring it back.
  expect(compacted.some(b => b.id === bySam.id)).toBe(false);
  expect(compacted.some(b => b.id === byAlex.id)).toBe(true);
  expect(foldBoard([...compacted, created]).some(t => t.title === 'Removed by Alex')).toBe(false);
});

test('Review travels as doing plus a mark, folds as review, and any other mark is ignored, not refused', () => {
  const create = op(alex, { title: 'Ship the editor', assigneeId: codex }, undefined, { at: 1000 });
  const working = op(codex, { status: 'doing' }, foldBoard([create])[0], { at: 2000 });
  const handedIn = op(codex, { status: 'review' }, foldBoard([create, working])[0], { at: 3000 });
  // On the wire: a status every device knows, and the mark.
  expect(handedIn).toMatchObject({ status: 'doing', review: true });
  expect(validTaskBody(handedIn, roomId)).toBe(true);
  expect(foldBoard([create, working, handedIn])[0]).toMatchObject({ status: 'review', revision: 3, submitted: { by: codex, revision: 3 } });
  // A mark on another status, or one that isn't `true`, is accepted (as a device without Review accepts it) and means
  // nothing, so every device keeps the same operations and folds the same board.
  for (const odd of [{ status: 'done' }, { status: 'todo' }, { review: false }, { review: 'yes' }] as Partial<TaskBody>[]) {
    expect(validTaskBody({ ...handedIn, ...odd }, roomId)).toBe(true);
    expect(foldBoard([create, working, { ...handedIn, ...odd }])[0].status).toBe(odd.status ?? 'doing');
  }
  // A review status never travels as such.
  expect(validTaskBody({ ...handedIn, status: 'review' as never, review: undefined }, roomId)).toBe(false);
  // Edits while in review keep who handed it in; handing it in again later starts a new record.
  const commented = op(alex, { notes: 'looking now' }, foldBoard([create, working, handedIn])[0], { at: 3500 });
  expect(foldBoard([create, working, handedIn, commented])[0].submitted).toEqual({ by: codex, at: new Date(3000).toISOString(), revision: 3 });
  expect(foldBoard([create, working])[0].submitted).toBeUndefined();
  // Accepted, it is done (and finished from there); changes asked for, it goes back to doing without the mark.
  const accepted = op(sam, { status: 'done' }, foldBoard([create, working, handedIn])[0], { at: 4000 });
  expect(accepted.review).toBeUndefined();
  expect(foldBoard([create, working, handedIn, accepted])[0]).toMatchObject({ status: 'done', finished: { by: sam, revision: 4 } });
  const sentBack = op(sam, { status: 'doing' }, foldBoard([create, working, handedIn])[0], { at: 4000 });
  expect(sentBack.review).toBeUndefined();
  expect(foldBoard([create, working, handedIn, sentBack])[0].status).toBe('doing');
  // Other edits keep a task in Review.
  const noted = op(alex, { notes: 'PR #255' }, foldBoard([create, working, handedIn])[0], { at: 4000 });
  expect(noted).toMatchObject({ status: 'doing', review: true });
});

test('a device that predates Review sees an in-progress task, and its edit brings the task back to Doing', () => {
  const create = op(alex, { title: 'Ship the editor' }, undefined, { at: 1000 });
  const handedIn = op(codex, { status: 'review' }, foldBoard([create])[0], { at: 2000 });
  // What an old device folds: the same operations, with the mark it doesn't know left out of its view.
  const { review: _, ...seenByOld } = handedIn;
  expect(foldBoard([create, seenByOld as TaskBody])[0].status).toBe('doing');
  // An old device's edit is built from its view of the task, so it carries no mark.
  const oldEdit = { ...op(sam, { notes: 'looks good' }, { ...foldBoard([create, handedIn])[0], status: 'doing' }, { at: 3000 }) };
  expect(oldEdit.review).toBeUndefined();
  expect(foldBoard([create, handedIn, oldEdit])[0].status).toBe('doing');
});

test('the timeline reports moves into and out of Review', () => {
  const create = op(alex, { title: 'Ship the editor' }, undefined, { at: 1000 });
  const working = op(codex, { status: 'doing' }, foldBoard([create])[0], { at: 200_000 });
  const handedIn = op(codex, { status: 'review' }, foldBoard([create, working])[0], { at: 400_000 });
  const accepted = op(sam, { status: 'done' }, foldBoard([create, working, handedIn])[0], { at: 600_000 });
  const statuses = taskTimeline([create, working, handedIn, accepted]).map(line => line.status ?? (line.created ? 'created' : undefined));
  expect(statuses).toEqual(['created', 'doing', 'review', 'done']);
});

test('PB-09: 25-member room at full per-member removal share still leaves headroom for live tasks under MAX_TASK_OPS', async () => {
  const { COMPACT_AT, MAX_REMOVALS_PER_MEMBER, MAX_TASK_OPS } = await import('../../src/browser/board');
  const members = Array.from({ length: 25 }, () => crypto.randomUUID());
  const packets: { body: TaskBody; signature: string }[] = [];
  let t = 1000;
  for (const member of members) {
    for (let i = 0; i < MAX_REMOVALS_PER_MEMBER + 5; i++) {
      const created = op(member, { title: `Removed ${i}` }, undefined, { at: t++ });
      const removed = { ...taskBody({ roomId, deviceId: device, memberId: member, current: foldBoard([created])[0], change: {}, removed: true }), at: t++ };
      packets.push({ body: created, signature: 's' }, { body: removed, signature: 's' });
    }
    for (let i = 0; i < 20; i++) {
      packets.push({ body: op(member, { title: `Live ${i}` }, undefined, { at: t++ }), signature: 's' });
    }
  }
  const compacted = compactBoard(packets);
  // 25 * 100 removals + 25 * 20 live = 3000 ops, comfortably below MAX_TASK_OPS (5000).
  expect(compacted).toHaveLength(25 * MAX_REMOVALS_PER_MEMBER + 25 * 20);
  expect(compacted.length).toBeLessThan(MAX_TASK_OPS);
  expect(COMPACT_AT).toBeLessThan(2000); // stays strictly below 0.2.0-beta.18's 2000-op cap
  expect(COMPACT_AT).toBeLessThan(MAX_TASK_OPS);
  expect(foldBoard(compacted.map(p => p.body))).toHaveLength(25 * 20);

  // Building and compacting at COMPACT_AT stays strictly under 0.2.0-beta.18's 2000-op cap.
  let rolling: { body: TaskBody; signature: string }[] = [];
  for (let i = 0; i < 1500; i++) {
    const created = op(alex, { title: `Churn ${i}` }, undefined, { at: t++ });
    const removed = { ...taskBody({ roomId, deviceId: device, memberId: alex, current: foldBoard([created])[0], change: {}, removed: true }), at: t++ };
    rolling.push({ body: created, signature: 's' }, { body: removed, signature: 's' });
    if (rolling.length > COMPACT_AT) rolling = compactBoard(rolling);
    expect(rolling.length).toBeLessThan(2000);
  }
});
