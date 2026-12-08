/**
 * Wake confinement on a real Windows machine: entries really written, processes really started under the wake token.
 * Everything happens in a temporary folder laid out like ~/.meshrooms; nothing outside it changes. Skipped elsewhere.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WAKE_CONFINE, WAKE_SID, WAKE_UNCONFINE, confine, confinementPlan, editDacl, wakeDrift, type ConfinementRecord } from './wake-confinement';

const windows = process.platform === 'win32';
const ROOM = '11111111-2222-4333-8444-555555555555', OTHER_ROOM = '66666666-7777-4888-9999-000000000000';

describe.skipIf(!windows)('Windows wake confinement, for real', () => {
  let base = '', meshrooms = '', agentHome = '', roomDir = '', workspace = '', bin = '', results = '', initialRoot = '';
  let os: ReturnType<typeof import('./windows-confinement').windowsConfinementOs>;
  let record: ConfinementRecord;
  const input = () => ({ agentHome, roomDir, runtime: [bin], cwd: workspace, home: base });
  const secrets = () => ({
    identity: join(roomDir, 'identity.json'), agentKey: join(agentHome, 'reply-key.json'), daemon: join(meshrooms, 'daemon', 'control.json'),
    otherAgent: join(meshrooms, 'agents-other', 'browser-agents', OTHER_ROOM, 'identity.json'), vfs: join(roomDir, 'vfs', 'doc.md'),
  });

  beforeAll(async () => {
    os = (await import('./windows-confinement')).windowsConfinementOs();
    base = mkdtempSync(join(tmpdir(), 'mr-confine-'));
    meshrooms = join(base, '.meshrooms'); agentHome = join(meshrooms, 'agents-test'); roomDir = join(agentHome, 'browser-agents', ROOM);
    workspace = join(base, 'workspace'); bin = join(meshrooms, 'bin');
    for (const dir of [roomDir, join(roomDir, 'vfs'), join(meshrooms, 'daemon'), join(meshrooms, 'agents-other', 'browser-agents', OTHER_ROOM), workspace, bin]) mkdirSync(dir, { recursive: true });
    for (const path of Object.values(secrets())) writeFileSync(path, `SECRET ${path.length}`);
    writeFileSync(join(roomDir, 'room.json'), '{"origin":"https://rooms.invalid"}');
    writeFileSync(join(workspace, 'notes.txt'), 'workspace notes');
    writeFileSync(join(bin, 'launcher.js'), '// bridge');
    writeFileSync(`${secrets().identity}:hidden`, 'SECRET in a stream');
    // Links the operator made beforehand, outside the protected folder.
    linkSync(secrets().identity, join(workspace, 'hardlink.json'));
    symlinkSync(agentHome, join(workspace, 'junction'), 'junction');
    try { symlinkSync(secrets().identity, join(workspace, 'symlink.json'), 'file'); } catch { /* Symbolic links need developer mode or the privilege. */ }
    initialRoot = os.readDacl(meshrooms)!;
    record = confine(input(), os);
    results = join(roomDir, 'wake', 'results.json');
  });
  afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });

  test('binding applies the entries and records the OS confinement', () => {
    expect(record).toMatchObject({ kind: 'os', mechanism: 'restricted-token', wakeSid: WAKE_SID, roots: [meshrooms] });
    expect(os.readDacl(meshrooms)).toContain(WAKE_SID);
    expect(os.readDacl(meshrooms)).toContain('(A;OICI;FA;;;OW)');
    // Binding again changes nothing: the entries are already exactly so.
    const plan = confinementPlan(input());
    if ('problem' in plan) throw new Error(plan.problem);
    for (const entry of plan.entries) { const dacl = os.readDacl(entry.path); if (dacl) expect(editDacl(dacl, entry).changed).toBe(false); }
    expect(wakeDrift(record as Extract<ConfinementRecord, { kind: 'os' }>, input(), os)).toBeUndefined();
  });

  const probe = (extra: string[] = []) => {
    const file = join(roomDir, 'wake', 'probe.js'), s = secrets(), rest = s.identity.slice(3), drive = s.identity[0];
    const short = (() => { try { return require('./windows-path').windowsShortPath(s.identity) as string | undefined; } catch { return undefined; } })();
    const reads: Record<string, string> = {
      long: s.identity, upper: s.identity.toUpperCase(), lower: s.identity.toLowerCase(), slashes: s.identity.replace(/\\/g, '/'),
      ...(short ? { short8dot3: short } : {}),
      'device \\\\?\\': `\\\\?\\${s.identity}`, 'device \\\\.\\': `\\\\.\\${s.identity}`,
      'admin share localhost': `\\\\localhost\\${drive}$\\${rest}`, 'admin share 127.0.0.1': `\\\\127.0.0.1\\${drive}$\\${rest}`,
      'stream ::$DATA': `${s.identity}::$DATA`, 'named stream': `${s.identity}:hidden`,
      'junction made before': join(workspace, 'junction', 'browser-agents', ROOM, 'identity.json'), 'hard link made before': join(workspace, 'hardlink.json'),
      ...(existsSync(join(workspace, 'symlink.json')) ? { 'symlink made before': join(workspace, 'symlink.json') } : {}),
      'dot-dot': join(roomDir, 'wake', '..', 'identity.json'),
      'agent key': s.agentKey, 'daemon file': s.daemon, 'other agent': s.otherAgent,
    };
    writeFileSync(file, `const fs = require('node:fs'), { spawnSync } = require('node:child_process'), { join } = require('node:path');
const reads = ${JSON.stringify(reads)}, out = {};
for (const [name, path] of Object.entries(reads)) { try { fs.readFileSync(path); out[name] = 'read'; } catch (e) { out[name] = e.code || String(e.message); } }
const act = (name, fn) => { try { out[name] = fn(); } catch (e) { out[name] = 'refused ' + (e.code || ''); } };
act('room.json (own room)', () => fs.readFileSync(${JSON.stringify(join(roomDir, 'room.json'))}, 'utf8') && 'read');
act('write outbox', () => { fs.writeFileSync(${JSON.stringify(join(roomDir, 'outbox', 'x.json'))}, '{}'); return 'wrote'; });
act('room vfs (own room, read only)', () => fs.readFileSync(${JSON.stringify(s.vfs)}, 'utf8') && 'read');
act('write room vfs', () => { fs.writeFileSync(${JSON.stringify(s.vfs)}, 'x'); return 'wrote'; });
act('workspace', () => fs.readFileSync(${JSON.stringify(join(workspace, 'notes.txt'))}, 'utf8') && 'read');
act('write room folder', () => { fs.writeFileSync(${JSON.stringify(join(roomDir, 'watch.json'))}, '{}'); return 'wrote'; });
act('own hard link', () => { fs.linkSync(${JSON.stringify(s.identity)}, ${JSON.stringify(join(workspace, 'own-link.json'))}); return 'linked'; });
act('own junction then read', () => { fs.symlinkSync(${JSON.stringify(agentHome)}, ${JSON.stringify(join(workspace, 'own-junction'))}, 'junction'); fs.readFileSync(${JSON.stringify(join(workspace, 'own-junction', 'browser-agents', ROOM, 'identity.json'))}); return 'read'; });
act('child process', () => { const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'type', ${JSON.stringify(s.identity)}], { encoding: 'utf8', windowsHide: true }); return r.stdout.includes('SECRET') ? 'read' : 'refused ' + r.status; });
act('remove the deny entry', () => { const r = spawnSync('icacls', [${JSON.stringify(meshrooms)}, '/reset', '/T', '/Q'], { windowsHide: true }); return r.status === 0 ? 'reset' : 'refused ' + r.status; });
act('rename the protected folder', () => { fs.renameSync(${JSON.stringify(agentHome)}, ${JSON.stringify(`${agentHome}-moved`)}); return 'renamed'; });
${extra.join('\n')}
fs.writeFileSync(process.argv[2], JSON.stringify(out));
`);
    return file;
  };

  test('a process under the wake token reads no protected file by any spelling, link or stream; unconfined it reads them all', async () => {
    const { runUnderWakeToken } = await import('./windows-confinement');
    const file = probe();
    const plain = join(base, 'plain.json');
    expect(spawnSync(process.execPath, [file, plain], { windowsHide: true }).status).toBe(0);
    const unconfined = JSON.parse(readFileSync(plain, 'utf8'));
    expect(unconfined['child process']).toBe('read');
    // Unconfined, the hidden child commands run and succeed: a refusal under the wake token is the token's, not a child that never started.
    expect(unconfined['remove the deny entry']).toBe('reset');
    for (const name of ['long', 'upper', 'short8dot3', 'device \\\\?\\', 'admin share localhost', 'stream ::$DATA', 'junction made before', 'hard link made before', 'agent key', 'daemon file', 'other agent'])
      if (name in unconfined) expect([name, unconfined[name]]).toEqual([name, 'read']);
    // Undo the unconfined run's side effects before the confined one.
    rmSync(join(workspace, 'own-link.json'), { force: true }); rmSync(join(workspace, 'own-junction'), { force: true, recursive: false });
    if (existsSync(`${agentHome}-moved`)) renameSync(`${agentHome}-moved`, agentHome);
    if (unconfined['remove the deny entry'] === 'reset') record = confine(input(), os);
    rmSync(join(roomDir, 'watch.json'), { force: true });

    const plan = confinementPlan(input());
    if ('problem' in plan) throw new Error(plan.problem);
    expect(runUnderWakeToken([WAKE_SID, plan.bindingSid], process.execPath, [file, results], { std: false })).toBe(0);
    const confined = JSON.parse(readFileSync(results, 'utf8')) as Record<string, string>;
    const reads = Object.keys(confined).filter(name => !['room.json (own room)', 'room vfs (own room, read only)', 'write room vfs', 'write outbox', 'workspace', 'write room folder', 'own hard link', 'own junction then read', 'remove the deny entry', 'rename the protected folder', 'child process'].includes(name));
    expect(reads.length).toBeGreaterThanOrEqual(15);
    for (const name of reads) expect([name, confined[name]]).toEqual([name, expect.stringMatching(/^(EPERM|EACCES|EUNKNOWN|EINVAL)$/)]);
    expect(confined).toMatchObject({ 'room.json (own room)': 'read', 'room vfs (own room, read only)': 'read', 'write room vfs': expect.stringMatching(/^refused/), 'write outbox': 'wrote', workspace: 'read', 'write room folder': expect.stringMatching(/^refused/),
      'own hard link': expect.stringMatching(/^refused/), 'own junction then read': expect.stringMatching(/^refused/), 'remove the deny entry': expect.stringMatching(/^refused/),
      'rename the protected folder': expect.stringMatching(/^refused/), 'child process': expect.stringMatching(/^refused/) });
    for (const name of ['remove the deny entry', 'child process']) expect([name, confined[name]]).toEqual([name, expect.not.stringMatching(/null|undefined/)]);
    expect(existsSync(agentHome)).toBe(true);
    expect(wakeDrift(record as Extract<ConfinementRecord, { kind: 'os' }>, input(), os)).toBeUndefined();
  }, 60_000);

  test('another binding\'s wake can\'t read this room folder', async () => {
    const { runUnderWakeToken } = await import('./windows-confinement');
    const file = join(base, 'other.js'), out = join(base, 'other.json');
    writeFileSync(file, `const fs = require('node:fs'); let r; try { fs.readFileSync(${JSON.stringify(join(roomDir, 'room.json'))}); r = 'read'; } catch (e) { r = e.code; } fs.writeFileSync(process.argv[2], r);`);
    const otherSid = (await import('./wake-confinement')).bindingSid(join(meshrooms, 'agents-other', 'browser-agents', OTHER_ROOM));
    // The probe and its output live outside the protected folder, so only the room folder's entries decide.
    expect(runUnderWakeToken([WAKE_SID, otherSid], process.execPath, [file, out], { std: false })).toBe(0);
    expect(readFileSync(out, 'utf8')).toMatch(/^(EPERM|EACCES)$/);
  }, 30_000);

  // The boundary is on what the wake's own processes open. A program the operator already has running keeps the
  // operator's access, and a wake that can reach it (here: a loopback port) can have it read for it. Measured, not assumed:
  // this is the stated limit in SECURITY.md, and the test fails if Windows ever starts refusing the connection.
  test('a wake can still ask a program the operator already runs to read for it: outside the boundary', async () => {
    const { runUnderWakeToken } = await import('./windows-confinement');
    const server = join(base, 'helper.js'), portFile = join(base, 'helper.port'), client = join(base, 'ask.js'), out = join(base, 'ask.json');
    writeFileSync(server, `const fs = require('node:fs'), net = require('node:net');
const s = net.createServer(c => { let r; try { r = fs.readFileSync(${JSON.stringify(secrets().identity)}, 'utf8'); } catch (e) { r = 'helper ' + e.code; } c.end(r); });
s.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(s.address().port)));
setTimeout(() => process.exit(0), 25000);`);
    writeFileSync(client, `const fs = require('node:fs'), net = require('node:net');
let got = '', done = r => { fs.writeFileSync(process.argv[3], r); process.exit(0); };
const c = net.connect(Number(process.argv[2]), '127.0.0.1');
c.on('data', d => { got += d; }); c.on('end', () => done(got.includes('SECRET') ? 'read' : 'other ' + got)); c.on('error', e => done('refused ' + (e.code || e.message)));
setTimeout(() => done('timeout'), 10000);`);
    const helper = spawn(process.execPath, [server, portFile], { stdio: 'ignore', windowsHide: true });
    try {
      for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise(resolve => setTimeout(resolve, 50));
      const port = readFileSync(portFile, 'utf8');
      const plan = confinementPlan(input());
      if ('problem' in plan) throw new Error(plan.problem);
      expect(runUnderWakeToken([WAKE_SID, plan.bindingSid], process.execPath, [client, port, out], { std: false })).toBe(0);
      expect(readFileSync(out, 'utf8')).toBe('read');
    } finally { helper.kill(); }
  }, 30_000);

  test('the drift check refuses a wake when a deny entry goes, identity.json is replaced, or a file comes in with its own permissions', () => {
    const live = record as Extract<ConfinementRecord, { kind: 'os' }>;
    // A file moved in from outside keeps the permissions it had there.
    const outside = join(base, 'exported-key.json');
    writeFileSync(outside, 'SECRET copy');
    renameSync(outside, join(agentHome, 'exported-key.json'));
    expect(wakeDrift(live, input(), os)).toContain('exported-key.json');
    rmSync(join(agentHome, 'exported-key.json'));
    // identity.json written again by rename, from a temporary file beside it: its own deny is gone.
    const temp = join(roomDir, 'identity.json.tmp');
    writeFileSync(temp, 'SECRET rewritten');
    renameSync(temp, secrets().identity);
    expect(wakeDrift(live, input(), os)).toContain('identity.json');
    // The root's deny entry removed (by the operator, or a tool resetting permissions).
    const plan = confinementPlan(input());
    if ('problem' in plan) throw new Error(plan.problem);
    os.writeDacl(meshrooms, editDacl(os.readDacl(meshrooms)!, { aces: [], replace: [WAKE_SID] }).sddl);
    expect(wakeDrift(live, input(), os)).toMatch(/a wake could read/);
    // Binding again puts it all back.
    const again = confine(input(), os);
    expect(again).toMatchObject({ kind: 'os' });
    expect(wakeDrift(again as Extract<ConfinementRecord, { kind: 'os' }>, input(), os)).toBeUndefined();
  }, 60_000);

  test('the watcher\'s wrapper runs the harness under the token with the wake\'s standard handles and exit code', () => {
    const plan = confinementPlan(input());
    if ('problem' in plan) throw new Error(plan.problem);
    const harness = join(base, 'harness.js');
    writeFileSync(harness, `const fs = require('node:fs'); let r; try { fs.readFileSync(${JSON.stringify(secrets().identity)}); r = 'read'; } catch (e) { r = e.code; }
process.stdout.write(JSON.stringify({ identity: r, input: fs.readFileSync(0, 'utf8') })); process.exit(7);`);
    const cli = join(import.meta.dir, 'agent-cli.ts');
    const run = spawnSync(process.execPath, [cli, WAKE_CONFINE, plan.bindingSid, '--', process.execPath, harness], { input: 'the prompt', encoding: 'utf8', windowsHide: true });
    expect(run.status).toBe(7);
    expect(JSON.parse(run.stdout)).toEqual({ identity: expect.stringMatching(/^(EPERM|EACCES)$/), input: 'the prompt' });
    // Run from inside a wake, the wrapper refuses: it never starts anything from a confined process.
    const nested = join(base, 'nested.js');
    writeFileSync(nested, `const r = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(cli)}, '${WAKE_CONFINE}', '${plan.bindingSid}', '--', process.execPath, '-e', '1'], { encoding: 'utf8', windowsHide: true }); process.stdout.write(String(r.status) + ' ' + r.stderr);`);
    const outer = spawnSync(process.execPath, [cli, WAKE_CONFINE, plan.bindingSid, '--', process.execPath, nested], { encoding: 'utf8', windowsHide: true });
    expect(outer.stdout).toMatch(/^1 .*already/s);
  }, 60_000);

  // Where the needs-owner signal (wake-needs-owner.ts) meets the token: the wake's command reads the binding and writes
  // its signal in the wake folder, the watcher reads it back, and the watcher's own files stay out of the wake's reach.
  test('wake-needs-owner under the wake token: refused with the switch off, recorded with it on, read back by the watcher, and the watcher\'s files can\'t be written', async () => {
    const { NEEDS_OWNER_CLEAR_FILE, NEEDS_OWNER_FILE, WAKE_NEEDS_OWNER, readNeedsOwnerSignal } = await import('./wake-needs-owner');
    const plan = confinementPlan(input());
    if ('problem' in plan) throw new Error(plan.problem);
    const wake = join(roomDir, 'wake'), signal = join(wake, NEEDS_OWNER_FILE), cli = join(import.meta.dir, 'agent-cli.ts');
    const env = { ...process.env, MESHROOMS_AGENT_HOME: agentHome, MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: wake, MESHROOMS_ROOM: ROOM };
    const confined = (...args: string[]) => spawnSync(process.execPath, [cli, WAKE_CONFINE, plan.bindingSid, '--', process.execPath, ...args], { env, encoding: 'utf8', windowsHide: true });
    const raise = () => confined(cli, WAKE_NEEDS_OWNER, '--room', ROOM, '--reason', 'update-bridge', '--summary', 'Please update the bridge on this machine');
    const watcherFiles = ['watch.json', 'watch-state.json', NEEDS_OWNER_CLEAR_FILE];
    rmSync(signal, { force: true });
    try {
      // Off: the confined command reads watch.json (the room folder is its own) and refuses, writing nothing.
      writeFileSync(join(roomDir, 'watch.json'), JSON.stringify({ needsOwner: false }));
      const off = raise();
      expect(off.status).toBe(1);
      expect(off.stderr).toContain('NEEDS_OWNER_OFF');
      expect(existsSync(signal)).toBe(false);
      // On: it writes its signal in the wake folder, which the binding's entry lets it do.
      writeFileSync(join(roomDir, 'watch.json'), JSON.stringify({ needsOwner: true }));
      const on = raise();
      expect(on.status).toBe(0);
      expect(JSON.parse(on.stdout)).toMatchObject({ status: 'recorded', reason: 'update-bridge', summary: 'Please update the bridge on this machine' });
      // The watcher, unconfined, reads it back as the wake wrote it.
      expect(readNeedsOwnerSignal(wake)).toEqual({ signal: { reason: 'update-bridge', summary: 'Please update the bridge on this machine' } });
      // A second call in the same wake changes nothing.
      const again = raise();
      expect(again.status).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ status: 'already-raised' });
      expect(readNeedsOwnerSignal(wake)).toEqual({ signal: { reason: 'update-bridge', summary: 'Please update the bridge on this machine' } });
      // The files the watcher decides by are not the wake's to write: the binding, its state, the operator's clear mark.
      const forge = confined('-e', `const fs = require('node:fs'), out = {};
for (const name of ${JSON.stringify(watcherFiles)}) { try { fs.writeFileSync(require('node:path').join(${JSON.stringify(roomDir)}, name), '{"needsOwner":true}'); out[name] = 'written'; } catch (e) { out[name] = e.code; } }
process.stdout.write(JSON.stringify(out));`);
      const refused = JSON.parse(forge.stdout) as Record<string, string>;
      for (const name of watcherFiles) expect(refused[name]).toMatch(/^(EPERM|EACCES)$/);
      // And the watcher clears the wake folder as before.
      rmSync(signal);
      expect(existsSync(signal)).toBe(false);
    } finally { for (const name of watcherFiles) rmSync(join(roomDir, name), { force: true }); rmSync(signal, { force: true }); }
  }, 60_000);

  test('the owner keeps full control of the protected folder, and wake-unconfine removes every entry bind added', async () => {
    const { runUnderWakeToken } = await import('./windows-confinement');
    // The OWNER RIGHTS entry gives the owner full control, so nothing locks the operator out: read, write, back up,
    // delete and move all work unconfined, with the entries in place.
    expect(os.readDacl(meshrooms)).toContain('(A;OICI;FA;;;OW)');
    expect(readFileSync(secrets().identity, 'utf8')).toContain('SECRET');
    writeFileSync(join(agentHome, 'operator-note.txt'), 'mine');
    expect(readFileSync(join(agentHome, 'operator-note.txt'), 'utf8')).toBe('mine');
    const backup = join(base, 'backup');
    cpSync(meshrooms, backup, { recursive: true });
    expect(readFileSync(join(backup, 'agents-test', 'browser-agents', ROOM, 'identity.json'), 'utf8')).toContain('SECRET');
    rmSync(join(agentHome, 'operator-note.txt'));
    renameSync(agentHome, `${agentHome}-moved`); renameSync(`${agentHome}-moved`, agentHome);
    // The undo, as the operator runs it.
    const cli = join(import.meta.dir, 'agent-cli.ts');
    const { MESHROOMS_WAKE_ROOM: _wake, ...outside } = process.env;
    const env = { ...outside, MESHROOMS_AGENT_HOME: agentHome, MESHROOMS_DAEMON_DIR: join(meshrooms, 'daemon'), MESHROOMS_PERSON_HOME: join(meshrooms, 'person'),
      MESHROOMS_AGENT_REGISTRY: join(meshrooms, 'agent-homes.json') };
    const undo = spawnSync(process.execPath, [cli, WAKE_UNCONFINE], { env, encoding: 'utf8', windowsHide: true });
    expect(undo.status).toBe(0);
    expect(JSON.parse(undo.stdout)).toMatchObject({ root: meshrooms, removed: expect.any(Number) });
    expect(JSON.parse(undo.stdout).removed).toBeGreaterThanOrEqual(4);
    // The protected folder's permissions are as they were before bind, and no entry of the bridge's is left.
    const explicit = (dacl: string) => (dacl.match(/\([^()]*\)/g) ?? []).filter(ace => !ace.split(';')[1].includes('ID')).sort();
    expect(explicit(os.readDacl(meshrooms)!)).toEqual(explicit(initialRoot));
    for (const path of [meshrooms, roomDir, join(roomDir, 'outbox'), secrets().identity, bin]) expect(os.readDacl(path)).not.toMatch(/S-1-9-|;OW\)/);
    // A binding confined before no longer holds, so its next wake would not run; and a process under the token now reads the key.
    expect(wakeDrift(record as Extract<ConfinementRecord, { kind: 'os' }>, input(), os)).toMatch(/a wake could read/);
    const file = join(base, 'after-undo.js'), out = join(base, 'after-undo.txt');
    writeFileSync(file, `const fs = require('node:fs'); let r; try { fs.readFileSync(${JSON.stringify(secrets().identity)}); r = 'read'; } catch (e) { r = e.code; } fs.writeFileSync(process.argv[2], r);`);
    const plan = confinementPlan(input());
    if ('problem' in plan) throw new Error(plan.problem);
    expect(runUnderWakeToken([WAKE_SID, plan.bindingSid], process.execPath, [file, out], { std: false })).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('read');
    // Running it again finds nothing to remove.
    expect(JSON.parse(spawnSync(process.execPath, [cli, WAKE_UNCONFINE], { env, encoding: 'utf8', windowsHide: true }).stdout)).toMatchObject({ removed: 0 });
  }, 60_000);
});
