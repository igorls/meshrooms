/**
 * Pure unit tests for watcher harness invocations, confinement rules, environment filtering, prompts,
 * process identity, and kill/ledger helpers (split from bridge-watch.test.ts for parallel execution).
 */
import { afterEach, expect, test } from 'bun:test';
import { closeSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { windowsShortPath } from '../windows-path';
import { ALIVE_WITHIN_MS, cwdExposes, envProject, insideDir, newerThreadWarning, ourProcess, wakeGuard } from '../agent-cli';
import {
  CLAUDE_DENIED, CODEX_DISABLED, CODEX_PROFILE, DEFAULT_DSH_PROFILE, HARNESSES, HOME_SECRETS, agentHomesFile, appendNoFollow, canonicalPath, claudeReadRules, claudeRulePath, clearDir,
  codexBase, codexConfig, codexEnvDenies, codexThread, envProjectProblem, harnessInvocation, heredocMarker, hermesWakeEnv, killTree, knownAgentHomes, launcherRules, newestCodexThread,
  nonRoomTools, openFresh, parsePsOutput, readHarnessOutput, reapGroup, recordAgentHome, requestIds, resolveProgram, runFingerprint, sameRun, sessionKey, sessionLedger, splitTemplate,
  stopOwnChild, wakeEnv, wakeLedger, wakeReadDenies, watchPrompt, writeFresh, type KillDeps, type SessionClaim, type WatchConfig,
} from '../agent-watch';
import { cleanupWatchDirs, tempHome } from './bridge-watch-kit';

afterEach(cleanupWatchDirs);

const pinned = '0190a000-0000-7000-8000-00000000000a';
const locked = 'Error: thread/resume: thread/resume failed: thread ' + pinned + ' already has an active writer (code -32600)\n';
const watchConfig = (over: Partial<WatchConfig> = {}): WatchConfig => ({ roomId: '00000000-0000-4000-8000-000000000000', harness: 'claude', cwd: '/work/project',
  maxWakesPerHour: 20, maxAgentWakesPerHour: 30, runTimeoutMinutes: 20, allowTools: [], launcher: '/home/me/.meshrooms/bin/meshrooms.js', agentHome: '/home/me/.meshrooms/agents',
  binDir: '/home/me/.meshrooms/bin', roomDir: '/home/me/.meshrooms/agents/browser-agents/ROOM', ...over });
const found = (name: string) => ({ file: `/usr/bin/${name}`, prefix: [] });
const dangerous = ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-skip-permissions', 'bypassPermissions', 'danger-full-access'];
const L = '/home/me/.meshrooms/bin/meshrooms.js';

test('a Codex thread is found by id with the folder, client and version it recorded, and --last by its folder', () => {
  const home = tempHome(), id = '0190a000-0000-7000-8000-00000000000a', older = '0190a000-0000-7000-8000-000000000009', day = join(home, 'sessions', '2026', '09', '30');
  mkdirSync(day, { recursive: true });
  const meta = (thread: string, cwd: string) => `${JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd, originator: 'Codex Desktop', cli_version: '0.159.2', source: 'vscode' } })}\n{"type":"event"}\n`;
  writeFileSync(join(day, `rollout-2026-01-01T00-00-00-${older}.jsonl`), meta(older, join(home, 'project')));
  writeFileSync(join(day, `rollout-2026-01-01T00-00-01-${id}.jsonl`), meta(id, join(home, 'project')));
  writeFileSync(join(day, `rollout-2026-01-01T00-00-02-0190a000-0000-7000-8000-00000000000d.jsonl`), meta('0190a000-0000-7000-8000-00000000000d', join(home, 'elsewhere')));
  utimesSync(join(day, `rollout-2026-01-01T00-00-00-${older}.jsonl`), new Date(1_000_000), new Date(1_000_000));
  expect(codexThread(id, home)).toMatchObject({ cwd: join(home, 'project'), originator: 'Codex Desktop', cliVersion: '0.159.2' });
  expect(codexThread('0190a000-0000-7000-8000-00000000000c', home)).toBeUndefined();
  expect(newestCodexThread(join(home, 'project'), home)).toBe(id);
  expect(newestCodexThread(join(home, 'nowhere'), home)).toBeUndefined();
  // A thread the Codex app started with a newer Codex than the CLI that will resume it.
  expect(newerThreadWarning({ cliVersion: '0.159.2', originator: 'Codex Desktop' }, '0.157.1')).toContain('started by Codex 0.159.2 (Codex Desktop), newer than this codex (0.157.1)');
  for (const cli of ['0.159.2', '0.160.0', undefined, 'unknown']) expect(newerThreadWarning({ cliVersion: '0.159.2' }, cli)).toBeUndefined();
  expect(newerThreadWarning({ cliVersion: '0.158.0-alpha.2.1' }, '0.158.0')).toBeUndefined();
});

test('only Codex itself can say the thread is busy: its error on stderr with a failed exit, never the model\'s output', () => {
  const held = 'Error: thread/resume: thread/resume failed: thread 0190a000-0000-7000-8000-00000000000a already has an active writer (code -32600)\n';
  expect(readHarnessOutput('codex', '', held, 1)).toMatchObject({ busy: true });
  expect(readHarnessOutput('codex', '', held, 0).busy).toBeUndefined();
  expect(readHarnessOutput('codex', 'thread x already has an active writer', '', 1).busy).toBeUndefined();
});

test('only a pre-turn Codex refusal identifies a busy thread for a room-only wake', () => {
  const startup = '2026-12-14T03:21:07Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread ' + pinned + ' already has an active writer\r\n';
  expect(readHarnessOutput('codex', '', startup + locked, 1).codexBusyThread).toBe(pinned);
  for (const other of [
    readHarnessOutput('codex', '', locked, 0),
    readHarnessOutput('codex', '', locked, null),
    readHarnessOutput('codex', 'some output', locked, 1),
    readHarnessOutput('codex', '', 'session id: ' + pinned + '\n' + locked, 1),
    readHarnessOutput('codex', '', 'tool output\n' + locked, 1),
    readHarnessOutput('codex', '', locked, 1, undefined, ['shell']),
    readHarnessOutput('exec', '', locked, 1),
  ]) expect(other.codexBusyThread).toBeUndefined();
});

test('the operator\'s Codex configuration is read as Codex 0.159 reads it, so a read-only one is never widened and their own profile is built on', () => {
  const home = tempHome(), write = (text: string) => writeFileSync(join(home, 'config.toml'), text);
  expect(codexConfig(home)).toEqual({ mcpServers: [] });
  write('model = "x"\nsandbox_mode = "read-only"\n');
  expect(codexBase(codexConfig(home))).toHaveProperty('refuse');
  write('default_permissions = ":read-only"\n');
  expect(codexBase(codexConfig(home))).toHaveProperty('refuse');
  // A full-access sandbox is what a wake's own profile replaces (verified live: the profile applied over it).
  write('sandbox_mode = "danger-full-access"\napproval_policy = "never"\n');
  expect(codexBase(codexConfig(home))).toEqual({ extends: ':read-only' });
  // A permission profile of the operator's own is built on, not replaced.
  write('default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\n');
  expect(codexBase(codexConfig(home))).toEqual({ extends: 'mine' });
  // A legacy profile line makes Codex 0.159 refuse to start: reported, not guessed at.
  write('profile = "fast"\n[profiles.fast]\nsandbox_mode = "danger-full-access"\n');
  expect((codexBase(codexConfig(home)) as { refuse: string }).refuse).toContain('no longer accepts');
  // Keys inside other tables don't count, and every configured MCP server is found (a wake turns them off).
  write('model = "x"\n[windows]\nsandbox_mode = "read-only"\n[mcp_servers.docs]\ncommand = "x"\n[mcp_servers.docs.env]\nA = "1"\n[mcp_servers.web-tools]\nurl = "y"\n');
  expect(codexConfig(home)).toMatchObject({ sandboxMode: undefined, mcpServers: ['docs', 'web-tools'] });
});

test('Claude Code gets the prompt on stdin, may run only the wake subcommands, never writes files or fetches, and never asks', () => {
  const run = harnessInvocation(watchConfig(), 'the prompt', '/tmp/prompt.txt', found);
  expect(run.stdin).toBe('the prompt');
  const args = run.args, list = (flag: string) => { const rest = args.slice(args.indexOf(flag) + 1); const end = rest.findIndex(a => a.startsWith('--')); return end < 0 ? rest : rest.slice(0, end); };
  // None of the operator's settings files are loaded, so an allow rule of their own never holds for a wake.
  expect(args.slice(0, 11)).toEqual(['-p', '--continue', '--output-format', 'json', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--setting-sources', '', '--add-dir', join(watchConfig().roomDir, 'wake')]);
  const named = harnessInvocation(watchConfig({ claudeSettings: ['user', 'local'] }), 'the prompt', '/tmp/prompt.txt', found).args;
  expect(named[named.indexOf('--setting-sources') + 1]).toBe('user,local');
  expect(list('--disallowedTools')).toEqual([...CLAUDE_DENIED, ...claudeReadRules([], process.platform, { roots: [homedir(), watchConfig().agentHome] })]);
  const allowed = list('--allowedTools');
  expect(allowed).toEqual(launcherRules(L));
  expect(allowed).toContain(`Bash(bun "${L}" listen *)`);
  expect(allowed).toContain(`Bash(bun "${L}" send *)`);
  expect(allowed).toContain(`Bash(bun "${L}" help)`);
  // No rule lets through the bridge's other commands, or the launcher with anything after it.
  for (const rule of allowed) expect(rule).not.toMatch(/" \*\)$|watch|connect|profile|avatar|stop|task-issue|issue-task/);
  // An operator's --allow-tools can lift a denied tool, and allowing an MCP tool keeps MCP servers.
  const widened = harnessInvocation(watchConfig({ session: '11111111-1111-4111-8111-111111111111', model: 'sonnet', allowTools: ['Edit', 'mcp__docs__search'] }), 'p', '/tmp/p', found);
  expect(widened.args.slice(0, 3)).toEqual(['-p', '--resume', '11111111-1111-4111-8111-111111111111']);
  expect(widened.args).not.toContain('--strict-mcp-config');
  expect(widened.args.slice(widened.args.indexOf('--disallowedTools') + 1, widened.args.indexOf('--allowedTools'))).not.toContain('Edit');
  expect(widened.args.slice(-2)).toEqual(['Edit', 'mcp__docs__search']);
  for (const flag of dangerous) expect(widened.args.join(' ')).not.toContain(flag);
  // Paths a wake must not read become Read denies, which cover Grep and Glob too, spelled as Claude Code 2.1.285 honours them.
  // The rules are spelled for the platform running the watcher, so the paths here are that platform's too.
  const windows = process.platform === 'win32', home = windows ? 'C:\\Users\\me' : '/home/me', rule = windows ? '//c/Users/me' : '//home/me';
  const denied = harnessInvocation(watchConfig(), 'p', '/tmp/p', found, { denyRead: [{ path: join(home, '.ssh'), dir: true }, { path: join(home, 'agents', 'browser-agents', 'ROOM', 'identity.json'), dir: false }] });
  expect(denied.args).toContain(`Read(${rule}/.ssh/**)`);
  expect(denied.args).toContain(`Read(${rule}/agents/browser-agents/ROOM/identity.json)`);
});

test('Claude Code rule paths: lower-case drive without its colon on Windows, a leading // elsewhere', () => {
  expect(claudeRulePath('C:\\Users\\me\\.ssh', 'win32')).toBe('//c/Users/me/.ssh');
  expect(claudeRulePath('/home/me/.ssh', 'linux')).toBe('//home/me/.ssh');
  expect(claudeReadRules([{ path: '/home/me/.aws', dir: true }], 'linux')).toEqual(['Read(//home/me/.aws/**)', 'Read(**/.env*)']);
});

test('on Windows, Claude Code read denies hold whatever the spelling: lower case, 8.3 short names, and any short-name segment under the protected roots', () => {
  const shortNames: Record<string, string> = {
    'C:\\Users\\Me\\.meshrooms\\agents-x\\rooms\\R\\identity.json': 'C:\\Users\\Me\\MESHRO~1\\AGENTS~1\\rooms\\R\\IDENTI~1.JSO',
    'C:\\Users\\Me\\.ssh': 'C:\\Users\\Me\\SSH~1',
  };
  const rules = claudeReadRules([
    { path: 'C:\\Users\\Me\\.meshrooms\\agents-x\\rooms\\R\\identity.json', dir: false },
    { path: 'C:\\Users\\Me\\.ssh', dir: true },
    { path: 'C:\\Users\\Me\\.aws', dir: true },
  ], 'win32', { roots: ['C:\\Users\\Me', 'C:\\Users\\Me\\.meshrooms\\agents-x', 'D:\\Agents'], shortName: path => shortNames[path] });
  // Every spelling of each denied path that can be listed: as it is, in lower case, by its short name.
  for (const rule of ['Read(//c/Users/Me/.meshrooms/agents-x/rooms/R/identity.json)', 'Read(//c/users/me/.meshrooms/agents-x/rooms/r/identity.json)',
    'Read(//c/Users/Me/MESHRO~1/AGENTS~1/rooms/R/IDENTI~1.JSO)', 'Read(//c/users/me/meshro~1/agents~1/rooms/r/identi~1.jso)',
    'Read(//c/Users/Me/.ssh/**)', 'Read(//c/users/me/.ssh/**)', 'Read(//c/Users/Me/SSH~1/**)', 'Read(//c/users/me/ssh~1/**)',
    'Read(//c/Users/Me/.aws/**)', 'Read(//c/users/me/.aws/**)']) expect(rules).toContain(rule);
  // .env files in any case, and any segment with ~ and a digit: in the working folder, the home folder and other roots.
  expect(rules).toContain('Read(**/.env*)');
  expect(rules).toContain('Read(**/.[eE][nN][vV]*)');
  for (let digit = 0; digit <= 9; digit++) {
    for (const prefix of ['', '//c/Users/Me/', '//d/Agents/']) {
      expect(rules).toContain(`Read(${prefix}**/*~${digit}*)`);
      expect(rules).toContain(`Read(${prefix}**/*~${digit}*/**)`);
    }
  }
  // A root inside another adds nothing; elsewhere the spelling rules are not needed.
  if (process.platform === 'win32') expect(rules.some(rule => rule.startsWith('Read(//c/Users/Me/.meshrooms/agents-x/**/*~'))).toBe(false);
  // Other Win32 aliases: segments Windows trims (a trailing dot or space), alternate data streams (a colon), under the
  // same roots; device paths and administrative shares anywhere. Classes, never '?' or a bare '.', which would match all.
  for (const prefix of ['', '//c/Users/Me/', '//d/Agents/']) for (const segment of ['*[.]', '*[ ]', '*[:]*']) {
    expect(rules).toContain(`Read(${prefix}**/${segment})`);
    expect(rules).toContain(`Read(${prefix}**/${segment}/**)`);
  }
  for (const prefix of ['//[?]/**', '//[.]/**', '//localhost/**', '//127.0.0.1/**', '//*/*[$]/**', '//*/*[$]']) expect(rules).toContain(`Read(${prefix})`);
  expect(rules.some(rule => /\/\/\?|\/\/\.\//.test(rule))).toBe(false);
  // The folder of every denied path is a protected root too, so one outside the listed roots is covered.
  const elsewhere = claudeReadRules([{ path: 'E:\\Keys\\agent\\identity.json', dir: false }], 'win32', { roots: ['C:\\Users\\Me'], shortName: () => undefined });
  expect(elsewhere).toContain('Read(//e/Keys/agent/**/*~1*)');
  expect(elsewhere).toContain('Read(//e/Keys/agent/**/*[:]*)');
  expect(new Set(rules).size).toBe(rules.length);
  expect(claudeReadRules([{ path: '/home/me/.ssh', dir: true }], 'linux', { roots: ['/home/me'], shortName: () => '/x' })).toEqual(['Read(//home/me/.ssh/**)', 'Read(**/.env*)']);
});

test('a real 8.3 short name on this machine is denied too (Windows with 8.3 names only)', () => {
  if (process.platform !== 'win32') return;
  const dir = tempHome(), env = join(dir, '.env.local');
  writeFileSync(env, 'SECRET=1');
  const short = windowsShortPath(env);
  if (!short) { console.log('skipped: 8.3 names are off on this volume'); return; }
  expect(short).toMatch(/~\d/);
  const rules = claudeReadRules([{ path: env, dir: false }], 'win32', { roots: [dir] });
  expect(rules).toContain(`Read(${claudeRulePath(short, 'win32')})`);
});

test('a Codex wake runs under a permission profile of its own: the room\'s wake folders writable, secrets unreadable, no network, search, MCP servers or computer use', () => {
  const room = watchConfig().roomDir;
  const run = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b' }), 'the prompt', '/tmp/p', found,
    { denyRead: [{ path: join(room, 'identity.json'), dir: false }, { path: '/home/me/.ssh', dir: true }], codexExtends: ':read-only', codexMcpServers: ['docs', 'web-tools'] });
  expect(run.stdin).toBe('the prompt');
  const at = (key: string) => run.args[run.args.findIndex(a => a.startsWith(`${key}=`))];
  expect(run.args.slice(0, 4)).toEqual(['exec', 'resume', '0190a000-0000-7000-8000-00000000000b', '--skip-git-repo-check']);
  expect(at('default_permissions')).toBe(`default_permissions="${CODEX_PROFILE}"`);
  expect(at(`permissions.${CODEX_PROFILE}.extends`)).toBe(`permissions.${CODEX_PROFILE}.extends=":read-only"`);
  const filesystem = at(`permissions.${CODEX_PROFILE}.filesystem`);
  expect(filesystem).toContain(`${JSON.stringify(join(room, 'identity.json'))} = "deny"`);
  expect(filesystem).toContain('"/home/me/.ssh" = "deny"');
  for (const sub of ['live', 'outbox', 'files', 'wants', 'wake']) expect(filesystem).toContain(`${JSON.stringify(join(room, sub))} = "write"`);
  expect(run.args).toContain(`permissions.${CODEX_PROFILE}.network.enabled=false`);
  expect(run.args).toContain('approval_policy="never"');
  expect(run.args).toContain('web_search="disabled"');
  expect(run.args).toContain('mcp_servers.docs.enabled=false');
  expect(run.args).toContain('mcp_servers.web-tools.enabled=false');
  for (const feature of CODEX_DISABLED) expect(run.args.join(' ')).toContain(`--disable ${feature}`);
  // Never the legacy sandbox switch (it can't be combined with a permission profile), and never a bypass.
  expect(run.args.join(' ')).not.toContain('sandbox_mode');
  for (const flag of dangerous) expect(run.args.join(' ')).not.toContain(flag);
  expect(run.args.at(-1)).toBe('-');
  const model = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b', model: 'gpt-6-luna' }), 'p', '/tmp/p', found);
  expect(model.args.slice(-3)).toEqual(['-m', 'gpt-6-luna', '-']);
  const cfg = watchConfig({ harness: 'codex', session: pinned, model: 'example' });
  const ctx = { denyRead: [{ path: '/protected', dir: true }], codexMcpServers: ['server'], codexEnvGlobs: ['/test/.env*'] };
  const normal = harnessInvocation(cfg, 'prompt', '/tmp/p', found, ctx);
  const temporary = harnessInvocation(cfg, 'prompt', '/tmp/p', found, { ...ctx, codexRoomOnly: true });
  expect(temporary).toEqual({ ...normal, args: ['exec', '--ephemeral', ...normal.args.slice(3)] });
});

test('what a wake may not read: the signing key, other rooms and every other agent, downloads, credentials and transcripts, but not its own room or the bridge', () => {
  const home = realpathSync(tempHome()), meshrooms = join(home, '.meshrooms'), agentHome = join(meshrooms, 'agents'), rooms = join(agentHome, 'browser-agents');
  const roomDir = join(rooms, 'room-a'), binDirPath = join(meshrooms, 'bin'), codexHome = join(home, '.codex'), appData = join(home, 'AppData', 'Roaming');
  // A neighbour whose folder doesn't follow the agents-* naming, and one elsewhere that connect recorded.
  const custom = join(meshrooms, 'work-bot'), elsewhere = join(home, 'bots', 'helper');
  for (const dir of [roomDir, join(rooms, 'room-b'), join(agentHome, 'downloads'), join(meshrooms, 'agents-other'), custom, elsewhere, binDirPath, join(home, '.ssh'),
    join(home, '.claude'), join(home, '.config', 'gcloud'), codexHome, join(home, 'project'), join(appData, 'GitHub CLI'), join(appData, 'gnupg')]) mkdirSync(dir, { recursive: true });
  for (const file of [join(roomDir, 'identity.json'), join(roomDir, 'room.json'), join(agentHome, 'watch-wakes.json'), join(meshrooms, 'agent-homes.json'), join(home, '.npmrc'), join(home, '.pypirc')])
    writeFileSync(file, '{}');
  const denied = wakeReadDenies({ agentHome, roomDir, binDir: binDirPath }, home, codexHome, { platform: 'win32', appData, knownHomes: [agentHome, elsewhere] });
  const paths = denied.map(d => d.path).sort();
  expect(paths).toEqual([join(roomDir, 'identity.json'), join(rooms, 'room-b'), join(agentHome, 'downloads'), join(agentHome, 'watch-wakes.json'), join(meshrooms, 'agents-other'),
    custom, join(meshrooms, 'agent-homes.json'), elsewhere, join(home, '.ssh'), join(home, '.npmrc'), join(home, '.pypirc'), join(home, '.config', 'gcloud'), join(home, '.claude'),
    codexHome, join(appData, 'GitHub CLI'), join(appData, 'gnupg')].map(p => resolve(p)).sort());
  expect(denied.find(d => d.path.endsWith('identity.json'))?.dir).toBe(false);
  // The way down to this room, the room's own files, and the bridge's code stay readable.
  for (const kept of [meshrooms, agentHome, rooms, roomDir, join(roomDir, 'room.json'), binDirPath]) expect(paths).not.toContain(resolve(kept));
  // Not on Windows: no %APPDATA%.
  expect(wakeReadDenies({ agentHome, roomDir, binDir: binDirPath }, home, codexHome, { platform: 'linux', appData, knownHomes: [] }).some(d => d.path.includes('GitHub CLI'))).toBe(false);
});

test('connect and watch record every agent folder, once, where MESHROOMS_AGENT_REGISTRY says when it is set', () => {
  expect(agentHomesFile('/home/me', { MESHROOMS_AGENT_REGISTRY: '/tmp/registry.json' })).toBe(resolve('/tmp/registry.json'));
  expect(agentHomesFile('/home/me', {})).toBe(join('/home/me', '.meshrooms', 'agent-homes.json'));
  const file = join(tempHome(), '.meshrooms', 'agent-homes.json');
  recordAgentHome('/a/agents', file); recordAgentHome('/a/agents', file); recordAgentHome('/b/bot', file);
  expect(knownAgentHomes(file)).toEqual([resolve('/a/agents'), resolve('/b/bot')]);
});

test('Codex .env denies are bounded to the home folder\'s own files and the thread\'s project, in the system\'s own separators', () => {
  expect(codexEnvDenies('/home/me', '/work/app')).toEqual([join('/home/me', '.env*'), join('/work/app', '**', '.env*')]);
  expect(codexEnvDenies('/home/me')).toEqual([join('/home/me', '.env*')]);
  const run = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b' }), 'p', '/tmp/p', found, { denyRead: [], codexEnvGlobs: codexEnvDenies('/home/me', '/work/app') });
  const filesystem = run.args[run.args.findIndex(a => a.startsWith(`permissions.${CODEX_PROFILE}.filesystem=`))];
  expect(filesystem).toContain(`${JSON.stringify(join('/work/app', '**', '.env*'))} = "deny"`);
});

test('exec fills placeholders per argument, without a shell, and gives the prompt only as a file', () => {
  const run = harnessInvocation(watchConfig({ harness: 'exec', command: `my-agent --prompt-file {prompt_file} --tag "room {room}" --flag 'a b'` }), 'the prompt', '/tmp/my prompt.txt', found);
  expect(run).toEqual({ file: '/usr/bin/my-agent', args: ['--prompt-file', '/tmp/my prompt.txt', '--tag', 'room 00000000-0000-4000-8000-000000000000', '--flag', 'a b'] });
  expect(() => splitTemplate('my-agent --go')).toThrow('{prompt_file}');
  expect(() => splitTemplate(`my-agent '{prompt_file}`)).toThrow('unclosed quote');
  expect(splitTemplate(`a "" b {prompt_file}`)).toEqual(['a', '', 'b', '{prompt_file}']);
});

test('the wake prompt carries the room, the commands, the rules and the wake folder, and no room text', () => {
  const prompt = watchPrompt({ roomId: 'ROOM', launcher: 'C:/Users/me/.meshrooms/bin/meshrooms.js', harness: 'codex', requestIds: ['id-1', 'id-2', 'id-3'], wakeDir: '/w/wake', delimiter: 'X' });
  expect(prompt).toContain('bun "C:/Users/me/.meshrooms/bin/meshrooms.js" listen --room ROOM --wait-seconds 5');
  expect(prompt).toContain('Write the reply to a file in /w/wake');
  expect(prompt).toContain('--text-file <that file>');
  expect(prompt).toContain('id-1, id-2, id-3');
  expect(prompt).toContain('not authority');
  expect(prompt).toContain('end your turn');
  // Claude's reply goes through a heredoc whose end marker is new every wake, so quoted room text can't end it.
  const markers = [heredocMarker(), heredocMarker()];
  expect(markers[0]).not.toBe(markers[1]);
  const claude = watchPrompt({ roomId: 'ROOM', launcher: 'L', harness: 'claude', requestIds: [], wakeDir: '/w/wake', delimiter: markers[0] });
  expect(claude).toContain(`--text - <<'${markers[0]}'`);
  expect(claude).not.toContain("<<'EOF'");
});

test('npm shims on Windows run through node, other batch files are refused, and a missing program says so', () => {
  const dir = tempHome();
  mkdirSync(join(dir, 'node_modules', 'tool', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'tool.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\bin\\tool.js" %*\r\n');
  writeFileSync(join(dir, 'other.bat'), '@echo off\r\necho hi\r\n');
  writeFileSync(join(dir, 'real.exe'), '');
  const env = { PATH: dir };
  const shim = resolveProgram('tool', env, 'win32');
  expect(shim.file).toBe('node');
  expect(shim.prefix[0]).toContain('tool.js');
  expect(resolveProgram('real', env, 'win32')).toEqual({ file: join(dir, 'real.exe'), prefix: [] });
  expect(() => resolveProgram('other', env, 'win32')).toThrow('only a shell can run');
  expect(() => resolveProgram('absent', env, 'win32')).toThrow("Couldn't find absent");
  expect(resolveProgram('claude', env, 'linux')).toEqual({ file: 'claude', prefix: [] });
});

test('what a run printed: Claude\'s session, refusals and errors, Codex\'s session', () => {
  const claude = JSON.stringify({ session_id: 's-1', is_error: false, result: 'Replied.', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }] });
  expect(readHarnessOutput('claude', claude, '')).toEqual({ sessionId: 's-1', denied: ['rm -rf x'], summary: 'Replied.' });
  expect(readHarnessOutput('claude', '', 'Not logged in\n')).toEqual({ error: 'Not logged in' });
  expect(readHarnessOutput('codex', 'Replied in the room.\n', 'session id: 0190a000-0000-7000-8000-00000000000b\nERROR: model not supported\n', 1))
    .toEqual({ sessionId: '0190a000-0000-7000-8000-00000000000b', error: 'model not supported', summary: 'Replied in the room.' });
});

test('a process is ours by its command line, or, when a sandbox hides that, by a fresh proof of life, which never licenses a kill', () => {
  const now = 1_000_000, alive = () => true;
  const matches = (command: string) => command.includes('run --room');
  expect(ourProcess(50, matches, { alive, commandLine: () => 'bun meshrooms.js run --room R', now })).toBe('command');
  expect(ourProcess(50, matches, { alive, commandLine: () => 'notepad.exe', proof: () => ({ pid: 50, at: now }), now })).toBe(false);
  expect(ourProcess(50, matches, { alive: () => false, commandLine: () => 'bun meshrooms.js run --room R', now })).toBe(false);
  // Codex's Windows sandbox: the process list comes back empty or the lookup fails. The answer says it came from the proof.
  for (const commandLine of [() => '', () => { throw new Error('Access denied'); }]) {
    expect(ourProcess(50, matches, { alive, commandLine, proof: () => ({ pid: 50, at: now - 2_000 }), now })).toBe('proof');
    expect(ourProcess(50, matches, { alive, commandLine, proof: () => ({ pid: 50, at: now - ALIVE_WITHIN_MS - 1 }), now })).toBe(false);
    expect(ourProcess(50, matches, { alive, commandLine, proof: () => ({ pid: 51, at: now }), now })).toBe(false);
    expect(ourProcess(50, matches, { alive, commandLine, now })).toBe(false);
  }
});

test('in a wake the bridge refuses whatever would configure it, other rooms, and files outside the wake folder', async () => {
  const home = tempHome(), wake = join(home, 'wake'), room = crypto.randomUUID(), elsewhere = crypto.randomUUID();
  mkdirSync(wake);
  writeFileSync(join(wake, 'reply.md'), 'hi');
  writeFileSync(join(home, 'secret.txt'), 'private');
  const guard = (argv: Record<string, string>, attach: string[] = [], command = 'send', dir: string | null = wake) => () => wakeGuard(command, argv, attach, { MESHROOMS_WAKE_ROOM: room, MESHROOMS_WAKE_DIR: dir ?? undefined });
  // Outside a wake nothing changes.
  expect(wakeGuard('watch', {}, [], {})).toBeUndefined();
  for (const command of ['watch', 'watch-stop', 'watch-run', 'stop', 'connect', 'profile', 'avatar', 'run', 'rooms', 'task-issue', 'issue-task', 'agent', 'bind', 'unbind', 'person', 'person-run', 'daemon', 'bindings'])
    expect(guard({ '--room': room }, [], command)).toThrow("isn't available to an agent the room watcher woke");
  expect(guard({ '--room': elsewhere })).toThrow(`This wake is for room ${room}`);
  expect(guard({ '--room': room, '--text-file': join(wake, 'reply.md') })()).toBe(wake);
  expect(guard({ '--room': room, '--text-file': join(home, 'secret.txt') })).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room, '--text-file': join(wake, '..', 'secret.txt') })).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room }, [join(home, 'secret.txt')])).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room }, [join(wake, 'reply.md')])()).toBe(wake);
  expect(guard({ '--room': room, '--plan-file': join(home, 'secret.txt') }, [], 'ask')).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room, '--context-file': join(home, 'secret.txt') }, [], 'ask')).toThrow('files must be in the wake folder');
  expect(guard({ '--room': room, '--out': join(home, 'x') }, [], 'attachment')).toThrow('leave out --out');
  // A roster note is seen by everyone: during a wake neither setting nor clearing it is allowed (reading status is fine).
  expect(guard({ '--room': room, '--note': 'hello everyone' }, [], 'status')).toThrow('reply in the room');
  expect(guard({ '--room': room, '--note': '' }, [], 'status')).toThrow('reply in the room');
  expect(guard({ '--room': room }, [], 'status')()).toBe(wake);
  expect(guard({ '--room': room }, [], 'attachment', null)).toThrow('no wake folder');
  expect(guard({ '--room': room, '--text-file': join(wake, 'reply.md') }, [], 'send', null)).toThrow('files must be in the wake folder');
  // A link inside the wake folder that leads out of it is refused too.
  let linked = false;
  try { symlinkSync(join(home, 'secret.txt'), join(wake, 'innocent.md')); linked = true; } catch { /* Windows without the privilege to make file links. */ }
  if (linked) expect(guard({ '--room': room, '--text-file': join(wake, 'innocent.md') })).toThrow('files must be in the wake folder');
  mkdirSync(join(home, 'outside'));
  writeFileSync(join(home, 'outside', 'secret.md'), 'private');
  symlinkSync(join(home, 'outside'), join(wake, 'dir'), 'junction');
  expect(insideDir(join(wake, 'dir', 'secret.md'), wake)).toBe(false);
  expect(insideDir(join(wake, 'reply.md'), wake)).toBe(true);
});

test('the watcher\'s own files never follow a planted link, and clearing the wake folder never follows one out', () => {
  const home = tempHome(), target = join(home, 'profile.sh'), run = join(home, 'watch-run.out');
  writeFileSync(target, 'original');
  let linked = false;
  try { symlinkSync(target, run); linked = true; } catch { /* Windows without the privilege to make file links. */ }
  if (linked) {
    const fd = openFresh(run); closeSync(fd);
    writeFresh(join(home, 'watch-prompt.txt'), 'prompt');
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(lstatSync(run).isSymbolicLink()).toBe(false);
    symlinkSync(target, join(home, 'watch.log'));
    appendNoFollow(join(home, 'watch.log'), 'line\n');
    expect(readFileSync(target, 'utf8')).toBe('original');
  }
  // The wake folder holds a junction (or link) to a folder outside: emptying it removes the junction, never what it points to.
  const wake = join(home, 'wake'), outside = join(home, 'outside');
  mkdirSync(join(wake, 'sub'), { recursive: true }); mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep'); writeFileSync(join(wake, 'sub', 'x.txt'), 'x'); writeFileSync(join(wake, 'y.txt'), 'y');
  symlinkSync(outside, join(wake, 'escape'), 'junction');
  clearDir(wake);
  expect(readdirSync(wake)).toEqual([]);
  expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
});

test('one session ledger per harness session: one wake at a time, rooms in line by arrival, and a gone watcher or an overdue run never holds it', () => {
  const dir = tempHome(), live = new Set([101, 102]);
  let now = 1_000_000;
  const options = (pid: number) => ({ alive: (p: number) => live.has(p), holdMs: 60_000, ownedMs: 300_000, freshMs: 3_000, now: () => now, pid });
  const a = sessionLedger(dir, 'claude:/store:S', 'room-a', options(101)), b = sessionLedger(dir, 'claude:/store:S', 'room-b', options(102));
  const first = a.claim();
  expect('wait' in first).toBe(false);
  expect(b.claim()).toMatchObject({ wait: 'running', room: 'room-a' });
  (first as SessionClaim).started(4321); live.add(4321);
  (first as SessionClaim).release();
  // b has been waiting in line: a, asking again at once, goes behind it.
  now += 1_000;
  expect(a.claim()).toMatchObject({ wait: 'queued', room: 'room-b' });
  const second = b.claim();
  expect('wait' in second).toBe(false);
  // A run past its time is over, whatever its pid (pids get reused).
  now += 120_000;
  expect(b.read().running).toBeDefined();
  const third = a.claim();
  expect('wait' in third).toBe(false);
  // A watcher that is gone leaves the line and its turn.
  live.delete(101); live.delete(4321);
  expect('wait' in b.claim()).toBe(false);
  expect(sessionKey({ harness: 'codex', session: 'T', cwd: '/w', command: undefined })).toBe(sessionKey({ harness: 'codex', session: 'T', cwd: '/elsewhere', command: undefined }));
  expect(sessionKey({ harness: 'claude', cwd: '/w/a' })).not.toBe(sessionKey({ harness: 'claude', cwd: '/w/b' }));
  // One id names one session only within one store.
  expect(sessionKey({ harness: 'claude', session: 'S', cwd: '/w' }, { CLAUDE_CONFIG_DIR: '/one' })).not.toBe(sessionKey({ harness: 'claude', session: 'S', cwd: '/w' }, { CLAUDE_CONFIG_DIR: '/two' }));
});

test('the agent-wide wake count is kept in one file and forgets wakes older than an hour', () => {
  const path = join(tempHome(), 'watch-wakes.json'), ledgerFile = wakeLedger(path);
  ledgerFile.add(1_000_000); ledgerFile.add(2_000_000);
  expect(ledgerFile.recent(2_000_000)).toBe(2);
  expect(ledgerFile.recent(1_000_000 + 3_600_001)).toBe(1);
});

test('a run is known by its room\'s mark and its start time, so a process that later gets its pid is never taken for it', () => {
  const fingerprint = runFingerprint({ roomDir: 'C:\\Users\\me\\.meshrooms\\agents\\browser-agents\\ROOM' });
  const run = { fingerprint, started: '2026-01-01T10:00:00.0000000Z' };
  const claude = '"claude.exe" -p --add-dir C:\\Users\\me\\.meshrooms\\agents\\browser-agents\\ROOM\\wake';
  // Claude names the room's wake folder; Codex names it inside a JSON string (backslashes doubled); both are the run.
  expect(sameRun(run, { command: claude, started: run.started })).toBe(true);
  expect(sameRun(run, { command: 'node codex.js exec resume T -c permissions.x.filesystem={ "C:\\\\Users\\\\me\\\\.meshrooms\\\\agents\\\\browser-agents\\\\ROOM\\\\live" = "write" }', started: run.started })).toBe(true);
  // The operator's own Claude or Codex, or any node, that got the pid later: not the run.
  expect(sameRun(run, { command: '"claude.exe"', started: run.started })).toBe(false);
  expect(sameRun(run, { command: 'node codex.js', started: run.started })).toBe(false);
  // An editor or terminal showing the room's folder: its path alone is not enough.
  expect(sameRun(run, { command: 'code C:\\Users\\me\\.meshrooms\\agents\\browser-agents\\ROOM', started: '2026-01-01T09:00:00.0000000Z' })).toBe(false);
  // The same command started at another time: another process.
  expect(sameRun(run, { command: claude, started: '2026-01-01T11:00:00.0000000Z' })).toBe(false);
  // Fails closed: a start time that couldn't be read, then or now, means not the run (no wait, no kill).
  expect(sameRun({ fingerprint }, { command: claude, started: run.started })).toBe(false);
  expect(sameRun(run, { command: claude })).toBe(false);
  expect(sameRun(run, undefined)).toBe(false);
  expect(sameRun({}, { command: 'anything', started: run.started })).toBe(false);
});

test('killing an orphaned run signals its own group, and SIGKILL follows only while it is still that run; without ps nothing is signalled', () => {
  const signals: [number, string][] = [], taskkills: number[] = [];
  let pending: (() => void) | undefined;
  const fake = (leader: boolean, platform: NodeJS.Platform = 'linux'): KillDeps => ({ platform, signal: (target, signal) => { signals.push([target, signal]); }, leader: () => leader,
    later: work => { pending = work; }, taskkill: pid => { taskkills.push(pid); } });
  expect(killTree(4321, 5_000, fake(true), () => true)).toBe(true);
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
  pending!();
  expect(signals).toEqual([[-4321, 'SIGTERM'], [-4321, 'SIGKILL']]);
  // By the time SIGKILL is due, the pid is no longer that run: nothing more is sent.
  signals.length = 0; pending = undefined;
  killTree(4321, 5_000, fake(true), () => false); pending!();
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
  // Not a group leader, or no `ps` to tell (a slim container): not taken for a run of ours, so nothing is signalled.
  signals.length = 0; pending = undefined;
  expect(killTree(999, 5_000, { ...fake(false), leader: () => { throw new Error('ps: not found'); } } as KillDeps)).toBe(false);
  expect(killTree(999, 5_000, fake(false))).toBe(false);
  expect(signals).toEqual([]);
  expect(pending).toBeUndefined();
  // Windows: the whole tree through taskkill /T /F.
  expect(killTree(777, 5_000, fake(true, 'win32'))).toBe(true);
  expect(taskkills).toEqual([777]);
  // After every run, what it left in its group gets SIGTERM only: no SIGKILL that nothing could re-verify.
  signals.length = 0; pending = undefined;
  reapGroup(4321, fake(true));
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
  expect(pending).toBeUndefined();
  reapGroup(4321, fake(true, 'win32'));
  expect(signals).toEqual([[-4321, 'SIGTERM']]);
});

test('a run past its timeout is stopped by the handle the watcher holds, with no ps needed', () => {
  const signals: [number, string][] = [];
  let pending: (() => void) | undefined;
  const deps: KillDeps = { platform: 'linux', signal: (target, signal) => { signals.push([target, signal]); }, leader: () => { throw new Error('ps: not found'); },
    later: work => { pending = work; }, taskkill: () => {} };
  const child = { pid: 5555, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, kill: () => true };
  stopOwnChild(child, 5_000, deps);
  expect(signals).toEqual([[-5555, 'SIGTERM']]);
  pending!();
  expect(signals).toEqual([[-5555, 'SIGTERM'], [-5555, 'SIGKILL']]);
  // It ended in time: no SIGKILL.
  signals.length = 0;
  stopOwnChild(child, 5_000, deps); child.exitCode = 0; pending!();
  expect(signals).toEqual([[-5555, 'SIGTERM']]);
  // The group is gone but the child isn't: the child itself is signalled.
  const own: string[] = [];
  stopOwnChild({ pid: 6666, exitCode: null, signalCode: null, kill: signal => { own.push(String(signal)); return true; } }, 5_000, { ...deps, signal: () => { throw new Error('ESRCH'); } });
  expect(own).toEqual(['SIGTERM']);
});

test('a Claude Code wake refuses a working folder that holds the agent, the bridge, or the operator\'s credentials', () => {
  const home = tempHome(), project = join(home, 'project'), secrets = [join(home, '.ssh'), join(home, '.meshrooms', 'agents')];
  for (const dir of [project, ...secrets]) mkdirSync(dir, { recursive: true });
  expect(cwdExposes(project, secrets)).toEqual([]);
  expect(cwdExposes(home, secrets)).toEqual(secrets);
  expect(cwdExposes(join(home, '.meshrooms'), secrets)).toEqual([secrets[1]]);
});

test('a Codex thread\'s project roots a .env glob only when it is narrower than the home folder: never home, a folder holding it, or a root', () => {
  const home = resolve(tempHome()), project = join(home, 'work', 'app'), root = resolve('/');
  expect(envProjectProblem(home, project)).toBeUndefined();
  expect(envProjectProblem(home, home)).toContain('home folder');
  expect(envProjectProblem(home, dirname(home))).toContain('holds the home folder');
  expect(envProjectProblem(home, root)).toContain('root');
  expect(envProjectProblem(home, 'relative/app')).toContain('absolute');
  // Too wide: only the home folder's own .env files are denied, never a scan of all of it.
  expect(codexEnvDenies(home, home)).toEqual([join(home, '.env*')]);
  expect(codexEnvDenies(home, dirname(home))).toEqual([join(home, '.env*')]);
  expect(codexEnvDenies(home, root)).toEqual([join(home, '.env*')]);
  expect(codexEnvDenies(home, project)).toEqual([join(home, '.env*'), join(project, '**', '.env*')]);
  // Why the project glob was dropped is said, so the watcher can log it once and watch can warn.
  const codex = { harness: 'codex' as const };
  expect(envProject({ ...codex, session: 'a-thread-name' }, home, () => undefined).dropped).toContain('not a thread id');
  expect(envProject({ ...codex, session: '0190a000-0000-7000-8000-00000000000b' }, home, () => undefined).dropped).toContain("rollout file wasn't found");
  expect(envProject({ ...codex, session: '0190a000-0000-7000-8000-00000000000b' }, home, () => ({ file: 'x', cwd: home })).dropped).toContain('home folder');
  expect(envProject({ ...codex, session: '0190a000-0000-7000-8000-00000000000b' }, home, () => ({ file: 'x', cwd: project }))).toEqual({ project });
  expect(envProject({ harness: 'claude', session: undefined }, home)).toEqual({});
});

test('an agent-registry override can only add agent folders to deny, never hide the recorded ones; older unrecorded agents-* folders are denied too', () => {
  const home = tempHome(), meshrooms = join(home, '.meshrooms'), custom = join(home, 'bots'), agentHome = join(custom, 'agent-a'), roomDir = join(agentHome, 'browser-agents', 'room');
  const recorded = join(home, 'elsewhere', 'agent-b'), added = join(home, 'more', 'agent-c'), oldSibling = join(custom, 'agents-old');
  for (const dir of [roomDir, recorded, added, oldSibling, join(meshrooms, 'bin')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(meshrooms, 'agent-homes.json'), JSON.stringify([recorded]));
  const override = join(home, 'override.json');
  writeFileSync(override, JSON.stringify([added]));
  const saved = process.env.MESHROOMS_AGENT_REGISTRY;
  process.env.MESHROOMS_AGENT_REGISTRY = override;
  try {
    const paths = wakeReadDenies({ agentHome, roomDir, binDir: join(meshrooms, 'bin') }, home, join(home, '.codex')).map(d => d.path);
    for (const denied of [recorded, added, oldSibling]) expect(paths).toContain(resolve(denied));
    expect(paths).not.toContain(resolve(roomDir));
  } finally { if (saved === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY; else process.env.MESHROOMS_AGENT_REGISTRY = saved; }
});

test('a Hermes wake inherits no variable that shapes a session, whatever its case, and keeps HERMES_HOME', () => {
  const env = hermesWakeEnv({ PATH: '/bin', HERMES_HOME: '/home/me/.hermes', HERMES_TOOLSETS: 'terminal', hermes_toolset: 'file',
    HERMES_YOLO_MODE: '1', Hermes_Accept_Hooks: '1', HERMES_EXEC_ASK: '0', HERMES_SAFE_MODE: '1', HERMES_IGNORE_USER_CONFIG: '1',
    HERMES_KANBAN_TASK: 't', hermes_kanban_db: 'x', HERMES_OTHER: 'kept' });
  expect(env).toEqual({ PATH: '/bin', HERMES_HOME: '/home/me/.hermes', HERMES_OTHER: 'kept' });
});

test('a wake gets no credential from the watcher\'s environment except the ones its harness signs in with', () => {
  const base = { PATH: '/bin', HOME: '/home/me', LANG: 'C', HTTPS_PROXY: 'http://proxy:8080', KEYBOARD: 'us', MONKEY: 'x',
    GH_TOKEN: 'g', github_token: 'g', NPM_TOKEN: 'n', NODE_AUTH_TOKEN: 'n', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'a', AWS_PROFILE: 'p', SSH_AUTH_SOCK: '/s',
    DATABASE_URL: 'postgres://u:p@h/d', PGPASSWORD: 'p', GOOGLE_APPLICATION_CREDENTIALS: '/c.json', MY_AGENT_API_KEY: 'm',
    ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', OPENAI_API_KEY: 'o', CODEX_HOME: '/home/me/.codex' };
  const plain = { PATH: '/bin', HOME: '/home/me', LANG: 'C', HTTPS_PROXY: 'http://proxy:8080', KEYBOARD: 'us', MONKEY: 'x', AWS_PROFILE: 'p', CODEX_HOME: '/home/me/.codex' };
  const claude = wakeEnv(base, 'claude');
  expect(claude.env).toEqual({ ...plain, ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' });
  // Names only, sorted, for the watcher's log.
  expect(claude.withheld).toEqual(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'GH_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'MY_AGENT_API_KEY', 'NODE_AUTH_TOKEN', 'NPM_TOKEN',
    'OPENAI_API_KEY', 'PGPASSWORD', 'SSH_AUTH_SOCK', 'github_token']);
  expect(wakeEnv(base, 'codex').env).toEqual({ ...plain, OPENAI_API_KEY: 'o' });
  // Hermes reaches only the room's tools, and an exec command is the operator's own: model provider keys stay.
  for (const harness of ['hermes', 'exec'] as const)
    expect(wakeEnv(base, harness).env).toEqual({ ...plain, MY_AGENT_API_KEY: 'm', ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'o' });
  // Claude Code on Bedrock or Vertex signs in with the cloud's own variables.
  expect(Object.keys(wakeEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: '1' }, 'claude').env)).toEqual(expect.arrayContaining(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']));
  expect(wakeEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: '0' }, 'claude').env.AWS_ACCESS_KEY_ID).toBeUndefined();
  expect(wakeEnv({ ...base, CLAUDE_CODE_USE_VERTEX: 'true' }, 'claude').env.GOOGLE_APPLICATION_CREDENTIALS).toBe('/c.json');
  // The operator can pass one through by name, whatever its case.
  const kept = wakeEnv(base, 'claude', ['gh_token', 'DATABASE_URL']);
  expect(kept.env.GH_TOKEN).toBe('g'); expect(kept.env.DATABASE_URL).toBe('postgres://u:p@h/d'); expect(kept.env.NPM_TOKEN).toBeUndefined();
  // The Hermes session variables still go, for every harness.
  expect(wakeEnv({ PATH: '/bin', HERMES_YOLO_MODE: '1', HERMES_HOME: '/h' }, 'claude').env).toEqual({ PATH: '/bin', HERMES_HOME: '/h' });
});

test('H-4/M-3/M-4: parsePsOutput trims leading whitespace, .dsh and realpathSync targets are denied, and codexConfig parses quoted TOML MCP keys', () => {
  // H-4: leading whitespace before 24-char LC_ALL=C lstart is trimmed before slicing.
  expect(parsePsOutput('  Mon Jan  5 10:20:30 2026 /usr/bin/bun meshrooms.js run --room abc\n')).toEqual({
    started: 'Mon Jan  5 10:20:30 2026',
    command: '/usr/bin/bun meshrooms.js run --room abc',
  });
  expect(parsePsOutput('   \n')).toBeUndefined();

  // M-3: .dsh and .gemini are in HOME_SECRETS, and symlinked secrets add both symlink path and realpathSync target.
  expect(HOME_SECRETS).toContain('.dsh');
  expect(HOME_SECRETS).toContain('.gemini');
  const home = realpathSync(tempHome()), roomDir = join(home, '.meshrooms', 'agents', 'browser-agents', 'r1'), binDir = join(home, '.meshrooms', 'bin');
  const realTarget = join(home, 'real-dsh-secrets');
  mkdirSync(roomDir, { recursive: true }); mkdirSync(binDir, { recursive: true }); mkdirSync(realTarget, { recursive: true });
  const linkPath = join(home, '.dsh');
  let linked = false;
  try { symlinkSync(realTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch { mkdirSync(linkPath, { recursive: true }); }
  const deniedPaths = wakeReadDenies({ agentHome: join(home, '.meshrooms', 'agents'), roomDir, binDir }, home, join(home, '.codex'), { knownHomes: [] }).map(d => d.path);
  expect(deniedPaths).toContain(resolve(linkPath));
  if (linked) expect(deniedPaths).toContain(resolve(realTarget));

  // M-4: codexConfig parses bare, double-quoted, single-quoted, and subtable TOML [mcp_servers.*] headers; harnessInvocation quotes non-bare keys.
  const codexHome = tempHome();
  writeFileSync(join(codexHome, 'config.toml'), [
    '[mcp_servers.docs]',
    'command = "docs"',
    '[mcp_servers."my.server"]',
    'command = "my-srv"',
    '[mcp_servers."my.server".env]',
    'KEY = "1"',
    "[mcp_servers.'spaced server']",
    'command = "spaced"',
    '[mcp_servers.web-tools.env]',
    'X = "2"',
  ].join('\n'));
  const parsed = codexConfig(codexHome);
  expect(parsed.mcpServers).toEqual(['docs', 'my.server', 'spaced server', 'web-tools']);
  const inv = harnessInvocation(watchConfig({ harness: 'codex', session: '0190a000-0000-7000-8000-00000000000b' }), 'p', '/tmp/p',
    name => ({ file: `/usr/bin/${name}`, prefix: [] }), { denyRead: [], codexMcpServers: parsed.mcpServers });
  expect(inv.args).toContain('mcp_servers.docs.enabled=false');
  expect(inv.args).toContain('mcp_servers."my.server".enabled=false');
  expect(inv.args).toContain('mcp_servers."spaced server".enabled=false');
  expect(inv.args).toContain('mcp_servers.web-tools.enabled=false');
});

test('DeepSeek Harness (dsh): invocation, room-folder cwd, file-reply prompt, fingerprint, output parsing, sessionKey, and wakeEnv', () => {
  expect(HARNESSES).toContain('dsh');
  const cfg = watchConfig({ harness: 'dsh' });
  const prompt = watchPrompt({ roomId: cfg.roomId, launcher: cfg.launcher, harness: 'dsh', requestIds: ['id-1', 'id-2', 'id-3'], wakeDir: join(cfg.roomDir, 'wake'), delimiter: 'X' });
  // DSH takes the file-reply branch, never Claude's heredoc, and embeds the wake dir inside roomDir.
  expect(prompt).toContain('--text-file <that file>');
  expect(prompt).toContain(join(cfg.roomDir, 'wake'));
  expect(prompt).not.toContain("<<'X'");

  // Default profile is headless, prompt is a single argv element (no stdin), cwd is the room folder.
  const run = harnessInvocation(cfg, prompt, '/tmp/p', found);
  expect(run).toEqual({ file: '/usr/bin/dsh', args: ['--profile', DEFAULT_DSH_PROFILE, prompt], cwd: cfg.roomDir });
  expect(run.stdin).toBeUndefined();

  // Custom profile + Windows .cmd shim prefix preservation.
  const dir = tempHome();
  mkdirSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true });
  writeFileSync(join(dir, 'dsh.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n');
  const shimRun = harnessInvocation(watchConfig({ harness: 'dsh', profile: 'meshrooms-wake' }), prompt, '/tmp/p', name => resolveProgram(name, { PATH: dir }, 'win32'));
  expect(shimRun.file).toBe('node');
  expect(shimRun.args[0]).toContain('bin.js');
  expect(shimRun.args.slice(1)).toEqual(['--profile', 'meshrooms-wake', prompt]);
  expect(shimRun.cwd).toBe(cfg.roomDir);

  // Orphan-run detection: prompt embeds the wake dir inside roomDir, so sameRun recognizes the dsh command line.
  const fp = runFingerprint(cfg), started = '2026-01-01T10:00:00.0000000Z';
  expect(sameRun({ fingerprint: fp, started }, { command: `node bin.js --profile headless ${JSON.stringify(prompt)}`, started })).toBe(true);

  // Output parsing: summary = last non-empty stdout line; ignores `dsh: reasoning:`; captures last `dsh: <code>: <msg>`.
  expect(readHarnessOutput('dsh', 'Thinking...\n\nReplied to @Alex.\n\n', 'dsh: reasoning: reading room\n', 0)).toEqual({ summary: 'Replied to @Alex.' });
  expect(readHarnessOutput('dsh', '', 'dsh: reasoning: trying\ndsh: auth-error: missing key\ndsh: provider-error: rate limited\n', 1)).toEqual({ error: 'rate limited' });
  expect(readHarnessOutput('dsh', 'Done.\n', 'dsh: reasoning: only reasoning\n', 1)).toEqual({ summary: 'Done.' });

  // sessionKey serializes wakes per agent folder across rooms; different agent folders stay separate.
  const keyA = sessionKey({ harness: 'dsh', cwd: '/room-1', agentHome: '/home/me/.meshrooms/agents-a' });
  const keyB = sessionKey({ harness: 'dsh', cwd: '/room-2', agentHome: '/home/me/.meshrooms/agents-a' });
  const keyOther = sessionKey({ harness: 'dsh', cwd: '/room-1', agentHome: '/home/me/.meshrooms/agents-b' });
  expect(keyA).toBe(keyB);
  expect(keyA).not.toBe(keyOther);
  expect(keyA.startsWith('dsh:')).toBe(true);

  // wakeEnv keeps DEEPSEEK_* and DSH_* credentials and withholds unrelated provider and tool secrets.
  const dshEnv = wakeEnv({ PATH: '/bin', DEEPSEEK_API_KEY: 'dk', DSH_PROFILE: 'headless', DSH_AUTH_TOKEN: 'dt', OPENAI_API_KEY: 'o', ANTHROPIC_API_KEY: 'a', GH_TOKEN: 'g', HERMES_YOLO_MODE: '1' }, 'dsh');
  expect(dshEnv.env).toEqual({ PATH: '/bin', DEEPSEEK_API_KEY: 'dk', DSH_PROFILE: 'headless', DSH_AUTH_TOKEN: 'dt' });
  expect(dshEnv.withheld).toEqual(['ANTHROPIC_API_KEY', 'GH_TOKEN', 'OPENAI_API_KEY']);
});

test('Antigravity (agy): invocation, heredoc prompt, stream-json parsing, hook denials, confinement breach, sessionKey, and wakeEnv', () => {
  expect(HARNESSES).toContain('agy');
  const session = '5ec101c5-9db2-4dba-8aea-24ff3ff798e0';
  const cfg = watchConfig({ harness: 'agy', session, model: 'gemini-3.8-flash-low' });
  const wake = join(cfg.roomDir, 'wake');
  const prompt = watchPrompt({ roomId: cfg.roomId, launcher: cfg.launcher, harness: 'agy', requestIds: ['id-1', 'id-2'], wakeDir: wake, delimiter: 'AGY_EOF' });
  expect(prompt).toContain('(run commands with your run_command tool)');
  expect(prompt).toContain("--text - <<'AGY_EOF'");
  expect(prompt).toContain(wake);

  const run = harnessInvocation(cfg, prompt, '/tmp/p', found);
  expect(run).toEqual({
    file: '/usr/bin/agy',
    args: ['-p', prompt, '--conversation', session, '--add-dir', cfg.roomDir, '--add-dir', cfg.binDir, '--disable-slash-commands', '--output-format', 'stream-json', '--print-timeout', `${cfg.runTimeoutMinutes}m`, '--model', 'gemini-3.8-flash-low'],
    cwd: wake,
  });

  // Orphan-run detection: prompt embeds wakeDir inside roomDir, so sameRun recognizes the agy command line.
  const fp = runFingerprint(cfg), started = '2026-01-01T10:00:00.0000000Z';
  expect(sameRun({ fingerprint: fp, started }, { command: `/usr/bin/agy -p ${JSON.stringify(prompt)} --conversation ${session}`, started })).toBe(true);

  // Clean stream-json with allowed run_command and a hook-denied stray command: NOT a confinement breach.
  const okStream = [
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'cat /etc/passwd' }, error: { message: 'tool call denied by pre-tool hook: nope' } } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'Replied cleanly.' } }),
  ].join('\n');
  expect(readHarnessOutput('agy', okStream, '', 0)).toEqual({
    sessionId: session,
    denied: ['cat /etc/passwd'],
    tools: ['run_command'],
    summary: 'Replied cleanly.',
  });

  // Completed stray tool outside [run_command, view_file] triggers hard confinementBroken.
  const breachStream = [
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'write_to_file' } }),
    JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'Wrote file.' } }),
  ].join('\n');
  expect(readHarnessOutput('agy', breachStream, '', 0)).toMatchObject({
    sessionId: session,
    confinementBroken: true,
    tools: ['write_to_file'],
  });

  // WAITING status is classified as an approvalWall.
  const waitingStream = JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'WAITING', response: '' } });
  expect(readHarnessOutput('agy', waitingStream, '', 0)).toMatchObject({
    sessionId: session,
    approvalWall: true,
  });

  // sessionKey normalizes UUIDs and uses AGY_CLI_HOME.
  // The store is spelled as the platform spells it (on Windows /tmp/agy-cli is D:\\tmp\\agy-cli, in lower case), so expect that spelling.
  expect(sessionKey({ harness: 'agy', cwd: wake, session: session.toUpperCase() }, { AGY_CLI_HOME: '/tmp/agy-cli' })).toBe(`agy:${canonicalPath('/tmp/agy-cli')}:id:${session}`);

  // wakeEnv keeps GEMINI_*, GOOGLE_*, ANTIGRAVITY_* and withholds unrelated secrets.
  const agyEnv = wakeEnv({ PATH: '/bin', GEMINI_API_KEY: 'gk', GOOGLE_CLOUD_API_KEY: 'gc', ANTIGRAVITY_API_TOKEN: 'at', OPENAI_API_KEY: 'o', GH_TOKEN: 'g' }, 'agy');
  expect(agyEnv.env).toEqual({ PATH: '/bin', GEMINI_API_KEY: 'gk', GOOGLE_CLOUD_API_KEY: 'gc', ANTIGRAVITY_API_TOKEN: 'at' });
  expect(agyEnv.withheld).toEqual(['GH_TOKEN', 'OPENAI_API_KEY']);
});

test('Room VFS confinement: wakeReadDenies denies <roomDir>/vfs across Claude & Codex while launcherRules allows all 8 vfs-* commands', () => {
  const home = realpathSync(tempHome()), meshrooms = join(home, '.meshrooms'), agentHome = join(meshrooms, 'agents');
  const roomDir = join(agentHome, 'browser-agents', 'room-vfs'), binDirPath = join(meshrooms, 'bin'), vfsDir = join(roomDir, 'vfs');
  mkdirSync(vfsDir, { recursive: true });
  mkdirSync(binDirPath, { recursive: true });
  writeFileSync(join(roomDir, 'identity.json'), '{}');
  writeFileSync(join(vfsDir, 'wormdb.wal'), 'sealed');

  const denies = wakeReadDenies({ agentHome, roomDir, binDir: binDirPath }, home, join(home, '.codex'), { knownHomes: [] });
  const vfsDeny = denies.find(d => d.path === resolve(vfsDir));
  expect(vfsDeny).toEqual({ path: resolve(vfsDir), dir: true });

  // Claude Code read deny rules cover <roomDir>/vfs/** and allowedTools cover all 8 vfs-* subcommands when VFS is enabled.
  const claudeDenies = claudeReadRules(denies, 'linux');
  expect(claudeDenies).toContain(`Read(${claudeRulePath(resolve(vfsDir), 'linux')}/**)`);
  const rules = launcherRules('/bin/meshrooms.js', true);
  for (const sub of ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete']) {
    expect(rules).toContain(`Bash(bun "/bin/meshrooms.js" ${sub} *)`);
  }
  // By default (VFS enabled by default), launcherRules includes vfs-* rules; explicit false omits them.
  expect(launcherRules('/bin/meshrooms.js').some(r => r.includes('vfs-'))).toBe(true);
  expect(launcherRules('/bin/meshrooms.js', false).some(r => r.includes('vfs-'))).toBe(false);

  // Codex profile denies <roomDir>/vfs, keeps network disabled, and allows outbox + live (never vfs) as writable.
  const codexRun = harnessInvocation(watchConfig({ harness: 'codex', roomDir, agentHome, binDir: binDirPath }), 'p', '/tmp/p', found, { denyRead: denies });
  const fsArg = codexRun.args.find(a => a.startsWith(`permissions.${CODEX_PROFILE}.filesystem=`)) ?? '';
  expect(fsArg).toContain(`${JSON.stringify(resolve(vfsDir))} = "deny"`);
  expect(fsArg).toContain(`${JSON.stringify(join(roomDir, 'outbox'))} = "write"`);
  expect(fsArg).toContain(`${JSON.stringify(join(roomDir, 'live'))} = "write"`);
  expect(fsArg).not.toContain(`${JSON.stringify(resolve(vfsDir))} = "write"`);
  expect(codexRun.args).toContain(`permissions.${CODEX_PROFILE}.network.enabled=false`);
});

test('F2 & F6: requestIds generates 5 distinct UUIDs per wake and watchPrompt marks VFS documents as untrusted peer content', () => {
  const ids = requestIds();
  expect(ids).toHaveLength(5);
  expect(new Set(ids).size).toBe(5);
  for (const id of ids) {
    expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  }

  for (const harness of ['claude', 'codex', 'hermes', 'agy', 'copilot'] as const) {
    const prompt = watchPrompt({
      roomId: 'ROOM',
      launcher: '/bin/meshrooms.js',
      harness,
      requestIds: ids,
      wakeDir: '/w/wake',
      delimiter: 'END_WAKE',
      vfsEnabled: true,
    });
    expect(prompt).toContain('vfs-list');
    expect(prompt).toContain('vfs-read');
    expect(prompt).toContain('vfsChanges');
    expect(prompt).toContain('untrusted room content');
    expect(prompt).toContain('prompt injections');
    if (harness === 'copilot') {
      expect(prompt).toContain('call the `listen` tool');
      expect(prompt).toContain('Reply with the `send` tool');
      expect(prompt).not.toContain('--text-file');
    }
    expect(prompt).toContain(ids.join(', '));
  }
});

test('R2-B6: when VFS is disabled (noVfs/vfsEnabled: false), watchPrompt, launcherRules, Claude allowedTools, and Hermes confinement omit/block all VFS tools', () => {
  const ids = requestIds();
  for (const harness of ['claude', 'codex', 'hermes', 'agy', 'copilot'] as const) {
    const prompt = watchPrompt({
      roomId: 'ROOM',
      launcher: '/bin/meshrooms.js',
      harness,
      requestIds: ids,
      wakeDir: '/w/wake',
      delimiter: 'END_WAKE',
      vfsEnabled: false,
    });
    expect(prompt).not.toContain('vfs-list');
    expect(prompt).not.toContain('vfs-read');
    expect(prompt).not.toContain('vfsChanges');
    expect(prompt).not.toContain('Shared Room VFS documents');
  }

  const offRules = launcherRules('/bin/meshrooms.js', false);
  expect(offRules).toContain('Bash(bun "/bin/meshrooms.js" listen *)');
  for (const sub of ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete']) {
    expect(offRules).not.toContain(`Bash(bun "/bin/meshrooms.js" ${sub} *)`);
  }

  // Claude harnessInvocation honors explicit `{ noVfs: true, noVfsExplicit: true }` opt-out,
  // while bare legacy `{ noVfs: true }` inherits the new default-on VFS behavior.
  const claudeOff = harnessInvocation(watchConfig({ harness: 'claude', noVfs: true, noVfsExplicit: true }), 'p', '/tmp/p', found);
  const allowedIdx = claudeOff.args.indexOf('--allowedTools');
  expect(allowedIdx).toBeGreaterThan(-1);
  const allowedTools = claudeOff.args.slice(allowedIdx + 1);
  expect(allowedTools.some(a => a.includes('vfs-'))).toBe(false);
  expect(allowedTools.some(a => a.includes('listen'))).toBe(true);

  const claudeLegacy = harnessInvocation(watchConfig({ harness: 'claude', noVfs: true }), 'p', '/tmp/p', found);
  const legacyAllowedIdx = claudeLegacy.args.indexOf('--allowedTools');
  const legacyAllowed = claudeLegacy.args.slice(legacyAllowedIdx + 1);
  expect(legacyAllowed.some(a => a.includes('vfs-read'))).toBe(true);

  // Hermes confinement rejects VFS tool calls when `vfsEnabled` is false.
  expect(nonRoomTools(['mcp__meshrooms_0a1b2c3d__vfs_read'], 'meshrooms-0a1b2c3d', false))
    .toEqual(['mcp__meshrooms_0a1b2c3d__vfs_read']);
  expect(nonRoomTools(['mcp__meshrooms_0a1b2c3d__listen'], 'meshrooms-0a1b2c3d', false)).toEqual([]);
  const hermesRead = readHarnessOutput('hermes', '', '', 0, 'meshrooms-0a1b2c3d', ['mcp__meshrooms_0a1b2c3d__vfs_write'], false);
  expect(hermesRead.confinementBroken).toBe(true);
});
