import { describe, expect, test } from 'bun:test';
import { MAX_LIVE_TASKS_PER_MEMBER, MAX_REVISION_JUMP, MAX_TASK_OPS, compactBoard, foldBoard, issueLinkFrom, taskBody, taskOpKey, validIssueLink, validTaskBody, type TaskBody, type TaskPacket } from './board';
import { chooseByKey, selectTaskOps, supersedes, verifyBoardSync } from './op-choice';
import { base64, encode } from './protocol';

describe('GitHub issue/PR link validation (COL-5)', () => {
  test('validIssueLink rejects issue/PR number #0 and leading zeros, accepts >= 1', () => {
    expect(validIssueLink('https://github.com/example/app/issues/0')).toBe(false);
    expect(validIssueLink('https://github.com/example/app/pull/0')).toBe(false);
    expect(validIssueLink('https://github.com/example/app/issues/00')).toBe(false);
    expect(validIssueLink('https://github.com/example/app/issues/01')).toBe(false);
    expect(validIssueLink('https://github.com/example/app/pull/042')).toBe(false);
    expect(validIssueLink('https://github.com/example/app/issues/1000000000')).toBe(false);

    expect(validIssueLink('https://github.com/example/app/issues/1')).toBe(true);
    expect(validIssueLink('https://github.com/example/app/pull/1')).toBe(true);
    expect(validIssueLink('https://github.com/example/app/issues/42')).toBe(true);
    expect(validIssueLink('https://github.com/example/app/pull/42')).toBe(true);
    expect(validIssueLink('https://github.com/example/app/issues/999999999')).toBe(true);
  });

  test('issueLinkFrom rejects #0 and leading zeros in shorthand and URLs, accepts #1 and #42', () => {
    for (const bad of [
      'example/app#0',
      'example/app#00',
      'example/app#01',
      'example/app#042',
      'https://github.com/example/app/issues/0',
      'https://github.com/example/app/pull/0',
      'https://github.com/example/app/issues/0#issuecomment-1',
      'https://www.github.com/example/app/pull/0/files',
      'https://github.com/example/app/issues/01',
      'example/app#1000000000',
    ]) {
      expect(issueLinkFrom(bad)).toBeUndefined();
    }

    expect(issueLinkFrom('example/app#1')).toBe('https://github.com/example/app/issues/1');
    expect(issueLinkFrom('example/app#42')).toBe('https://github.com/example/app/issues/42');
    expect(issueLinkFrom('https://github.com/example/app/issues/1#issuecomment-5')).toBe('https://github.com/example/app/issues/1');
    expect(issueLinkFrom('https://www.github.com/example/app/pull/42/files?w=1')).toBe('https://github.com/example/app/pull/42');
  });

  test('taskBody and validTaskBody reject #0 issue links and accept #1 / #42', () => {
    const roomId = crypto.randomUUID(), memberId = crypto.randomUUID(), deviceId = 'a'.repeat(64);
    expect(() => taskBody({ roomId, deviceId, memberId, change: { title: 'Zero', issue: 'https://github.com/example/app/issues/0' } })).toThrow('GitHub issue');
    const valid = taskBody({ roomId, deviceId, memberId, change: { title: 'One', issue: 'https://github.com/example/app/issues/1' } });
    expect(validTaskBody(valid, roomId)).toBe(true);
    expect(validTaskBody({ ...valid, issue: 'https://github.com/example/app/issues/0' }, roomId)).toBe(false);
    expect(validTaskBody({ ...valid, issue: 'https://github.com/example/app/pull/0' }, roomId)).toBe(false);
    expect(validTaskBody({ ...valid, issue: 'https://github.com/example/app/pull/42' }, roomId)).toBe(true);
  });
});

describe('task operation convergence and signer scoping (#419)', () => {
  const roomId = crypto.randomUUID();
  const alice = crypto.randomUUID(), bob = crypto.randomUUID();
  const devA = 'a'.repeat(64), devB = 'b'.repeat(64);
  const pkt = (body: TaskBody, signature = 'sig'): TaskPacket => ({ body, signature });

  test('cross-member id reuse never shadows another member’s task operation in admission, folding, or compaction', () => {
    const sharedOpId = crypto.randomUUID();
    const aliceTask: TaskBody = { ...taskBody({ roomId, deviceId: devA, memberId: alice, change: { title: 'Alice task' } }), id: sharedOpId, at: 1000 };
    const bobTask: TaskBody = { ...taskBody({ roomId, deviceId: devB, memberId: bob, change: { title: 'Bob task' } }), id: sharedOpId, at: 1000 };
    expect(taskOpKey(aliceTask)).not.toBe(taskOpKey(bobTask));

    for (const [first, second] of [[aliceTask, bobTask], [bobTask, aliceTask]] as const) {
      const step1 = selectTaskOps([], [pkt(first)]).next;
      const step2 = selectTaskOps(step1, [pkt(second)]).next;
      expect(step2).toHaveLength(2);
      expect(foldBoard(step2.map(p => p.body)).map(t => t.title).sort()).toEqual(['Alice task', 'Bob task']);
      expect(foldBoard(compactBoard(step2).map(p => p.body)).map(t => t.title).sort()).toEqual(['Alice task', 'Bob task']);
    }

    // Even on the same taskId and revision with a reused operation id, foldBoard breaks ties by deviceId, never arrival order.
    const bobSameTask: TaskBody = { ...bobTask, taskId: aliceTask.taskId, revision: 1, title: 'Bob concurrent edit' };
    expect(foldBoard([aliceTask, bobSameTask])).toEqual(foldBoard([bobSameTask, aliceTask]));
  });

  test('same-signer equivocation under one (deviceId, id) converges to the lower signed-body hash in every arrival order', () => {
    const opA: TaskBody = { ...taskBody({ roomId, deviceId: devA, memberId: alice, change: { title: 'Version Alpha', status: 'todo' } }), at: 1500 };
    const opB: TaskBody = { ...opA, title: 'Version Beta', status: 'doing' };
    const lower = supersedes(pkt(opA), pkt(opB)) ? opB : opA;
    const higher = lower === opA ? opB : opA;

    expect(supersedes(undefined, pkt(opA))).toBe(true);
    expect(supersedes(pkt(higher), pkt(lower))).toBe(true);
    expect(supersedes(pkt(lower), pkt(higher))).toBe(false);
    expect(supersedes(pkt(opA, 's1'), pkt(opA, 's2'))).toBe(false);

    for (const [first, second] of [[opA, opB], [opB, opA]] as const) {
      const oneByOne = selectTaskOps(selectTaskOps([], [pkt(first)]).next, [pkt(second)]).next;
      const batched = selectTaskOps([], [pkt(first), pkt(second)]).next;
      for (const held of [oneByOne, batched]) {
        expect(held.map(p => p.body)).toEqual([lower]);
        expect(foldBoard(held.map(p => p.body))[0]?.title).toBe(lower.title);
      }
    }

    // Two peers holding opposite bodies converge when exchanging state both ways.
    const peer1 = selectTaskOps([], [pkt(opA)]).next;
    const peer2 = selectTaskOps([], [pkt(opB)]).next;
    const synced1 = selectTaskOps(peer1, peer2).next;
    const synced2 = selectTaskOps(peer2, peer1).next;
    expect(foldBoard(synced1.map(p => p.body))).toEqual(foldBoard(synced2.map(p => p.body)));
    expect(synced1.map(p => p.body)).toEqual([lower]);

    // A replacement rejected by withinRevisionJump or capLiveTasks never evicts an already-held valid operation.
    const valid = pkt({ ...opA, revision: 500 });
    let poisonJump: TaskBody = { ...opA, revision: 500 + MAX_REVISION_JUMP + 10, title: 'jump-0' };
    for (let n = 1; !supersedes(valid, pkt(poisonJump)); n++) poisonJump = { ...poisonJump, title: `jump-${n}` };
    expect(selectTaskOps([valid], [pkt(poisonJump)]).next).toEqual([valid]);

    const capTasks = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER }, (_, i) =>
      pkt({ ...taskBody({ roomId, deviceId: devA, memberId: alice, change: { title: `T${i}` } }), at: 100 + i }));
    const target = capTasks[0]!;
    // Keep target's taskId alive via a second op so replacing target with a brand-new taskId would exceed MAX_LIVE_TASKS_PER_MEMBER.
    const keepTargetAlive = pkt({ ...target.body, id: crypto.randomUUID(), revision: 2 });
    let poisonCap: TaskBody = { ...target.body, taskId: crypto.randomUUID(), revision: 1, at: 999_999, title: 'cap-0' };
    for (let n = 1; !supersedes(target, pkt(poisonCap)); n++) poisonCap = { ...poisonCap, title: `cap-${n}` };
    const beforeCap = [...capTasks, keepTargetAlive];
    const afterCap = selectTaskOps(beforeCap, [pkt(poisonCap)]);
    expect(afterCap.admitted).toEqual([]);
    expect(afterCap.next.some(p => p.body === target.body)).toBe(true);
    expect(chooseByKey([], [pkt(higher), pkt(lower)], p => taskOpKey(p.body)).next.map(p => p.body)).toEqual([lower]);
  });

  test('verifyBoardSync at MAX_TASK_OPS skips net-new keys without aborting later in-place lower-hash replacements in the batch', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = base64(await crypto.subtle.exportKey('raw', pair.publicKey));
    const sign = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, encode(value)));

    const baseTaskId = crypto.randomUUID();
    const heldOps: TaskPacket[] = Array.from({ length: MAX_TASK_OPS }, (_, i) =>
      pkt({ ...taskBody({ roomId, deviceId: devA, memberId: alice, taskId: baseTaskId, change: { title: `rev-${i + 1}-initial` } }), revision: i + 1, at: 1000 + i }));
    const target = heldOps[MAX_TASK_OPS - 1]!;
    let replacementBody: TaskBody = { ...target.body, title: 'rev-winner-0' };
    for (let n = 1; !supersedes(target, pkt(replacementBody)); n++) replacementBody = { ...target.body, title: `rev-winner-${n}` };

    const netNewBody: TaskBody = { ...taskBody({ roomId, deviceId: devA, memberId: alice, taskId: baseTaskId, change: { title: 'overflow-new' } }), revision: MAX_TASK_OPS + 1, at: 1000 + MAX_TASK_OPS };
    const netNew: TaskPacket = { body: netNewBody, signature: await sign(netNewBody) };
    const replacement: TaskPacket = { body: replacementBody, signature: await sign(replacementBody) };

    const accepted = await verifyBoardSync(roomId, heldOps, [netNew, replacement], dev => dev === devA ? { publicKey, memberId: alice } : undefined);
    expect(accepted).toEqual([replacement]);
    const merged = selectTaskOps(heldOps, accepted).next;
    expect(merged).toHaveLength(MAX_TASK_OPS);
    expect(merged[MAX_TASK_OPS - 1]?.body).toEqual(replacementBody);
  });
});
