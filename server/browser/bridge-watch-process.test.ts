/**
 * Real subprocess and CLI tests for watch / runProgram / confinement boundary / dsh watch CLI
 * (split from bridge-watch.test.ts for parallel execution).
 */
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli } from '../agent-cli';
import {
  DSH_READ_RISK, STDOUT_MAX_BYTES, STDOUT_TAIL_BYTES, TOOL_SCAN_INTERVAL_MS, TOOL_SCAN_LIMIT, TOOL_SCAN_OVERFLOW, fileTail, readHarnessOutput, runProgram,
} from '../agent-watch';
import { cleanupWatchDirs, fakeHarness, inWake, listened, room, tempHome } from './bridge-watch-kit';

afterEach(cleanupWatchDirs);

test('a run reads its prompt on stdin and leaves its output in files; one past its time is stopped', async () => {
  const dir = tempHome(), output = join(dir, 'watch-run');
  const ok = await runProgram({ file: process.execPath, args: ['-e', 'console.log("got " + await Bun.stdin.text()); console.error("careful")'], stdin: 'the prompt' },
    { cwd: dir, env: process.env, timeoutMs: 30_000, output });
  expect(ok).toMatchObject({ exitCode: 0, timedOut: false });
  expect(ok.stdout.trim()).toBe('got the prompt');
  expect(ok.stderr.trim()).toBe('careful');
  expect(readFileSync(`${output}.out`, 'utf8').trim()).toBe('got the prompt');
  const slow = await runProgram({ file: process.execPath, args: ['-e', 'await Bun.sleep(60_000)'] }, { cwd: dir, env: process.env, timeoutMs: 500, output });
  expect(slow.timedOut).toBe(true);
});

test('a run outlives its watcher, so stopping the watcher mid-run never cuts a reply short', async () => {
  const dir = tempHome(), marker = join(dir, 'finished.txt').replaceAll('\\', '/'), script = join(dir, 'watcher.ts');
  const module = join(import.meta.dir, '..', 'agent-watch.ts').replaceAll('\\', '/');
  // A stand-in watcher: starts a run that finishes after 600 ms, and is killed after 150 ms.
  writeFileSync(script, `import { runProgram } from '${module}';
await runProgram({ file: process.execPath, args: ['-e', 'await Bun.sleep(600); require("node:fs").writeFileSync(${JSON.stringify(marker)}, "done")'] },
  { cwd: ${JSON.stringify(dir)}, env: process.env, timeoutMs: 60_000, output: ${JSON.stringify(join(dir, 'watch-run'))}, onStart: pid => console.log(pid) });`);
  // Started detached, as `watch` starts the real one.
  const watcher = spawn(process.execPath, [script], { detached: true, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const pid = await new Promise<number>(started => watcher.stdout!.once('data', chunk => started(Number(String(chunk).trim()))));
  expect(pid).toBeGreaterThan(0);
  await Bun.sleep(150);
  const exited = new Promise(gone => watcher.once('exit', gone));
  process.kill(watcher.pid!); await exited;
  for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(25);
  expect(existsSync(marker)).toBe(true);
  // The run's working directory is the test folder: wait for it to exit, so the folder can be removed.
  const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
  for (let i = 0; i < 200 && !gone(); i++) await Bun.sleep(25);
}, 30_000);

test('in a wake the CLI itself enforces the room and the command, whatever the harness runs', async () => {
  const home = tempHome(), saved = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = home;
  try {
    const r = room(home), other = room(home); await listened(r);
    const wake = join(r.agent.dir, 'wake'); mkdirSync(wake, { recursive: true });
    await inWake(r.roomId, wake, async () => {
      await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--command', 'x {prompt_file}'])).rejects.toThrow("isn't available");
      await expect(agentCli(['rooms'])).rejects.toThrow("isn't available");
      await expect(agentCli(['listen', '--room', other.roomId, '--peek'])).rejects.toThrow(`This wake is for room ${r.roomId}`);
      expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ roomId: r.roomId });
      // The watcher owns the runner during a wake: listen neither starts nor restarts one.
      expect(await agentCli(['listen', '--room', r.roomId, '--wait-seconds', '1'])).toMatchObject({ state: 'timeout' });
      expect(existsSync(join(r.agent.dir, 'runner.pid'))).toBe(false);
    });
    expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = saved;
  }
});

test('the CLI peeks without consuming, and checks watch options before starting anything', async () => {
  const home = tempHome(), saved = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = home;
  try {
    const r = room(home); await listened(r);
    const cursor = r.cursor();
    expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ roomId: r.roomId, work: false });
    const mention = r.say('@Wren ping');
    expect(await agentCli(['listen', '--room', r.roomId, '--peek'])).toMatchObject({ work: true, addressed: [mention] });
    expect(r.cursor()).toBe(cursor);
    expect(await agentCli(['watch-status', '--room', r.roomId])).toMatchObject({ state: 'never-started', pid: null, paused: null, lastResult: null });
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'nope'])).rejects.toThrow('--harness claude, codex, hermes, agy, copilot, dsh, or exec');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec'])).rejects.toThrow('Give --command');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--command', 'my-agent --go'])).rejects.toThrow('{prompt_file}');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--last', '--allow-tools', 'Read'])).rejects.toThrow('--allow-tools is for --harness claude');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--last', '--claude-settings', 'user'])).rejects.toThrow('--claude-settings is for --harness claude');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--claude-settings', 'user,everything'])).rejects.toThrow('user, project, local');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--pass-env', 'GH_TOKEN,NOT A NAME'])).rejects.toThrow('--pass-env with the names');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex'])).rejects.toThrow('For Codex, name the thread to wake');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--session', 'T1', '--cwd', home])).rejects.toThrow('only finds the thread for --last');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--last', '--harness-bin', join(home, 'no-codex.exe')])).rejects.toThrow("doesn't exist");
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--session', 'x', '--last'])).rejects.toThrow('not both');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--session', 'not-a-uuid'])).rejects.toThrow('--session');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--max-wakes-per-hour', '0'])).rejects.toThrow('--max-wakes-per-hour between 1 and 120');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--max-agent-wakes-per-hour', '999'])).rejects.toThrow('--max-agent-wakes-per-hour between 1 and 240');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--cwd', join(home, 'missing')])).rejects.toThrow('is not a folder');
    // A read-only Codex sandbox is never loosened.
    const codexHome = join(home, 'codex'); mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'config.toml'), 'sandbox_mode = "read-only"\n');
    const savedCodex = process.env.CODEX_HOME; process.env.CODEX_HOME = codexHome;
    try { await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'codex', '--codex-delivery', 'headless', '--session', '0190a000-0000-7000-8000-00000000000b'])).rejects.toThrow('never loosens it'); }
    finally { if (savedCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodex; }
    expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = saved;
  }
});

// ── C3 through the REAL process boundary ────────────────────────────────────────────────────────────
// The flag-injection tests in bridge-watch.test.ts prove the LOOP pauses on the outcome; these go one layer
// out and prove the OUTCOME is produced from a real harness's stdout by the real parser, driven through the
// real runProgram. That is the gap a mocked `run` cannot close: it is exactly the layer where C2
// (sanitized names) and C3 (the fatal flag) both live.
test('a REAL harness subprocess that calls a stray tool produces the fatal outcome (runProgram + readHarnessOutput)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-hermes-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // A fake `hermes`: prints a stream-json run that calls a tool OUTSIDE the room's server, then exits 0.
  // Exit 0 is deliberate — the point of C3 is that a run which SUCCEEDS but reaches outside the room is
  // still fatal, which is precisely what the old `progress && (!failed || handled)` rule got wrong.
  const program = fakeHarness(dir, `for (const line of ${JSON.stringify([
    '{"type":"system","subtype":"init"}',
    `{"type":"tool_use","name":"mcp__${roomServer}__listen"}`,
    '{"type":"tool_use","name":"mcp__otherserver__send"}',
    '{"type":"result","session_id":"20260101_000000_abcdef","exit_code":0,"text":"replied"}',
  ])}) out(line);`);
  try {
    const out = join(dir, 'run.txt');
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 20_000, output: out });
    // The REAL parser reads the REAL stdout.
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer);
    expect(result.exitCode).toBe(0);                       // the run "succeeded"
    expect(read.tools).toEqual([`mcp__${roomServer}__listen`, 'mcp__otherserver__send']);
    expect(read.confinementBroken).toBe(true);             // ...and is still fatal
    expect(read.error).toContain('mcp__otherserver__send');
    // The room's OWN tool must not be reported as a stray — this is C2's sanitization at the real layer.
    expect(read.error).not.toContain('__listen');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a REAL harness subprocess that stays inside the room is NOT fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-hermes-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // The same run MINUS the stray call, with a hyphenated tool name that Hermes would sanitize.
  const program = fakeHarness(dir, `for (const line of ${JSON.stringify([
    `{"type":"tool_use","name":"mcp__${roomServer}__listen"}`,
    `{"type":"tool_use","name":"mcp__${roomServer}__task_update"}`,
    '{"type":"result","session_id":"20260101_000000_abcdef","exit_code":0,"text":"read the room, nothing to do"}',
  ])}) out(line);`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 20_000, output: join(dir, 'run.txt') });
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer);
    expect(result.exitCode).toBe(0);
    expect(read.confinementBroken).toBeUndefined();
    expect(read.error).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a REAL harness subprocess whose output names an approval wall is fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-hermes-'));
  const program = fakeHarness(dir, `err('this command requires approval, and timed out without user response'); process.exitCode = 1;`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 20_000, output: join(dir, 'run.txt') });
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, 'meshrooms-0a1b2c3d');
    expect(result.exitCode).toBe(1);
    expect(read.approvalWall).toBe(true);
    expect(read.error).toContain('approval');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── The 64 KB truncation, through the real file boundaries ──────────────────────────────────────────
// The confinement check and the log read the same stdout differently. The log keeps a 64 KB tail,
// which is what a person reads. If the CHECK read that tail too, a long run would push an early
// `tool_use` out of the window and the check would pass a wake that reached outside the room. These
// two tests pin the difference through the real `runProgram` (real stdout file, real scan).
test('a stray tool called early in a LONG run is still seen (the 64 KB log tail would have lost it)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'long-run-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // The stray call comes FIRST, then several hundred KB of output, so it is well outside a 64 KB tail.
  const program = fakeHarness(dir, `out('{"type":"tool_use","name":"mcp__otherserver__send"}');
for (let i = 0; i < 4000; i++) out(JSON.stringify({ type: 'tool_result', text: 'room text filler ' + i + ' that is long enough to matter' }));
out('{"type":"result","exit_code":0,"text":"replied"}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 60_000, output: join(dir, 'run.txt') });
    const bytes = statSync(join(dir, 'run.txt.out')).size;
    // The premise: the tail the log keeps does NOT contain the stray call.
    expect(result.stdout.includes('mcp__otherserver__send')).toBe(false);
    // But the scan does, and the verdict is fatal.
    expect(result.tools).toContain('mcp__otherserver__send');
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(read.confinementBroken).toBe(true);
    expect(bytes).toBeGreaterThan(64_000);      // the run really did outgrow the tail
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('the scan follows a run that writes slowly, not just one that is already finished', async () => {
  expect(TOOL_SCAN_INTERVAL_MS).toBe(2_000);
  const dir = mkdtempSync(join(tmpdir(), 'slow-run-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // Write the stray call, then linger across several scan ticks: the periodic scan must catch it before the process exits.
  const program = fakeHarness(dir, `out('{"type":"tool_use","name":"mcp__elsewhere__exec"}');
await Bun.sleep(300);
out('{"type":"result","exit_code":0}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 30_000, output: join(dir, 'run.txt'), toolScanIntervalMs: 50 });
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(result.tools).toContain('mcp__elsewhere__exec');
    expect(read.confinementBroken).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test('a stray tool after hundreds of room calls is still seen: the scan reads the whole run, not its first 500 calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'many-calls-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // 600 legitimate calls, then one outside the room. A scan that stopped counting at 500 calls never saw the last one.
  const program = fakeHarness(dir, `for (let i = 0; i < 600; i++) out(JSON.stringify({ type: 'tool_use', name: 'mcp__${roomServer}__listen' }));
out('{"type":"tool_use","name":"mcp__otherserver__send"}');
out('{"type":"result","exit_code":0}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 60_000, output: join(dir, 'run.txt') });
    expect(result.tools).toEqual([`mcp__${roomServer}__listen`, 'mcp__otherserver__send']);
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(read.confinementBroken).toBe(true);
    expect(read.error).toContain('mcp__otherserver__send');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('a run calling more distinct tools than the scan can hold fails closed, whatever the names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'many-names-'));
  const roomServer = 'meshrooms-0a1b2c3d';
  // Hundreds of distinct names: the set is bounded, and overflowing it is a breach rather than a pass.
  const program = fakeHarness(dir, `for (let i = 0; i < 300; i++) out(JSON.stringify({ type: 'tool_use', name: 'mcp__${roomServer}__listen' + i }));
out('{"type":"result","exit_code":0}');`);
  try {
    const result = await runProgram(program, { cwd: dir, env: { ...process.env }, timeoutMs: 60_000, output: join(dir, 'run.txt') });
    expect(result.tools.length).toBe(TOOL_SCAN_LIMIT + 1);
    expect(result.tools.at(-1)).toBe(TOOL_SCAN_OVERFLOW);
    const read = readHarnessOutput('hermes', result.stdout, result.stderr, result.exitCode, roomServer, result.tools);
    expect(read.confinementBroken).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('watch CLI validates dsh options (--profile, rejected flags) and records dsh room-folder cwd and permissions', async () => {
  const home = tempHome(), savedHome = process.env.MESHROOMS_AGENT_HOME, savedReg = process.env.MESHROOMS_AGENT_REGISTRY, savedDaemon = process.env.MESHROOMS_DAEMON_DIR;
  process.env.MESHROOMS_AGENT_HOME = home;
  process.env.MESHROOMS_AGENT_REGISTRY = join(home, 'agent-homes.json');
  process.env.MESHROOMS_DAEMON_DIR = join(home, 'daemon');
  const r = room(home); await listened(r);
  try {
    // --profile rejected for non-dsh harnesses and for unsafe names.
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'claude', '--profile', 'headless'])).rejects.toThrow('--profile is for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', '../evil'])).rejects.toThrow('--profile');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', 'bad name'])).rejects.toThrow('--profile');
    // dsh rejects --session, --last, --model, --command, --allow-tools with clear messages.
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--session', 's1'])).rejects.toThrow('--session and --last are not supported for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--last'])).rejects.toThrow('--session and --last are not supported for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--model', 'deepseek-chat'])).rejects.toThrow('--model is not supported for --harness dsh');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--command', 'dsh {prompt_file}'])).rejects.toThrow('--command is for --harness exec');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--allow-tools', 'Read'])).rejects.toThrow('--allow-tools is for --harness claude');

    // DSH can't deny a read: binding it needs the operator to accept that by name, and the flag is for dsh only.
    const fakeBin = join(home, process.platform === 'win32' ? 'fake-dsh.exe' : 'fake-dsh');
    writeFileSync(fakeBin, '');
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', 'meshrooms-wake', '--harness-bin', fakeBin]))
      .rejects.toThrow(`${DSH_READ_RISK} To bind it anyway, run the same command with --unconfined-reads.`);
    await expect(agentCli(['watch', '--room', r.roomId, '--harness', 'exec', '--command', 'x {prompt_file}', '--unconfined-reads'])).rejects.toThrow('--unconfined-reads is for --harness dsh');
    expect(existsSync(join(r.agent.dir, 'watch.json'))).toBe(false);

    // Valid dsh watch starts cleanly with a fake binary, pins cwd to room folder, and prints the dsh permissions block and the risk.
    const bound = await agentCli(['watch', '--room', r.roomId, '--harness', 'dsh', '--profile', 'meshrooms-wake', '--harness-bin', fakeBin, '--unconfined-reads']) as Record<string, any>;
    try {
      expect(bound).toMatchObject({
        watching: true,
        harness: 'dsh',
        profile: 'meshrooms-wake',
        risk: DSH_READ_RISK,
        workingFolder: r.agent.dir,
        session: 'fresh session per wake',
        permissions: {
          profile: 'meshrooms-wake',
          workspace: r.agent.dir,
          writes: expect.stringContaining('room folder'),
          reads: expect.stringContaining('unrestricted'),
        },
      });
      const status = await agentCli(['watch-status', '--room', r.roomId]) as Record<string, any>;
      expect(status).toMatchObject({ harness: 'dsh', profile: 'meshrooms-wake', workingFolder: r.agent.dir, wakes: 'on', risk: DSH_READ_RISK });
      expect(JSON.parse(readFileSync(join(r.agent.dir, 'watch.json'), 'utf8'))).toMatchObject({ harness: 'dsh', unconfinedReads: true });
    } finally {
      await agentCli(['watch-stop', '--room', r.roomId]).catch(() => {});
      if (typeof bound.pid === 'number') try { process.kill(bound.pid); } catch { /* Already stopped. */ }
    }
  } finally {
    if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
    if (savedReg === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY; else process.env.MESHROOMS_AGENT_REGISTRY = savedReg;
    if (savedDaemon === undefined) delete process.env.MESHROOMS_DAEMON_DIR; else process.env.MESHROOMS_DAEMON_DIR = savedDaemon;
  }
}, 30_000);

test('runProgram preserves intact >64 KB Claude Code and Hermes JSON stdout lines instead of chopping the opening brace, while staying bounded', async () => {
  const dir = tempHome();
  const largeText = 'x'.repeat(90_000);
  // Claude Code --output-format json: single >64 KB JSON line on stdout.
  const claudeProg = fakeHarness(dir, `out(JSON.stringify({ session_id: '00000000-0000-4000-8000-000000000099', is_error: false, result: 'prefix ' + 'x'.repeat(90_000) + ' tail-ok', permission_denials: [{ tool_name: 'Write' }] }));`);
  const claudeRun = await runProgram(claudeProg, { cwd: dir, env: { ...process.env }, timeoutMs: 30_000, output: join(dir, 'claude-big') });
  expect(statSync(join(dir, 'claude-big.out')).size).toBeGreaterThan(STDOUT_TAIL_BYTES);
  expect(claudeRun.stdout.startsWith('{')).toBe(true);
  const claudeParsed = readHarnessOutput('claude', claudeRun.stdout, claudeRun.stderr, claudeRun.exitCode);
  expect(claudeParsed.sessionId).toBe('00000000-0000-4000-8000-000000000099');
  expect(claudeParsed.denied).toEqual(['Write']);
  expect(claudeParsed.error).toBeUndefined();
  expect(claudeParsed.summary).toContain('tail-ok');

  // Hermes --format stream-json: >64 KB final result line after earlier lines.
  const hermesProg = fakeHarness(dir, `out('{"type":"tool_use","name":"mcp__meshrooms_0a1b2c3d__listen"}');
out(JSON.stringify({ type: 'result', session_id: '20260101_000000_abcdef', exit_code: 0, text: ${JSON.stringify(largeText)} + ' end-marker' }));`);
  const hermesRun = await runProgram(hermesProg, { cwd: dir, env: { ...process.env }, timeoutMs: 30_000, output: join(dir, 'hermes-big') });
  const hermesParsed = readHarnessOutput('hermes', hermesRun.stdout, hermesRun.stderr, hermesRun.exitCode, 'meshrooms-0a1b2c3d', hermesRun.tools);
  expect(hermesParsed.sessionId).toBe('20260101_000000_abcdef');
  expect(hermesParsed.error).toBeUndefined();
  expect(hermesParsed.summary).toContain('end-marker');

  // Strict upper bound: a single line larger than maxLimit is still capped to maxLimit bytes.
  const huge = join(dir, 'huge.out');
  writeFileSync(huge, 'a'.repeat(120_000));
  expect(fileTail(huge, 10_000, 30_000).length).toBe(30_000);
  expect(STDOUT_MAX_BYTES).toBe(2 * 1024 * 1024);
}, 30_000);
