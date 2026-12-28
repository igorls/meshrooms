import { expect, test } from 'bun:test';
import type { RunSync } from './agent-watch';
import { SESSION_OLDER_MS, findSessionProcess, parsePsStarts, parseWindowsStarts, pickSessionProcess, processName, startedProcesses, startedProcessesLater, type StartedProcess } from './session-process';

const T = Date.UTC(2026, 11, 4, 6, 29, 10), seconds = (n: number) => n * 1000, hours = (n: number) => n * 3_600_000;
/** A listing from a chain, nearest first: `[name, how long before the listener it started]`. The listener is pid 100. */
function chain(...ancestors: [name: string, olderMs: number][]): StartedProcess[] {
  const rows: StartedProcess[] = [{ pid: 100, ppid: ancestors.length ? 101 : 1, started: T, name: 'bun.exe' }];
  ancestors.forEach(([name, olderMs], i) => rows.push({ pid: 101 + i, ppid: i + 1 < ancestors.length ? 102 + i : 1, started: T - olderMs, name }));
  return rows;
}

test('the session is the nearest ancestor that is no shell and was running before the command: the measured chains', () => {
  // Claude Code on Windows, from its Bash tool and from its PowerShell tool: the wrappers start with the command.
  expect(pickSessionProcess(chain(['bash.exe', 0], ['bash.exe', 0], ['bash.exe', 200], ['claude.exe', seconds(4112)], ['Code - Insiders.exe', hours(156)]), 100)).toEqual({ pid: 104, name: 'claude.exe' });
  expect(pickSessionProcess(chain(['pwsh.exe', 100], ['cmd.exe', 150], ['claude.exe', seconds(1432)], ['Code - Insiders.exe', hours(156)]), 100)).toEqual({ pid: 103, name: 'claude.exe' });
  // Antigravity on Windows and on macOS: the app's language server hosts every conversation, so it is what can be told.
  expect(pickSessionProcess(chain(['powershell.exe', seconds(1)], ['language_server.exe', seconds(20_000)], ['Antigravity.exe', seconds(20_060)]), 100)).toEqual({ pid: 102, name: 'language_server.exe' });
  expect(pickSessionProcess(chain(['/bin/zsh', 300], ['/Applications/Antigravity.app/Contents/Resources/language_server', hours(20)], ['/Applications/Antigravity.app/Contents/MacOS/Antigravity', hours(20)], ['/sbin/launchd', hours(300)]), 100))
    .toEqual({ pid: 102, name: 'language_server' });
  // Claude Code in a terminal: the terminal's own shell is older than the session and sits above it.
  expect(pickSessionProcess(chain(['/bin/zsh', 100], ['claude', hours(2)], ['-zsh', hours(30)], ['login', hours(30)]), 100)).toEqual({ pid: 102, name: 'claude' });
  // Started by hand in a terminal: what hosts that terminal's shell.
  expect(pickSessionProcess(chain(['-zsh', hours(3)], ['login', hours(3)], ['Terminal', hours(90)]), 100)).toEqual({ pid: 102, name: 'login' });
});

test('a process that started with the command is a wrapper, whatever it is called; one that is older counts', () => {
  // A launcher nobody listed (it runs the command and ends with it): too young to be the session.
  expect(pickSessionProcess(chain(['uv', 400], ['node', seconds(2)], ['codex', hours(5)]), 100)).toEqual({ pid: 103, name: 'codex' });
  expect(pickSessionProcess(chain(['codex-sandbox', SESSION_OLDER_MS - 1], ['codex', SESSION_OLDER_MS]), 100)).toEqual({ pid: 102, name: 'codex' });
  // A session that asked for its listen within seconds of starting is passed over for what hosts it: later than the
  // session ends, never sooner.
  expect(pickSessionProcess(chain(['bash', 0], ['claude', seconds(3)], ['-zsh', hours(1)], ['tmux: server', hours(40)]), 100)).toEqual({ pid: 104, name: 'tmux: server' });
  // Shells, console hosts and one-command wrappers never count, however old (a harness may keep one shell and restart it).
  for (const name of ['bash', 'zsh', '-zsh', 'fish', 'sh', 'cmd.exe', 'pwsh.exe', 'PowerShell.exe', 'conhost.exe', 'OpenConsole.exe', 'sudo', 'env', 'sandbox-exec', 'bun', 'C:\\Program Files\\Git\\bin\\bash.exe'])
    expect(pickSessionProcess(chain([name, hours(9)], ['claude', hours(10)]), 100)).toEqual({ pid: 102, name: 'claude' });
  expect(processName('C:\\Program Files\\Git\\usr\\bin\\BASH.EXE')).toBe('bash');
  expect(processName('-zsh')).toBe('zsh');
});

test('whatever is unclear picks nothing', () => {
  // Nothing but shells up to the system's first process, by its pid or by its name (a container's init is not pid 1 in the listing of a sandbox).
  expect(pickSessionProcess(chain(['bash', 0], ['sh', hours(1)]), 100)).toBeUndefined();
  expect(pickSessionProcess(chain(['bash', 0], ['systemd', hours(99)], ['kthreadd', hours(99)]), 100)).toBeUndefined();
  expect(pickSessionProcess(chain(['zsh', 0], ['/sbin/launchd', hours(99)], ['kernel_task', hours(99)]), 100)).toBeUndefined();
  // The listener isn't in the listing, or its parent already ended.
  expect(pickSessionProcess(chain(['bash', 0], ['claude', hours(1)]), 999)).toBeUndefined();
  expect(pickSessionProcess([{ pid: 100, ppid: 4321, started: T, name: 'bun' }], 100)).toBeUndefined();
  // Windows keeps a dead parent's pid on its children: a "parent" that started after its child is another program.
  const reused = chain(['bash.exe', 0], ['notepad.exe', -seconds(30)], ['claude.exe', hours(1)]);
  expect(pickSessionProcess(reused, 100)).toBeUndefined();
  // A process that names itself as its parent, and a chain longer than any real one.
  expect(pickSessionProcess([{ pid: 100, ppid: 100, started: T, name: 'bun' }], 100)).toBeUndefined();
  expect(pickSessionProcess(chain(...Array.from({ length: 14 }, (): [string, number] => ['bash', 0]), ['claude', hours(1)]), 100)).toBeUndefined();
});

test('one listing of every process, read the same way on each system', () => {
  const ps = [
    '    1     0 Mon Nov 24 13:22:12 2026 /sbin/launchd',
    ' 4412     1 Thu Dec  3 09:05:18 2026 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    ' 7781  4412 Fri Dec  4 03:05:18 2026 claude',
    ' 9120  7781 Fri Dec  4 06:29:10 2026 -zsh',
    'garbage that is not a row',
    ' 9121  9120 Fri Foo  4 06:29:10 2026 bun',
    '',
  ].join('\n');
  expect(parsePsStarts(ps)).toEqual([
    { pid: 1, ppid: 0, started: Date.UTC(2026, 10, 24, 13, 22, 12), name: '/sbin/launchd' },
    { pid: 4412, ppid: 1, started: Date.UTC(2026, 11, 3, 9, 5, 18), name: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron' },
    { pid: 7781, ppid: 4412, started: Date.UTC(2026, 11, 4, 3, 5, 18), name: 'claude' },
    { pid: 9120, ppid: 7781, started: Date.UTC(2026, 11, 4, 6, 29, 10), name: '-zsh' },
  ]);
  const windows = ['0 0 2026-11-24T13:22:12.8150000Z System Idle Process', '64844 45468 2026-11-27T19:00:57.6550000Z Code - Insiders.exe', '67244 76532 2026-12-04T06:05:18.1000000Z claude.exe', '12 4 not-a-date odd.exe', ''].join('\r\n');
  expect(parseWindowsStarts(windows)).toEqual([
    { pid: 0, ppid: 0, started: Date.parse('2026-11-24T13:22:12.815Z'), name: 'System Idle Process' },
    { pid: 64844, ppid: 45468, started: Date.parse('2026-11-27T19:00:57.655Z'), name: 'Code - Insiders.exe' },
    { pid: 67244, ppid: 76532, started: Date.parse('2026-12-04T06:05:18.100Z'), name: 'claude.exe' },
  ]);

  const calls: string[] = [];
  const run = (out: string): RunSync => file => { calls.push(file); return out; };
  expect(startedProcesses(run(windows), 'win32')).toHaveLength(3);
  expect(startedProcesses(run(ps), 'darwin')).toHaveLength(4);
  expect(startedProcesses(run(ps), 'linux')).toHaveLength(4);
  expect(calls).toEqual(['powershell', 'ps', 'ps']);
});

test('a look that fails, is denied or times out twice finds no session process; one timeout is tried again', () => {
  const failing = (code: string, times = Infinity): { run: RunSync; calls: () => number } => {
    let calls = 0;
    return { calls: () => calls, run: () => { if (calls++ < times) throw Object.assign(new Error(code), { code }); return ' 100 101 Fri Dec  4 06:29:10 2026 bun\n 101 1 Fri Dec  4 03:05:18 2026 claude'; } };
  };
  for (const code of ['ENOENT', 'EACCES', 'EPERM']) {
    const denied = failing(code);
    expect(startedProcesses(denied.run, 'linux')).toBeUndefined();
    expect(denied.calls()).toBe(1);
  }
  const slow = failing('ETIMEDOUT');
  expect(startedProcesses(slow.run, 'win32')).toBeUndefined();
  expect(slow.calls()).toBe(2);
  const once = failing('ETIMEDOUT', 1);
  expect(startedProcesses(once.run, 'linux')).toHaveLength(2);
  expect(findSessionProcess(100, () => startedProcesses(failing('ETIMEDOUT', 1).run, 'linux'))).toEqual({ pid: 101, name: 'claude' });
  expect(findSessionProcess(100, () => undefined)).toBeUndefined();
});

test('the listing without holding the caller lists this process with its parent', async () => {
  const listed = await startedProcessesLater();
  expect(listed).toBeDefined();
  expect(listed!.find(row => row.pid === process.pid)).toMatchObject({ ppid: process.ppid, started: expect.any(Number) });
}, 30_000);
