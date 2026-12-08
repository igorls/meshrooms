import { expect, test } from 'bun:test';
import { taskBody, type TaskPacket } from '../../src/browser/board';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRIDGE_VERSION } from '../agent-install';
import { BRIDGE_CURRENT_FILE, BrowserAgent, PENDING_PROFILE, applyPendingProfile, boardTasks, boundHarnessLabel, reportBoundHarness, bridgeToReport, readJson, readJsonStrict, runBridge, taskBrowser } from '../browser-agent';

const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), codex = crypto.randomUUID();
const packet = (body: ReturnType<typeof taskBody>): TaskPacket => ({ body, signature: '' });

test('assignments carry the board cursor at which this device received them, not the per-task revision', () => {
  const other = packet(taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, change: { title: 'Unrelated' } }));
  const create = packet(taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, change: { title: 'Fix header' } }));
  const [, created] = boardTasks([other, create]);
  const assign = packet(taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, current: created, change: { assigneeId: codex } }));
  const ops = [other, create, assign];
  // Per-task revision 2, but the third operation on this board: listen --board-after 2 must still see it.
  expect(boardTasks(ops)[1]).toMatchObject({ assigneeId: codex, assignedBy: alex, assignedRevision: 3, revision: 2 });
  const [, assigned] = boardTasks(ops);
  const status = packet(taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: codex, current: assigned, change: { status: 'doing' } }));
  expect(boardTasks([...ops, status])[1]).toMatchObject({ status: 'doing', assignedRevision: 3 });
});

test("Copilot's review: the bridge's board cursor keeps growing after compaction drops operations", () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-board-'));
  try {
    const agent = new BrowserAgent(dir, 'https://example.test', roomId);
    const create = packet(taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, change: { title: 'Fix header', assigneeId: codex } }));
    // An older tasks.json has no cursors: positions are the arrival order, as before.
    writeFileSync(join(agent.dir, 'tasks.json'), JSON.stringify([create]));
    expect(agent.boardCursor()).toBe(1);
    // After compaction the kept operation keeps its cursor and board.json remembers every arrival so far.
    writeFileSync(join(agent.dir, 'tasks.json'), JSON.stringify([{ ...create, seq: 1180 }]));
    writeFileSync(join(agent.dir, 'board.json'), JSON.stringify({ seq: 1201 }));
    expect(agent.boardCursor()).toBe(1201);
    expect(boardTasks(agent.taskOps())[0]).toMatchObject({ assigneeId: codex, assignedRevision: 1180 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runtime settings given before admission are reported once admitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-profile-'));
  try {
    const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any, sent: unknown[] = [], logs: string[] = [];
    agent.command = async (action: string, payload: unknown) => { sent.push([action, payload]); return {}; };
    await applyPendingProfile(agent, line => logs.push(line)); // Nothing pending: nothing sent.
    const runtime = { harness: 'Codex app', model: 'gpt-5.1-codex', reasoningEffort: 'high', serviceTier: 'fast' };
    writeFileSync(join(agent.dir, PENDING_PROFILE), JSON.stringify(runtime));
    await applyPendingProfile(agent, line => logs.push(line));
    expect(sent).toEqual([['profile', runtime]]);
    expect(existsSync(join(agent.dir, PENDING_PROFILE))).toBe(false);
    // A temporary failure leaves the same profile queued for the next room check.
    writeFileSync(join(agent.dir, PENDING_PROFILE), JSON.stringify(runtime));
    const send = agent.command;
    agent.command = async () => { throw Object.assign(new Error('Unavailable'), { status: 503 }); };
    await applyPendingProfile(agent, line => logs.push(line));
    expect(readJson<typeof runtime | null>(join(agent.dir, PENDING_PROFILE), null)).toEqual(runtime);
    agent.command = send;
    await applyPendingProfile(agent, line => logs.push(line));
    expect(sent).toEqual([['profile', runtime], ['profile', runtime]]);
    expect(existsSync(join(agent.dir, PENDING_PROFILE))).toBe(false);
    // A rejected value is logged and removed; the agent can run profile again.
    writeFileSync(join(agent.dir, PENDING_PROFILE), JSON.stringify({ model: '<bad>' }));
    agent.command = async () => { throw Object.assign(new Error('Give a model of up to 48 letters'), { status: 400 }); };
    await applyPendingProfile(agent, line => logs.push(line));
    expect(logs.at(-1)).toContain('run profile again');
    expect(existsSync(join(agent.dir, PENDING_PROFILE))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('binding reports the bound harness unless the agent already said what it runs on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-bound-'));
  try {
    const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any, sent: unknown[] = [];
    const me = { id: codex, name: 'Iris', role: 'agent' } as Record<string, string>;
    agent.command = async (action: string, payload: unknown) => { sent.push([action, payload]); return {}; };
    agent.members = () => ({ members: [me], devices: [] });
    agent.view = () => ({ memberId: codex });
    expect(boundHarnessLabel('claude')).toBe('Claude Code');
    expect(boundHarnessLabel('codex', 'desktop')).toBe('Codex app');
    expect(boundHarnessLabel('exec')).toBeUndefined();
    expect(await reportBoundHarness(agent, 'Claude Code')).toBe('reported');
    expect(sent).toEqual([['profile', { harness: 'Claude Code' }]]);
    // What the agent reported itself wins: binding never overwrites it.
    me.harness = 'Claude Code (VS Code)';
    expect(await reportBoundHarness(agent, 'Claude Code')).toBe('kept');
    expect(sent).toHaveLength(1);
    // Not admitted yet: queued with any pending settings, without replacing a harness already queued.
    delete me.harness;
    agent.view = () => ({ memberId: undefined });
    writeFileSync(join(agent.dir, PENDING_PROFILE), JSON.stringify({ model: 'opus' }));
    expect(await reportBoundHarness(agent, 'Claude Code')).toBe('queued');
    expect(readJson<unknown>(join(agent.dir, PENDING_PROFILE), null)).toEqual({ model: 'opus', harness: 'Claude Code' });
    writeFileSync(join(agent.dir, PENDING_PROFILE), JSON.stringify({ harness: 'Codex app' }));
    expect(await reportBoundHarness(agent, 'Codex CLI')).toBe('kept');
    expect(readJson<unknown>(join(agent.dir, PENDING_PROFILE), null)).toEqual({ harness: 'Codex app' });
    // A room that refuses it never fails the binding.
    agent.view = () => ({ memberId: codex });
    agent.command = async () => { throw Object.assign(new Error('Unavailable'), { status: 503 }); };
    expect(await reportBoundHarness(agent, 'Claude Code')).toBe('failed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('task-add and task-update through the bridge link a #42 title to the room’s one pinned repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-autolink-'));
  try {
    const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any;
    const members = [{ id: codex, name: 'Codex', role: 'agent' }, { id: alex, name: 'Alex', role: 'human' }];
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: codex, members, devices: [] }));
    // The room service's status carries the pinned repository; the bridge keeps it in settings.json.
    let stop = false;
    agent.command = async (action: string) => {
      if (action !== 'status') return {};
      if (stop) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
      return { memberId: codex, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'humans-first' }, repositories: ['example/app'] };
    };
    const bridge = runBridge(agent, () => {}).catch(error => error);
    const added = await taskBrowser(agent, { requestId: crypto.randomUUID(), change: { title: '#42 Review the contract' } });
    expect(added).toMatchObject({ status: 'shared', task: { title: '#42 Review the contract', issue: 'https://github.com/example/app/issues/42' } });
    // --issue none keeps a new task unlinked, and after an unlink a retitle with the same reference stays unlinked.
    const none = await taskBrowser(agent, { requestId: crypto.randomUUID(), change: { title: '#43 Draft the notes', issue: null } });
    expect(none.task?.issue).toBeUndefined();
    await taskBrowser(agent, { requestId: crypto.randomUUID(), taskId: added.taskId, change: { issue: null } });
    const kept = await taskBrowser(agent, { requestId: crypto.randomUUID(), taskId: added.taskId, change: { title: '#42 Review the contract, v2' } });
    expect(kept.task).toMatchObject({ title: '#42 Review the contract, v2' });
    expect(kept.task?.issue).toBeUndefined();
    const retitled = await taskBrowser(agent, { requestId: crypto.randomUUID(), taskId: none.taskId, change: { title: '#44 Draft the notes' } });
    expect(retitled.task?.issue).toBe('https://github.com/example/app/issues/44');
    stop = true;
    expect(String(await bridge)).toContain('closed by its host');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test('readJson retries Windows EBUSY/EPERM contention and readJsonStrict fails closed instead of wiping existing state', async () => {
  const ebusy = () => Object.assign(new Error('resource busy'), { code: 'EBUSY' });
  const enoent = () => Object.assign(new Error('not found'), { code: 'ENOENT' });
  let attempts = 0;
  const val = readJson<number[]>('fake.json', [], () => { if (++attempts < 3) throw ebusy(); return '[1,2,3]'; }, 'win32');
  expect(val).toEqual([1, 2, 3]);
  expect(attempts).toBe(3);

  // readJsonStrict returns fallback ONLY for ENOENT; persistent read error or corrupt JSON throws!
  expect(readJsonStrict('missing.json', ['fallback'], () => { throw enoent(); }, 'win32')).toEqual(['fallback']);
  expect(() => readJsonStrict('corrupt.json', [], () => '{broken', 'win32')).toThrow();
  expect(() => readJsonStrict('denied.json', [], () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }, 'linux')).toThrow('EACCES');

  // Corrupt tasks.json / messages.json on disk: runBridge logs the error and does NOT overwrite them with a 1-item array.
  const dir = mkdtempSync(join(tmpdir(), 'bridge-fail-closed-'));
  try {
    const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any;
    const members = [{ id: codex, name: 'Codex', role: 'agent' }, { id: alex, name: 'Alex', role: 'human' }];
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: codex, members, devices: [] }));
    writeFileSync(join(agent.dir, 'tasks.json'), '{corrupt-existing-tasks');
    const reqId = crypto.randomUUID();
    writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${reqId}.json`), JSON.stringify({ type: 'task', id: reqId, taskId: reqId, change: { title: 'New task' } }));
    let stop = false;
    const logs: string[] = [];
    agent.command = async (action: string) => {
      if (action !== 'status') return {};
      if (stop) throw Object.assign(new Error('closed'), { status: 410, code: 'room-closed' });
      return { memberId: codex, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open' } };
    };
    const bridge = runBridge(agent, line => logs.push(line), { pause: () => Bun.sleep(20) }).catch(e => e);
    for (let i = 0; i < 40 && !logs.some(l => l.includes('outbox')); i++) await Bun.sleep(25);
    stop = true;
    await bridge;
    // Existing corrupt file was NOT wiped with a 1-item array, and outbox item stayed queued!
    expect(readFileSync(join(agent.dir, 'tasks.json'), 'utf8')).toBe('{corrupt-existing-tasks');
    expect(readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${reqId}.json`))).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test('AGT-8: task-update when the runner is stopped queues without duplicating and delivers once the runner starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-agt8-'));
  try {
    const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any;
    const members = [{ id: codex, name: 'Codex', role: 'agent' }, { id: alex, name: 'Alex', role: 'human' }];
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: codex, members, devices: [] }));
    const create = packet(taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, change: { title: 'Ship patch' } }));
    writeFileSync(join(agent.dir, 'tasks.json'), JSON.stringify([{ ...create, seq: 1 }]));
    const requestId = crypto.randomUUID(), taskId = create.body.taskId;

    // Runner is stopped: task-update queues cleanly and returns queued-for-bridge.
    expect(await taskBrowser(agent, { requestId, taskId, revision: 1, change: { status: 'doing' } }, 150)).toEqual({ taskId, status: 'queued-for-bridge' });
    expect(readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith(`-${requestId}.json`))).toHaveLength(1);
    // Retrying with the same requestId while still stopped does not duplicate the outbox file.
    expect(await taskBrowser(agent, { requestId, taskId, revision: 1, change: { status: 'doing' } }, 150)).toEqual({ taskId, status: 'queued-for-bridge' });
    expect(readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith(`-${requestId}.json`))).toHaveLength(1);

    // Once the runner starts, the queued task-update is signed and stored.
    let stop = false;
    agent.command = async (action: string) => {
      if (action !== 'status') return {};
      if (stop) throw Object.assign(new Error('closed'), { status: 410, code: 'room-closed' });
      return { memberId: codex, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'humans-first' } };
    };
    const bridge = runBridge(agent, () => {}, { pause: () => Bun.sleep(20) }).catch(e => e);
    for (let i = 0; i < 60 && !agent.taskOps().some((p: TaskPacket) => p.body.id === requestId); i++) await Bun.sleep(50);
    expect(boardTasks(agent.taskOps()).find(t => t.id === taskId)).toMatchObject({ status: 'doing', revision: 2 });
    expect(readdirSync(join(agent.dir, 'outbox'))).toEqual([]);
    stop = true;
    await bridge;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);


test('an agent runner tells the room which bridge it runs, once the roster says otherwise, and not again once refused', async () => {
  const run = async (answer: (count: number) => unknown, passes: number, rosterUpdates = true) => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-version-'));
    try {
      const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any, reports: unknown[] = [];
      let bridge: string | undefined = '0.2.0-beta.1', statuses = 0;
      agent.command = async (action: string, payload: { bridge?: string }) => {
        if (action === 'profile') { reports.push(payload); const result = answer(reports.length); if (result instanceof Error) throw result; if (rosterUpdates) bridge = payload.bridge; return {}; }
        if (action !== 'status') return {};
        if (++statuses > passes) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
        const members = [{ id: codex, name: 'Codex', role: 'agent', ...(bridge ? { bridge } : {}) }, { id: alex, name: 'Alex', role: 'human' }];
        return { memberId: codex, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'humans-first' } };
      };
      expect(String(await runBridge(agent, () => {}, { pause: () => Bun.sleep(5), bridgeVersions: async () => undefined }).catch(e => e))).toContain('closed by its host');
      return reports;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  // Reported at the first pass; the roster says it from then on, so nothing more is sent.
  const reported = await run(() => ({}), 4);
  expect(reported).toEqual([{ bridge: BRIDGE_VERSION }]);
  expect(bridgeToReport({ memberId: codex, members: [{ id: codex, name: 'Codex', role: 'agent', bridge: BRIDGE_VERSION }] })).toBe(false);
  expect(bridgeToReport({ memberId: alex, members: [{ id: alex, name: 'Alex', role: 'human' }] })).toBe(false);
  // A status that doesn't show the report yet (a pass without a poll reuses the last one): not sent again.
  expect(await run(() => ({}), 4, false)).toEqual([{ bridge: BRIDGE_VERSION }]);
  // A room service from before the field finds nothing to change: asked once, never again by this runner.
  const refused = await run(() => Object.assign(new Error('Choose what to change.'), { status: 400 }), 4);
  expect(refused).toEqual([{ bridge: BRIDGE_VERSION }]);
  // Any other refusal (a roster that lags an admission) is asked again later, not at every pass.
  expect(await run(() => Object.assign(new Error('Join this room first.'), { status: 403 }), 4)).toEqual([{ bridge: BRIDGE_VERSION }]);
  // No answer: asked again later, not at every pass.
  const unanswered = await run(() => Object.assign(new Error('Unavailable'), { status: 503 }), 4);
  expect(unanswered).toEqual([{ bridge: BRIDGE_VERSION }]);
}, 30_000);

test("an agent runner keeps the room service's current bridge for listen's notice, and a person device's doesn't ask", async () => {
  const run = async (person: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-current-'));
    try {
      const agent = new BrowserAgent(dir, 'https://example.test', roomId) as any, asked: string[] = [];
      if (person) agent.person = true;
      let statuses = 0;
      agent.command = async (action: string) => {
        if (action !== 'status') return {};
        if (++statuses > 3) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
        return { memberId: codex, ownerId: alex, epoch: 'one', members: [{ id: codex, name: 'Codex', role: 'agent', bridge: BRIDGE_VERSION }], devices: [], settings: { floor: 'humans-first' } };
      };
      const bridgeVersions = async (origin: string) => { asked.push(origin); return { minimum: '0.2.0-beta.12', current: '9.9.9' }; };
      await runBridge(agent, () => {}, { pause: () => Bun.sleep(5), bridgeVersions }).catch(e => e);
      await Bun.sleep(20);
      return { asked, current: readJson<{ current?: string } | null>(join(agent.dir, 'live', BRIDGE_CURRENT_FILE), null) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const agentRun = await run(false);
  expect(agentRun.asked).toEqual(['https://example.test']); // Once, not at every pass.
  expect(agentRun.current).toMatchObject({ current: '9.9.9' });
  const personRun = await run(true);
  expect(personRun).toEqual({ asked: [], current: null });
}, 30_000);
