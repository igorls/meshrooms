/**
 * Wake confinement with the operating system's calls injected: what the bridge changes, how it decides a wake may run,
 * and what it records. The real Windows calls are tested in windows-confinement.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CONFINEMENT_LINE, CONFINEMENT_SCOPE, DENY_MASK, FILE_ADD_FILE, FILE_READ_DATA, UNCONFINABLE, WAKE_CONFINE, WAKE_SID, WAKE_UNCONFINE, applyPlan, bindingSid, confine, confinedInvocation, confinementPlan,
  confinementProblems, deriveSid, describeConfinement, editDacl, parseWakeConfine, prepareWake, protectedRoot, rightsMask, unconfine, wakeDrift, wakeRuntime, type ConfinementOs, type ConfinementPlan } from './wake-confinement';
import { bindingsTable, confinedRun, confinementInput, osConfined, type listBindings } from './agent-cli';
import type { WatchConfig } from './agent-watch';

const temps: string[] = [];
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });
/** A home folder with a `.meshrooms` folder holding one agent with one room, a daemon folder, another agent and a workspace. */
function layout() {
  const home = mkdtempSync(join(tmpdir(), 'mr-confine-unit-')); temps.push(home);
  const meshrooms = join(home, '.meshrooms'), agentHome = join(meshrooms, 'agents-a'), roomDir = join(agentHome, 'browser-agents', 'room-1');
  const workspace = join(home, 'work'), bin = join(meshrooms, 'bin');
  for (const dir of [roomDir, join(roomDir, 'outbox'), join(meshrooms, 'daemon'), join(meshrooms, 'agents-b', 'browser-agents', 'room-2'), workspace, bin]) mkdirSync(dir, { recursive: true });
  for (const file of [join(roomDir, 'identity.json'), join(roomDir, 'room.json'), join(agentHome, 'reply-key.json'), join(meshrooms, 'daemon', 'control.json'), join(meshrooms, 'agents-b', 'browser-agents', 'room-2', 'identity.json'), join(bin, 'launcher.js')])
    writeFileSync(file, '{}');
  return { home, meshrooms, agentHome, roomDir, workspace, bin, input: { agentHome, roomDir, runtime: [bin], cwd: workspace, home } };
}
const planOf = (input: Parameters<typeof confinementPlan>[0]) => { const plan = confinementPlan(input); if ('problem' in plan) throw new Error(plan.problem); return plan; };
/**
 * Permissions in memory: each path's DACL text, and a checker that says a wake may read a path unless the path or a
 * folder above it carries the wake SID's deny, with the binding's allow nearer winning, as Windows orders them.
 */
function fakeOs(initial: Record<string, string> = {}) {
  const dacls = new Map(Object.entries(initial).map(([path, dacl]) => [resolve(path).toLowerCase(), dacl]));
  const writes: string[] = [], runs: string[][] = [];
  const read = (path: string) => dacls.get(resolve(path).toLowerCase());
  const os: ConfinementOs & { writes: string[]; runs: string[][]; dacls: typeof dacls; exit: number } = {
    writes, runs, dacls, exit: 0,
    readDacl: path => read(path) ?? 'D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)',
    writeDacl: (path, sddl) => { writes.push(path); dacls.set(resolve(path).toLowerCase(), sddl); },
    checker: sids => ({
      can(path, access) {
        // Walk up: the nearest entry about one of the token's SIDs decides; none: the user's own rights allow.
        for (let at = resolve(path); ; at = resolve(at, '..')) {
          const dacl = read(at) ?? '';
          const own = at === resolve(path);
          for (const ace of dacl.match(/\([^()]*\)/g) ?? []) {
            const [type, flags, rights, , , sid] = ace.slice(1, -1).split(';');
            if (!sids.includes(sid) || (!own && !flags.includes('CI') && !flags.includes('OI'))) continue;
            const mask = rightsMask(rights) ?? 0;
            if (mask & access) return type === 'A';
          }
          if (resolve(at, '..') === at) return true;
        }
      },
      close() {},
    }),
    run: (sids, file, args) => { runs.push([...sids, file, ...args]); return os.exit; },
  };
  return os;
}

describe('SIDs', () => {
  test('are application-defined resource-manager SIDs, stable, and one per room folder whatever its letter case', () => {
    expect(WAKE_SID).toMatch(/^S-1-9(-\d+){6}$/);
    expect(deriveSid('wake')).toBe(WAKE_SID);
    expect(bindingSid('/a/Room')).toBe(bindingSid('/a/room'));
    expect(bindingSid('/a/room')).not.toBe(bindingSid('/a/room-2'));
    expect(bindingSid('/a/room')).not.toBe(WAKE_SID);
  });
});

describe('the protected folder', () => {
  test('is the .meshrooms folder holding the agent folder, else the agent folder alone', () => {
    const home = resolve('/home/me');
    expect(protectedRoot(join(home, '.meshrooms', 'agents-x'), home)).toEqual({ root: join(home, '.meshrooms') });
    expect(protectedRoot(join(home, '.MeshRooms', 'agents'), home)).toEqual({ root: join(home, '.MeshRooms') });
    expect(protectedRoot(resolve('/srv/agents/one'), home)).toEqual({ root: resolve('/srv/agents/one') });
  });
  test('is never a drive root or a folder holding the home folder', () => {
    const home = resolve('/home/me');
    expect(protectedRoot(resolve('/'), home)).toEqual({ problem: expect.stringContaining('drive root') });
    expect(protectedRoot(resolve('/home'), home)).toEqual({ problem: expect.stringContaining('holds the home folder') });
  });
  test('a plan denies the root to every wake, opens the room folder for its binding, closes identity.json again, and opens the runtime inside the root', () => {
    const l = layout(), plan = planOf({ ...l.input, runtime: [l.bin, l.meshrooms, l.workspace] });
    const sid = bindingSid(l.roomDir);
    expect(plan.roots).toEqual([l.meshrooms]);
    expect(plan.holes).toEqual([l.roomDir, l.bin]);
    expect(plan.entries.map(e => [e.path, e.aces])).toEqual([
      [l.meshrooms, [`(D;OICI;0x${DENY_MASK.toString(16)};;;${WAKE_SID})`, '(A;OICI;FA;;;OW)']],
      [l.roomDir, [`(A;OICI;0x1200a9;;;${sid})`]],
      ...['live', 'outbox', 'files', 'wants', 'wake'].map(sub => [join(l.roomDir, sub), [`(A;OICI;0x1301bf;;;${sid})`]]),
      [join(l.roomDir, 'identity.json'), [`(D;;0x${DENY_MASK.toString(16)};;;${WAKE_SID})`]],
      [l.bin, [`(A;OICI;0x1200a9;;;${WAKE_SID})`]],
    ]);
  });
  test('a plan is refused when the working folder is inside the protected folder, unless it is in the room folder', () => {
    const l = layout();
    expect(confinementPlan({ ...l.input, cwd: join(l.meshrooms, 'project') })).toEqual({ problem: expect.stringContaining('working folder') });
    expect(confinementPlan({ ...l.input, cwd: join(l.agentHome, 'browser-agents', 'room-9') })).toEqual({ problem: expect.stringContaining('working folder') });
    // Antigravity and the new-session run work in the wake folder, DeepSeek Harness in the room folder: the wake's own.
    expect('problem' in planOf({ ...l.input, cwd: join(l.roomDir, 'wake') })).toBe(false);
    expect('problem' in planOf({ ...l.input, cwd: l.roomDir })).toBe(false);
  });
  test('a plan is refused when a runtime folder contains or equals the agent home or room folder', () => {
    const l = layout();
    // Runtime folder containing the agent home (nested inside .meshrooms).
    const team = join(l.meshrooms, 'team');
    const nestedAgent = join(team, 'agents-nested');
    const nestedRoom = join(nestedAgent, 'browser-agents', 'room-nested');
    expect(confinementPlan({ agentHome: nestedAgent, roomDir: nestedRoom, runtime: [team], cwd: l.workspace, home: l.home }))
      .toEqual({ problem: expect.stringContaining('agent folder') });
    // Runtime folder equal to the agent home.
    expect(confinementPlan({ ...l.input, runtime: [l.agentHome] }))
      .toEqual({ problem: expect.stringContaining('agent folder') });
    // Runtime folder equal to the room folder's parent (browser-agents).
    expect(confinementPlan({ ...l.input, runtime: [dirname(l.roomDir)] }))
      .toEqual({ problem: expect.stringContaining('room folder') });
    // Runtime folder equal to or inside the room folder.
    expect(confinementPlan({ ...l.input, runtime: [l.roomDir] }))
      .toEqual({ problem: expect.stringContaining('room folder') });
    expect(confinementPlan({ ...l.input, runtime: [join(l.roomDir, 'wake')] }))
      .toEqual({ problem: expect.stringContaining('room folder') });
    // Falling back to read rules leaves permissions untouched and surfaces the reason.
    const os = fakeOs();
    expect(confine({ ...l.input, runtime: [dirname(l.roomDir)] }, os))
      .toEqual({ kind: 'rules', reason: expect.stringContaining('room folder') });
    expect(os.writes).toEqual([]);
  });
});

describe('DACL edits', () => {
  const sid = 'S-1-9-1-2-3-4-5-6', other = 'S-1-9-9-9-9-9-9-9';
  test('put the deny first, replace the bridge\'s earlier entries, keep everyone else\'s, and leave inherited ones to Windows', () => {
    const current = `D:AI(A;;FA;;;S-1-5-21-1)(D;OICI;0x1;;;${sid})(A;OICI;0x1200a9;;;OW)(A;OICIID;FA;;;SY)(A;;0x1200a9;;;${other})`;
    const { sddl, changed } = editDacl(current, { aces: [`(D;OICI;0xd017f;;;${sid})`, '(A;OICI;FA;;;OW)'], replace: [sid] });
    expect(changed).toBe(true);
    expect(sddl).toBe(`D:(D;OICI;0xd017f;;;${sid})(A;OICI;FA;;;OW)(A;;FA;;;S-1-5-21-1)(A;;0x1200a9;;;${other})`);
  });
  test('change nothing when the entries are already there, however Windows writes them back', () => {
    const written = `D:AI(D;CIOI;0xd017f;;;${sid})(A;CIOI;0x1f01ff;;;OW)(A;OICIID;FA;;;SY)`;
    expect(editDacl(written, { aces: [`(D;OICI;0xd017f;;;${sid})`, '(A;OICI;FA;;;OW)'], replace: [sid] }).changed).toBe(false);
  });
  test('keep a protected DACL protected', () => {
    expect(editDacl('D:PAI(A;;FA;;;SY)', { aces: [`(D;;0xd017f;;;${sid})`], replace: [sid] }).sddl).toBe(`D:P(D;;0xd017f;;;${sid})(A;;FA;;;SY)`);
  });
  test('read rights in every form SDDL uses', () => {
    expect(rightsMask('0x1200a9')).toBe(0x1200a9);
    expect(rightsMask('FA')).toBe(0x1f01ff);
    expect(rightsMask('CCDCLCSWRPWPDTLOCRSDRCWDWO')).toBe(0xf01ff);
    expect(rightsMask('ZZ')).toBeUndefined();
    expect(() => editDacl('O:SY', { aces: [], replace: [] })).toThrow('Unexpected permissions');
  });
  test('applying a plan writes only what differs and skips paths that are not there', () => {
    const l = layout(), plan = planOf(l.input), os = fakeOs();
    os.readDacl = path => path.endsWith('wants') ? undefined : os.dacls.get(resolve(path).toLowerCase()) ?? 'D:AI(A;OICIID;FA;;;SY)';
    const first = applyPlan(plan, os);
    expect(first).not.toContain(join(l.roomDir, 'wants'));
    expect(first).toContain(l.meshrooms);
    expect(applyPlan(plan, os)).toEqual([]);
  });
});

describe('the drift check', () => {
  const applied = () => { const l = layout(), plan = planOf(l.input), os = fakeOs(); applyPlan(plan, os); return { l, plan, os }; };
  test('finds nothing when every protected file is refused and the room folder is open', () => {
    const { plan, os } = applied();
    expect(confinementProblems(plan, os)).toEqual([]);
  });
  test('names what a wake could read: a file with its own permissions, a replaced identity.json, a root without its deny', () => {
    const { l, plan, os } = applied();
    os.dacls.set(join(l.agentHome, 'reply-key.json').toLowerCase(), `D:(A;;0x1200a9;;;${WAKE_SID})`);
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('reply-key.json')]);
    os.dacls.delete(join(l.agentHome, 'reply-key.json').toLowerCase());
    os.dacls.delete(join(l.roomDir, 'identity.json').toLowerCase());
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('identity.json')]);
    os.dacls.set(l.meshrooms.toLowerCase(), 'D:AI(A;OICIID;FA;;;SY)');
    expect(confinementProblems(plan, os)[0]).toMatch(/a wake could read .* and \d+ more/);
  });
  test('looks for identity.json at any depth of the room folder, and skips links', () => {
    const { l, plan, os } = applied();
    mkdirSync(join(l.roomDir, 'files', 'deep'), { recursive: true });
    writeFileSync(join(l.roomDir, 'files', 'deep', 'IDENTITY.json'), '{}');
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('IDENTITY.json')]);
    rmSync(join(l.roomDir, 'files', 'deep'), { recursive: true });
    try { symlinkSync(l.workspace, join(l.meshrooms, 'link'), 'junction'); } catch { return; }
    expect(confinementProblems(plan, os)).toEqual([]);
  });
  test('says when the wake could not read its room folder or write the folders it writes', () => {
    const { l, plan, os } = applied();
    os.dacls.set(l.roomDir.toLowerCase(), `D:(D;OICI;0xd017f;;;${WAKE_SID})`);
    os.dacls.set(join(l.roomDir, 'outbox').toLowerCase(), `D:(A;OICI;0x1200a9;;;${plan.bindingSid})`);
    const problems = confinementProblems(plan, os);
    expect(problems).toContainEqual(expect.stringContaining('could not read its room folder'));
    expect(problems).toContainEqual(expect.stringContaining(`could not write ${join(l.roomDir, 'outbox')}`));
  });
  test('treats a folder the bridge opened for every wake at an earlier bind as a hole', () => {
    const { l, plan, os } = applied();
    mkdirSync(join(l.meshrooms, 'old-bun'));
    writeFileSync(join(l.meshrooms, 'old-bun', 'bun.exe'), '');
    os.dacls.set(join(l.meshrooms, 'old-bun').toLowerCase(), `D:(A;OICI;0x1200a9;;;${WAKE_SID})`);
    expect(confinementProblems(plan, os)).toEqual([]);
  });
  test('walks runtime holes for identity.json (any case) and recognisable agent or room folders', () => {
    const { l, plan, os } = applied();
    // Planted identity.json (mixed case) inside a runtime folder.
    const nested = join(l.bin, 'sub');
    mkdirSync(nested, { recursive: true });
    const planted = join(nested, 'IDENTITY.json');
    writeFileSync(planted, '{}');
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('IDENTITY.json')]);
    rmSync(planted);
    expect(confinementProblems(plan, os)).toEqual([]);

    // Recognisable room folder (room.json / watch.json) inside a runtime folder.
    const rogueRoom = join(l.bin, 'room-copy');
    mkdirSync(rogueRoom, { recursive: true });
    writeFileSync(join(rogueRoom, 'Room.JSON'), '{}');
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('Room.JSON')]);
    rmSync(rogueRoom, { recursive: true });

    // Recognisable agent folder (browser-agents directory or reply-key.json) inside a runtime folder.
    const rogueAgent = join(l.bin, 'agents-copy', 'browser-agents');
    mkdirSync(rogueAgent, { recursive: true });
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('browser-agents')]);
    rmSync(join(l.bin, 'agents-copy'), { recursive: true });

    const replyKey = join(l.bin, 'reply-key.json');
    writeFileSync(replyKey, '{}');
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('reply-key.json')]);
    rmSync(replyKey);
    expect(confinementProblems(plan, os)).toEqual([]);

    // Earlier-bind runtime hole (bridgeHole) is also scanned for identity.json and agent/room data.
    const oldHole = join(l.meshrooms, 'old-runtime');
    mkdirSync(oldHole, { recursive: true });
    os.dacls.set(oldHole.toLowerCase(), `D:(A;OICI;0x1200a9;;;${WAKE_SID})`);
    writeFileSync(join(oldHole, 'Identity.Json'), '{}');
    expect(confinementProblems(plan, os)).toEqual([expect.stringContaining('Identity.Json')]);
    rmSync(join(oldHole, 'Identity.Json'));
    expect(confinementProblems(plan, os)).toEqual([]);
  });
  test('reports a protected folder that is gone', () => {
    const { l, plan, os } = applied();
    rmSync(l.meshrooms, { recursive: true });
    expect(confinementProblems(plan, os)).toEqual([`${l.meshrooms} is gone`]);
  });
});

describe('binding', () => {
  test('records the OS confinement when the entries hold and a process under the token is refused', () => {
    const l = layout(), os = fakeOs(), cache = new Map<string, string | undefined>();
    const record = confine(l.input, os, { now: 5, bun: '/bin/bun', selfChecked: cache });
    expect(record).toEqual({ kind: 'os', mechanism: 'restricted-token', wakeSid: WAKE_SID, bindingSid: bindingSid(l.roomDir), roots: [l.meshrooms], appliedAt: 5 });
    expect(os.runs).toHaveLength(1);
    expect(os.runs[0].slice(0, 3)).toEqual([WAKE_SID, bindingSid(l.roomDir), '/bin/bun']);
    // The end-to-end check runs once per protected folder and process.
    confine(l.input, os, { bun: '/bin/bun', selfChecked: cache });
    expect(os.runs).toHaveLength(1);
  });
  test('records the read rules only, with the reason, when it can\'t be set up', () => {
    const l = layout();
    expect(confine(l.input, undefined)).toEqual({ kind: 'rules', reason: expect.stringContaining('not available') });
    expect(confine({ ...l.input, cwd: join(l.meshrooms, 'x') }, fakeOs())).toEqual({ kind: 'rules', reason: expect.stringContaining('working folder') });
    const refused = fakeOs(); refused.exit = 11;
    expect(confine(l.input, refused)).toEqual({ kind: 'rules', reason: expect.stringContaining('read a protected file') });
    const broken = fakeOs(); broken.writeDacl = () => { throw new Error('Setting the permissions failed (Windows error 5)'); };
    expect(confine(l.input, broken)).toEqual({ kind: 'rules', reason: expect.stringContaining('Windows error 5') });
    const leaky = fakeOs(); leaky.checker = () => ({ can: () => true, close() {} });
    expect(confine(l.input, leaky)).toEqual({ kind: 'rules', reason: expect.stringContaining('did not keep the confinement') });
  });
  test('the record says what it is, for watch-status and bindings', () => {
    expect(describeConfinement(undefined)).toMatchObject({ kind: 'rules', summary: 'best-effort read rules only', reason: expect.stringContaining('bind again') });
    expect(describeConfinement({ kind: 'rules', reason: 'r' })).toEqual({ kind: 'rules', summary: 'best-effort read rules only', reason: 'r' });
    expect(describeConfinement({ kind: 'os', mechanism: 'restricted-token', wakeSid: WAKE_SID, bindingSid: 'S', roots: ['/r'], appliedAt: 0 }))
      .toMatchObject({ kind: 'os', protects: ['/r'], appliedAt: '1970-01-01T00:00:00.000Z' });
  });
  test('wherever it is reported as active, it names its boundary exactly: file reads, and not native code', () => {
    const active = describeConfinement({ kind: 'os', mechanism: 'restricted-token', wakeSid: WAKE_SID, bindingSid: 'S', roots: ['/r'], appliedAt: 0 });
    // For programs: the boundary and that native code is not contained. For people: the same, in words.
    expect(active).toMatchObject({ boundary: 'file-reads', containsNativeCode: false, undo: WAKE_UNCONFINE });
    expect((active as { scope?: string }).scope).toBe(CONFINEMENT_SCOPE.scope);
    expect(CONFINEMENT_SCOPE.scope).toContain("Stops the wake's tools reading the protected folders by any path form");
    expect(CONFINEMENT_SCOPE.scope).toContain('does not contain code a wake manages to run natively, which could shed the restriction or open your other processes');
    // The rules-only record claims no boundary.
    expect(describeConfinement({ kind: 'rules', reason: 'r' })).not.toHaveProperty('boundary');
    // The bindings table: short, with the same limit.
    const row = { roomId: 'room-1-abcdef', title: 't', agent: 'a', harness: 'agy', session: null, wakes: { state: 'on' }, runner: null, lastWake: null,
      pending: { now: false, offeredAgain: 0, flagged: 0 } };
    const table = (confinement: unknown) => bindingsTable({ daemon: null, bindings: [{ ...row, confinement }] } as unknown as ReturnType<typeof listBindings>);
    expect(table(active)).toContain(`\n          confinement: ${CONFINEMENT_LINE}`);
    expect(CONFINEMENT_LINE).toBe('restricted token: file reads only, native code not contained');
    expect(table(describeConfinement({ kind: 'rules', reason: 'why' }))).toContain('\n          confinement: best-effort read rules only (why)');
  });
  test('a harness that can\'t work under the wake token keeps its own rules, and says why', () => {
    const l = layout(), os = fakeOs();
    expect(confine({ ...l.input, harness: 'codex' }, os)).toEqual({ kind: 'rules', reason: UNCONFINABLE.codex! });
    expect(UNCONFINABLE.codex).toContain('TLS');
    expect(os.writes).toEqual([]);
    for (const harness of ['claude', 'hermes', 'agy', 'dsh', 'exec']) expect(confine({ ...l.input, harness }, fakeOs()).kind).toBe('os');
  });
});

describe('before a wake', () => {
  const invocation = { file: 'C:/claude.exe', args: ['-p', '--continue'], stdin: 'prompt' };
  test('a confined binding runs the harness through the launcher\'s wrapper, under Bun', () => {
    const l = layout(), os = fakeOs(), record = confine(l.input, os);
    if (record.kind !== 'os') throw new Error(record.reason);
    const notes: string[] = [];
    const gate = prepareWake(record, l.input, invocation, { os, launcher: 'L.js', bun: 'B.exe', note: text => notes.push(text) });
    expect(gate).toEqual({ invocation: { file: 'B.exe', args: ['L.js', WAKE_CONFINE, record.bindingSid, '--', 'C:/claude.exe', '-p', '--continue'], stdin: 'prompt' } });
    expect(notes).toEqual([]);
    expect(parseWakeConfine((gate as { invocation: typeof invocation }).invocation.args.slice(2))).toEqual({ bindingSid: record.bindingSid, file: 'C:/claude.exe', args: ['-p', '--continue'] });
  });
  test('a drifted binding does not run, and says why', () => {
    const l = layout(), os = fakeOs(), record = confine(l.input, os);
    if (record.kind !== 'os') throw new Error(record.reason);
    os.dacls.set(join(l.roomDir, 'identity.json').toLowerCase(), 'D:AI(A;;FA;;;SY)');
    expect(prepareWake(record, l.input, invocation, { os, launcher: 'L', note: () => {} })).toEqual({ drift: expect.stringContaining('identity.json') });
    expect(prepareWake(record, l.input, invocation, { os: undefined, launcher: 'L', note: () => {} })).toEqual({ drift: expect.stringContaining('not available') });
    const failing = { ...os, checker: () => { throw new Error('boom'); } };
    expect(prepareWake(record, l.input, invocation, { os: failing, launcher: 'L', note: () => {} })).toEqual({ drift: expect.stringContaining('could not be checked: boom') });
  });
  test('a moved room or protected folder is drift', () => {
    const l = layout(), os = fakeOs(), record = confine(l.input, os);
    if (record.kind !== 'os') throw new Error(record.reason);
    expect(wakeDrift({ ...record, bindingSid: 'S-1-9-1-1-1-1-1-1' }, l.input, os)).toContain('another room folder');
    expect(wakeDrift({ ...record, roots: [join(l.home, 'elsewhere')] }, l.input, os)).toContain('moved');
    expect(wakeDrift(record, l.input, os)).toBeUndefined();
  });
  test('a binding with the read rules only runs as before, and says so', () => {
    const l = layout(), notes: string[] = [];
    expect(prepareWake({ kind: 'rules', reason: 'FAT volume' }, l.input, invocation, { os: fakeOs(), launcher: 'L', note: text => notes.push(text) })).toEqual({ invocation });
    expect(prepareWake(undefined, l.input, invocation, { os: fakeOs(), launcher: 'L', note: text => notes.push(text) })).toEqual({ invocation });
    expect(notes).toEqual([expect.stringContaining('FAT volume'), expect.stringContaining('bind again')]);
  });
  test('the wrapper\'s arguments are checked', () => {
    expect(() => parseWakeConfine(['S-1-5-12', '--', 'x'])).toThrow('Only the watcher');
    expect(() => parseWakeConfine([WAKE_SID, 'x'])).toThrow('Only the watcher');
    expect(() => parseWakeConfine([WAKE_SID, '--'])).toThrow('Only the watcher');
    expect(confinedInvocation({ file: 'f', args: [] as string[] }, { kind: 'os', mechanism: 'restricted-token', wakeSid: WAKE_SID, bindingSid: 'S', roots: [], appliedAt: 0 }, 'L', 'B').args).toEqual(['L', WAKE_CONFINE, 'S', '--', 'f']);
  });
  test('the runtime is the bridge\'s code, the launcher\'s and Bun\'s folders, and the harness\'s', () => {
    expect(wakeRuntime({ binDir: '/b', launcher: '/l/x.js', program: '/p/claude' }, '/u/bun')).toEqual(['/b', '/l', '/u', '/p']);
    expect(FILE_READ_DATA | FILE_ADD_FILE).toBe(3);
  });
});

describe('every spawned wake on Windows', () => {
  const config = (l: ReturnType<typeof layout>, extra: Partial<WatchConfig> = {}) => ({ roomId: 'room-1', harness: 'claude', cwd: l.workspace, maxWakesPerHour: 1, maxAgentWakesPerHour: 1,
    runTimeoutMinutes: 1, allowTools: [], launcher: join(l.bin, 'launcher.js'), agentHome: l.agentHome, binDir: l.bin, roomDir: l.roomDir, ...extra }) as WatchConfig;
  test('is confined, whatever the harness; desktop delivery spawns none, and other systems have none', () => {
    const l = layout();
    for (const harness of ['claude', 'codex', 'hermes', 'agy', 'dsh', 'exec'] as const) expect(osConfined(config(l, { harness }), 'win32')).toBe(true);
    expect(osConfined(config(l, { harness: 'codex', codexDelivery: 'desktop', unsandboxedDesktop: true }), 'win32')).toBe(false);
    expect(osConfined(config(l), 'linux')).toBe(false);
    expect(osConfined(config(l), 'darwin')).toBe(false);
  });
  test('is worked out for the folder the harness runs in', () => {
    const l = layout();
    expect(confinementInput(config(l, { harness: 'agy' })).cwd).toBe(join(l.roomDir, 'wake'));
    expect(confinementInput(config(l, { harness: 'dsh' })).cwd).toBe(l.roomDir);
    expect(confinementInput(config(l, { harness: 'claude' }))).toMatchObject({ cwd: l.workspace, harness: 'claude', agentHome: l.agentHome, roomDir: l.roomDir });
  });
  test('the new-session run is confined as a wake is, and runs as before where it can\'t be', () => {
    const l = layout(), run = { file: 'C:/claude.exe', args: ['-p'], stdin: 'x' };
    const confined = confinedRun(config(l, { cwd: join(l.roomDir, 'wake') }), run, fakeOs(), { platform: 'win32', bun: 'C:/bun.exe' });
    expect(confined).toEqual({ ...run, file: 'C:/bun.exe', args: [join(l.bin, 'launcher.js'), WAKE_CONFINE, bindingSid(l.roomDir), '--', 'C:/claude.exe', '-p'] });
    for (const harness of ['hermes', 'agy'] as const) expect(confinedRun(config(l, { harness, cwd: join(l.roomDir, 'wake') }), run, fakeOs(), { platform: 'win32', bun: 'C:/bun.exe' }).file).toBe('C:/bun.exe');
    // Codex can't work under the token; without the Windows calls, or on another system, nothing is wrapped.
    // Where it can't be confined it runs as before, and says so in one line with the reason: never silent.
    const notes: string[] = [], note = (line: string) => { notes.push(line); };
    expect(confinedRun(config(l, { harness: 'codex', cwd: join(l.roomDir, 'wake') }), run, fakeOs(), { platform: 'win32', note })).toBe(run);
    expect(confinedRun(config(l), run, undefined, { platform: 'win32', note })).toBe(run);
    expect(notes).toHaveLength(2);
    for (const line of notes) expect(line).toMatch(/^This new session runs with best-effort read rules only, not the operating system's confinement: .+\.$/);
    expect(notes[1]).toContain('the Windows calls it needs are not available here');
    // Elsewhere there is nothing to confine and nothing to say.
    expect(confinedRun(config(l), run, fakeOs(), { platform: 'linux', note })).toBe(run);
    expect(notes).toHaveLength(2);
  });
});

describe('undoing it', () => {
  test('wake-unconfine removes every entry bind added, and keeps the operator\'s own and the inherited ones', () => {
    const l = layout(), os = fakeOs({ [l.meshrooms]: 'D:P(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;FR;;;S-1-5-21-1-2-3-1002)' });
    const before = os.readDacl(l.meshrooms);
    expect(confine(l.input, os).kind).toBe('os');
    const plan = planOf(l.input), touched = plan.entries.map(entry => entry.path).filter(path => os.writes.includes(path));
    expect(touched.length).toBeGreaterThan(3);
    const removed = unconfine(l.meshrooms, os);
    expect(removed.sort()).toEqual([...new Set(touched)].sort());
    // The root as it was, protected still; no entry of the bridge's left anywhere.
    expect(os.readDacl(l.meshrooms)).toBe(before);
    for (const path of touched) expect(os.readDacl(path)).not.toMatch(/S-1-9-|;OW\)/);
    // Nothing left to remove; and a binding confined before now finds the folder readable, so it does not wake.
    expect(unconfine(l.meshrooms, os)).toEqual([]);
  });
  test('a room folder that moved after bind loses its entries too', () => {
    const l = layout(), os = fakeOs();
    const moved = join(l.agentHome, 'browser-agents', 'room-moved');
    os.dacls.set(resolve(moved).toLowerCase(), `D:(A;OICI;0x1200a9;;;${bindingSid(l.roomDir)})(A;OICI;FA;;;S-1-5-21-1-2-3-1001)`);
    mkdirSync(moved, { recursive: true });
    expect(unconfine(l.meshrooms, os)).toContain(moved);
    expect(os.readDacl(moved)).toBe('D:(A;OICI;FA;;;S-1-5-21-1-2-3-1001)');
  });
});
