import { describe, expect, test } from 'bun:test';
import { MAX_FIRST_SEEN_REVISION, MAX_LIVE_TASKS_PER_MEMBER, MAX_REVISION_JUMP, capLiveTasks, foldBoard, mayAddTask, taskBody, withinRevisionJump, type TaskPacket } from './board';
import {
  QUOTA_BURST,
  QUOTA_MAX_WAIT_MS,
  QUOTA_QUIET_MS,
  QuotaDrops,
  ReceiveQuota,
  VFS_KEY_QUOTA_BURST,
  VFS_QUOTA_BURST,
  VFS_SERVE_BURST_UNITS,
  VfsServeCostLimiter,
} from './quota';
import { estimatePaddedRelayWireBytes } from './peers';
import { MAX_REACTION_KEYS_PER_MEMBER, capReactions, foldReactions, type ReactionBody, type ReactionPacket } from './reactions';

const roomId = crypto.randomUUID(), alice = crypto.randomUUID(), bob = crypto.randomUUID();

describe('receive quotas (SEC-5, DEC-6)', () => {
  test('60 a minute in bursts of 20, per member and per kind', () => {
    let now = 0; const quota = new ReceiveQuota(() => now);
    for (let i = 0; i < QUOTA_BURST; i++) expect(quota.take(alice, 'message')).toBe(true);
    expect(quota.take(alice, 'message')).toBe(false);
    // Other kinds and other members have their own allowance.
    expect(quota.take(alice, 'reaction')).toBe(true);
    expect(quota.take(alice, 'task')).toBe(true);
    expect(quota.take(bob, 'message')).toBe(true);
    now += 1000; // One more per second.
    expect(quota.take(alice, 'message')).toBe(true);
    expect(quota.take(alice, 'message')).toBe(false);
    now += 60_000; // Refills to the burst, not beyond.
    let taken = 0; while (quota.take(alice, 'message')) taken++;
    expect(taken).toBe(QUOTA_BURST);
    // Sustained: about 60 a minute.
    let sustained = 0;
    for (let i = 0; i < 600; i++) { now += 100; if (quota.take(alice, 'message')) sustained++; }
    expect(sustained).toBe(60);
  });

  test('a drop is reported at most once a minute per member and kind', () => {
    let now = 0; const quota = new ReceiveQuota(() => now);
    expect(quota.report(alice, 'message')).toBe(true);
    expect(quota.report(alice, 'message')).toBe(false);
    expect(quota.report(alice, 'task')).toBe(true);
    now += 60_000;
    expect(quota.report(alice, 'message')).toBe(true);
  });
});

describe('recovering state dropped over quota', () => {
  test('a peer is named once its burst has been quiet for a while, and once per burst', () => {
    let now = 0; const drops = new QuotaDrops(() => now);
    drops.drop('a'); now += 1000; drops.drop('a'); drops.drop('b');
    expect(drops.due()).toEqual([]);
    now += QUOTA_QUIET_MS;
    expect(drops.due()).toEqual(['a', 'b']);
    expect(drops.due()).toEqual([]);
    drops.drop('a'); now += QUOTA_QUIET_MS;
    expect(drops.due()).toEqual(['a']);
  });

  test('a sustained drop trickle still fires catch-up once QUOTA_MAX_WAIT_MS elapses', () => {
    let now = 0; const drops = new QuotaDrops(() => now);
    drops.drop('trickle');
    // Dropping every 2.5s (< QUOTA_QUIET_MS = 5s) never hits the quiet window,
    // but hits QUOTA_MAX_WAIT_MS (15s) cleanly.
    for (let step = 1; step <= 5; step++) {
      now += 2_500;
      expect(drops.due()).toEqual([]);
      drops.drop('trickle');
    }
    now += 2_500; // t = 15,000 === QUOTA_MAX_WAIT_MS
    expect(now).toBe(QUOTA_MAX_WAIT_MS);
    expect(drops.due()).toEqual(['trickle']);
    expect(drops.due()).toEqual([]);
  });

  test('vfs-key receive quota is isolated from vfs record bursts', () => {
    let now = 0; const quota = new ReceiveQuota(() => now);
    for (let i = 0; i < VFS_QUOTA_BURST; i++) expect(quota.take(alice, 'vfs')).toBe(true);
    expect(quota.take(alice, 'vfs')).toBe(false);
    for (let i = 0; i < VFS_KEY_QUOTA_BURST; i++) expect(quota.take(alice, 'vfs-key')).toBe(true);
    expect(quota.take(alice, 'vfs-key')).toBe(false);
  });
});

describe('task revision jumps', () => {
  const create = { body: taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alice, change: { title: 'Fix header' } }), signature: '' };
  const at = (revision: number, from = create): TaskPacket => ({ body: { ...from.body, id: crypto.randomUUID(), revision }, signature: '' });

  test('refuses an operation that jumps far past the held revision, so nobody can freeze a task at the cap', () => {
    const held = [create.body];
    expect(withinRevisionJump(held, [at(1 + MAX_REVISION_JUMP)])).toHaveLength(1);
    expect(withinRevisionJump(held, [at(2 + MAX_REVISION_JUMP)])).toHaveLength(0);
    expect(withinRevisionJump(held, [at(1_000_000)])).toHaveLength(0);
    // A new task starts from 0.
    expect(withinRevisionJump([], [at(MAX_REVISION_JUMP)])).toHaveLength(1);
    expect(withinRevisionJump([], [at(MAX_REVISION_JUMP + 1)])).toHaveLength(0);
  });

  test('a single batch cannot bypass MAX_REVISION_JUMP by stepping +1000 repeatedly, while contiguous chains and bounded jumps still sync', () => {
    // Stepping +1000 repeatedly in one batch cannot climb past baseHighest + MAX_REVISION_JUMP.
    const stepping = [create, at(1000), at(2000), at(3000)];
    expect(withinRevisionJump([], stepping)).toEqual([create, at(1000)].map((_, i) => stepping[i]));
    const split = [at(1500), at(900), create];
    expect(withinRevisionJump([], split)).toEqual([split[1], split[2]]);
    // Contiguous 1-step chains (`rev = prev + 1`) are always allowed even past MAX_REVISION_JUMP.
    const contiguous = Array.from({ length: MAX_REVISION_JUMP + 50 }, (_, i) => i === 0 ? create : at(i + 1));
    expect(withinRevisionJump([], contiguous)).toHaveLength(MAX_REVISION_JUMP + 50);
    // A compacted board jumping within MAX_REVISION_JUMP and ending with a contiguous tail is accepted in arrival order.
    const compacted = [at(1002), at(1001), at(1000), at(400), create];
    expect(withinRevisionJump([], compacted)).toEqual(compacted);
    const other = { body: taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alice, change: { title: 'Other' } }), signature: '' };
    // Another task's revisions don't lift this one.
    expect(withinRevisionJump([other.body, { ...other.body, revision: 5000 }], [at(2000)])).toHaveLength(0);
  });

  describe('a task this device holds nothing of', () => {
    const joined = 1_000_000;
    const dated = (revision: number, when: number) => ({ body: { ...create.body, id: crypto.randomUUID(), revision, at: when }, signature: '' });

    test('a device not under the newcomer boundary keeps the baseline 0: a first operation at a high revision is refused', () => {
      expect(withinRevisionJump([], [dated(999_999, joined + 5)])).toHaveLength(0);
      expect(withinRevisionJump([], [dated(5000, joined + 5)])).toHaveLength(0);
      expect(withinRevisionJump([], [dated(5000, joined + 5)], {})).toHaveLength(0);
    });

    test('a newcomer accepts a task whose first operation it may see is at revision 5,000, dated after it joined', () => {
      const ops = [dated(5000, joined + 5), dated(5001, joined + 6), dated(5900, joined + 7)];
      expect(withinRevisionJump([], ops, { boundaryFrom: joined })).toEqual(ops);
      // Past the bound from that baseline, as for any task.
      expect(withinRevisionJump([], [dated(5000, joined + 5), dated(7000, joined + 8)], { boundaryFrom: joined })).toHaveLength(1);
    });

    test('a newcomer refuses a first operation dated before it joined', () => {
      expect(withinRevisionJump([], [dated(5000, joined - 1)], { boundaryFrom: joined })).toHaveLength(0);
      // Dated before, it sets no baseline: only the one dated after does, and the jump bound counts from there.
      expect(withinRevisionJump([], [dated(9000, joined - 1), dated(5000, joined + 5)], { boundaryFrom: joined }).map(p => p.body.revision)).toEqual([5000]);
    });

    test('a newcomer refuses a task that would start near the cap', () => {
      expect(MAX_FIRST_SEEN_REVISION).toBe(1_000_000 - MAX_REVISION_JUMP);
      expect(withinRevisionJump([], [dated(MAX_FIRST_SEEN_REVISION, joined + 5)], { boundaryFrom: joined })).toHaveLength(1);
      expect(withinRevisionJump([], [dated(MAX_FIRST_SEEN_REVISION + 1, joined + 5)], { boundaryFrom: joined })).toHaveLength(0);
      expect(withinRevisionJump([], [dated(1_000_000, joined + 5)], { boundaryFrom: joined })).toHaveLength(0);
    });

    test('a task the newcomer holds keeps its held baseline', () => {
      const held = [dated(5000, joined + 5).body];
      expect(withinRevisionJump(held, [dated(999_999, joined + 9)], { boundaryFrom: joined })).toHaveLength(0);
    });
  });
});

describe('live task cap', () => {
  const newTask = (memberId: string, i: number): TaskPacket => ({
    body: { ...taskBody({ roomId, deviceId: 'a'.repeat(64), memberId, change: { title: `Task ${i}` } }), at: i + 1 },
    signature: '',
  });
  /** Feed `ops` in `batches` the way a device stores them: each batch on top of what it kept. */
  const arrive = (batches: TaskPacket[][]) => batches.reduce<TaskPacket[]>((held, batch) => capLiveTasks([...held, ...batch]), []);
  const shuffled = <T,>(list: T[], seed: number) => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) { seed = (seed * 1103515245 + 12345) % 2 ** 31; const j = seed % (i + 1); [copy[i], copy[j]] = [copy[j], copy[i]]; }
    return copy;
  };

  test('each member keeps their oldest cap-full of live tasks; others are not affected', () => {
    const flood = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER + 50 }, (_, i) => newTask(alice, i));
    const kept = capLiveTasks([...flood, newTask(bob, 9999)]);
    expect(kept.filter(p => p.body.memberId === alice).map(p => p.body.at)).toEqual(flood.slice(0, MAX_LIVE_TASKS_PER_MEMBER).map(p => p.body.at));
    expect(kept.filter(p => p.body.memberId === bob)).toHaveLength(1);
  });

  test('devices that receive the same operations in different batches and orders keep the same board', () => {
    const ops = [...Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER + 30 }, (_, i) => newTask(alice, i)), newTask(bob, 1)];
    const removed = ops[3].body, edited = ops[7].body;
    ops.push({ body: { ...removed, id: crypto.randomUUID(), revision: 2, removed: true }, signature: '' });
    ops.push({ body: { ...edited, id: crypto.randomUUID(), revision: 2, notes: 'edited' }, signature: '' });
    const boards = [1, 2, 3, 4].map(seed => {
      const order = shuffled(ops, seed), size = 7 * seed;
      const batches = Array.from({ length: Math.ceil(order.length / size) }, (_, i) => order.slice(i * size, (i + 1) * size));
      return JSON.stringify(foldBoard(arrive(batches).map(p => p.body)));
    });
    expect(new Set(boards).size).toBe(1);
    expect(JSON.parse(boards[0])).toHaveLength(MAX_LIVE_TASKS_PER_MEMBER + 1);
  });

  test('an older task arriving late takes the place of the newest; a removal frees a place', () => {
    const tasks = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER + 1 }, (_, i) => newTask(alice, i));
    const late = arrive([tasks.slice(1), [tasks[0]]]).map(p => p.body.taskId);
    expect(late).not.toContain(tasks.at(-1)!.body.taskId);
    expect(late).toContain(tasks[0].body.taskId);
    const removal: TaskPacket = { body: { ...tasks[0].body, id: crypto.randomUUID(), revision: 2, removed: true }, signature: '' };
    expect(capLiveTasks([...tasks, removal]).map(p => p.body.taskId)).toContain(tasks.at(-1)!.body.taskId);
  });

  test('an edit by someone else that arrives before its task is kept once the task arrives', () => {
    const task = newTask(alice, 1), edit: TaskPacket = { body: { ...task.body, id: crypto.randomUUID(), memberId: bob, revision: 2, notes: 'by Bob' }, signature: '' };
    const bobFull = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER }, (_, i) => newTask(bob, i));
    // Alone, Bob's edit is the task's first step and counts against Bob, who is at the cap; with Alice's step it is Alice's.
    // (Dropped meanwhile, it comes back in the next exchange; here it arrives again with the task.)
    expect(arrive([bobFull, [edit], [task, edit]]).map(p => p.body.id)).toContain(edit.body.id);
  });

  test("this device refuses to sign a new task past its member's cap", () => {
    const held = Array.from({ length: MAX_LIVE_TASKS_PER_MEMBER }, (_, i) => newTask(alice, i).body);
    expect(mayAddTask(held, newTask(alice, 5000).body)).toBe(false);
    expect(mayAddTask(held, newTask(bob, 5000).body)).toBe(true);
    expect(mayAddTask(held.slice(1), newTask(alice, 5000).body)).toBe(true);
  });
});

describe('reaction cap', () => {
  const reaction = (memberId: string, messageId: string, revision = 1, removed = false, at = 1): ReactionPacket => ({
    body: { kind: 'reaction', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId, messageId, emoji: '👍', revision, at, ...(removed ? { removed: true as const } : {}) } as ReactionBody,
    signature: '' });
  const full = Array.from({ length: MAX_REACTION_KEYS_PER_MEMBER }, (_, i) => reaction(alice, crypto.randomUUID(), 1, false, i + 1));

  test('a member past the cap keeps their newest reactions; others are not affected', () => {
    const newer = reaction(alice, crypto.randomUUID(), 1, false, 10_000);
    const kept = capReactions([...full, newer, reaction(bob, crypto.randomUUID())]);
    expect(kept).toHaveLength(MAX_REACTION_KEYS_PER_MEMBER + 1);
    expect(kept).toContain(newer);
    expect(kept).not.toContain(full[0]);
  });

  test('a removal frees a place, and removals never count', () => {
    const removal = reaction(alice, full[5].body.messageId, 2, true, 50);
    expect(capReactions([...full, removal, reaction(alice, crypto.randomUUID(), 1, false, 10_000)])).toContain(full[0]);
  });

  test('devices that receive the same reactions in any order show the same chips', () => {
    const ops = [...full, ...Array.from({ length: 40 }, (_, i) => reaction(alice, crypto.randomUUID(), 1, false, 500 + i)), reaction(alice, full[9].body.messageId, 2, true, 600)];
    const chips = [1, 2, 3].map(seed => {
      let held: ReactionPacket[] = [];
      const order = [...ops];
      for (let i = order.length - 1; i > 0; i--) { seed = (seed * 1103515245 + 12345) % 2 ** 31; const j = seed % (i + 1); [order[i], order[j]] = [order[j], order[i]]; }
      for (let i = 0; i < order.length; i += 9) held = capReactions([...held, ...order.slice(i, i + 9)]);
      return JSON.stringify(foldReactions(held.map(p => p.body)).sort((a, b) => a.messageId < b.messageId ? -1 : 1));
    });
    expect(new Set(chips).size).toBe(1);
  });
});

describe('VFS serve cost limiter (B1) and post-padding relay byte estimator (M4)', () => {
  test('VfsServeCostLimiter charges proportional response cost and imposes bounded cooldown on heavy floods', () => {
    let now = 0;
    const limiter = new VfsServeCostLimiter(() => now, 120, VFS_SERVE_BURST_UNITS);

    // Serving 4 heavy 14 KB / 64-record pages (~15 units each) exhausts the 48-unit burst quickly.
    let served = 0;
    for (let i = 0; i < 6; i++) {
      if (limiter.admit('spammer', 1)) {
        served++;
        limiter.charge('spammer', VfsServeCostLimiter.responseExtraCost(14_000, 64));
      }
    }
    expect(served).toBeLessThanOrEqual(4);
    expect(limiter.admit('spammer', 1)).toBe(false);
    const waitMs = limiter.retryAfterMs('spammer', 1);
    expect(waitMs).toBeGreaterThanOrEqual(250);
    expect(waitMs).toBeLessThanOrEqual(30_000);

    // Another peer is completely isolated from the spammer's debt.
    expect(limiter.admit('honest-peer', 1)).toBe(true);

    // After waiting out the cooldown, spammer is admitted again.
    now += waitMs + 1000;
    expect(limiter.admit('spammer', 1)).toBe(true);

    // R2-M3: Empty replies that scanned large room history still charge proportional scan units!
    expect(VfsServeCostLimiter.responseExtraCost(0, 0, 0)).toBe(0);
    expect(VfsServeCostLimiter.responseExtraCost(0, 0, 256)).toBe(8);
    expect(VfsServeCostLimiter.responseExtraCost(2048, 8, 64)).toBe(4);
    const scanLimiter = new VfsServeCostLimiter(() => now, 120, 20);
    expect(scanLimiter.admit('scanner', 1)).toBe(true);
    scanLimiter.charge('scanner', VfsServeCostLimiter.responseExtraCost(0, 0, 640)); // 20 scan units
    expect(scanLimiter.admit('scanner', 1)).toBe(false);
  });

  test('estimatePaddedRelayWireBytes accounts for relay padding buckets, AES-GCM tag, base64, and recipient wraps', () => {
    const tiny = { kind: 'vfs-have', v: 1, roomId: 'r', deviceId: 'd', frontierHash: '0'.repeat(64), latestEpoch: 1, heads: {} };
    const tinyEstimate = estimatePaddedRelayWireBytes(tiny, 1);
    // Tiny packet pads to 1024 B bucket -> +16 B tag -> 1388 B base64 + ~615 B envelope = ~2003 B (NOT ~130 B!).
    expect(tinyEstimate).toBeGreaterThan(1_800);
    expect(tinyEstimate).toBeLessThan(2_600);

    // 5 KB packet jumps to 16 KiB padding bucket -> ~22.5 KiB on the wire.
    const med = { kind: 'vfs-ops', payload: 'x'.repeat(5_000) };
    const medEstimate = estimatePaddedRelayWireBytes(med, 1);
    expect(medEstimate).toBeGreaterThan(22_000);
    expect(medEstimate).toBeLessThan(24_000);

    // More recipients add per-recipient key-wrap bytes.
    expect(estimatePaddedRelayWireBytes(tiny, 4)).toBeGreaterThan(tinyEstimate + 400);
  });
});
