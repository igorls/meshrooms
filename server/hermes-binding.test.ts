/**
 * The per-room Hermes binding check. These are the properties that keep a wake confined to ITS room, so
 * they are asserted rather than assumed: a wrong binding is exactly the failure where the wake looks
 * correct and acts somewhere else.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  duplicateMcpServerKey, ensureHermesMcpBinding, hermesBindingProblem, hermesBindingSnippet, hermesConfigPath,
  hermesMcpAddArgs, inspectHermesBinding, readMcpServerArgs, roomToolsetName, runHermesMcpCli,
  type HermesCliResult, type HermesProgram,
} from './hermes-binding';
import { HERMES_EXPECTED_TOOLS, hermesToolsProblem, resolveProgram } from './agent-watch';

const ROOM_A = '11111111-2222-4333-8444-555555555555';
const ROOM_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
// A synthetic agent home. NOT a real one: the repo feeds a public mirror, and the gate flags a
// machine-local user path and any real agent name, so both are avoided deliberately here.
const HOME = 'AGENT_HOME';
// A stand-in for a user's home. Not a real path: the privacy gate flags the SHAPE of a machine-local
// user path, so a literal one here would be a hit in the gate even inside a test.
const FAKE_HOME = '/x/h';
const CUSTOM_HERMES_HOME = '/y/hermes';   // a placeholder, never a real machine path

/** A config with two rooms bound correctly, indented the way a real config is. */
const twoRoomConfig = `
agent:
  max_turns: 200
mcp_servers:
  ${roomToolsetName(ROOM_A)}:
    command: /usr/local/bin/bun
    args:
      - /repo/server/agent-cli.ts
      - mcp
      - --room
      - ${ROOM_A}
      - --agent-home
      - ${HOME}
      - --wake-dir
      - /tmp/wake-a
    enabled: true
  ${roomToolsetName(ROOM_B)}:
    command: /usr/local/bin/bun
    args: [/repo/server/agent-cli.ts, mcp, --room, ${ROOM_B}, --agent-home, ${HOME}, --wake-dir, /tmp/wake-b]
    enabled: true
memory:
  memory_enabled: true
`;

describe('the room toolset name', () => {
  test('is per room, derived from the room id', () => {
    expect(roomToolsetName(ROOM_A)).toBe('meshrooms-11111111');
    expect(roomToolsetName(ROOM_B)).toBe('meshrooms-aaaaaaaa');
    expect(roomToolsetName(ROOM_A)).not.toBe(roomToolsetName(ROOM_B));
  });

  test('passes the reserved-prefix rule that refuses mcp- and hermes-', () => {
    // The server name must be usable as a toolset name, so it cannot start with either reserved prefix.
    for (const room of [ROOM_A, ROOM_B]) {
      const name = roomToolsetName(room);
      expect(name.startsWith('mcp-')).toBe(false);
      expect(name.startsWith('hermes-')).toBe(false);
      expect(name).toBe(name.toLowerCase());
    }
  });
});

describe('two rooms, two entries: each binds to its own room', () => {
  test('room A reads room A args, and room B reads room B args', () => {
    const a = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_A));
    const b = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_B));
    expect(a.problem).toBeUndefined();
    expect(b.problem).toBeUndefined();
    expect(a.args).toContain(ROOM_A);
    expect(a.args).not.toContain(ROOM_B);
    expect(b.args).toContain(ROOM_B);
    expect(b.args).not.toContain(ROOM_A);
  });

  test('BLOCK-style args parse (the - list form)', () => {
    // The two styles are separate cases on purpose: a hand-rolled reader can easily handle one and
    // silently mishandle the other, which is exactly what an earlier version of this did.
    const a = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_A))!.args!;
    expect(a[0]).toBe('/repo/server/agent-cli.ts');
    expect(a.slice(2, 4)).toEqual(['--room', ROOM_A]);
    expect(a.at(-1)).toBe('/tmp/wake-a');
  });

  test('FLOW-style args parse (the [a, b] form)', () => {
    const b = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_B))!.args!;
    expect(b[0]).toBe('/repo/server/agent-cli.ts');
    expect(b.slice(2, 4)).toEqual(['--room', ROOM_B]);
    expect(b.at(-1)).toBe('/tmp/wake-b');
  });

  test('quoted block items keep their value and lose the quotes', () => {
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}:\n    args:\n      - "/path with spaces/agent-cli.ts"\n      - mcp\n      - '--room'\n      - ${ROOM_A}\n      - --agent-home\n      - ${HOME}\n`;
    const r = readMcpServerArgs(config, roomToolsetName(ROOM_A));
    expect(r.problem).toBeUndefined();
    expect(r.args![0]).toBe('/path with spaces/agent-cli.ts');
    expect(r.args![2]).toBe('--room');
    expect(hermesBindingProblem(r.args, ROOM_A, HOME)).toBeUndefined();
  });

  test('both entries pass their own room check', () => {
    const a = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_A))!.args!;
    const b = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_B))!.args!;
    expect(hermesBindingProblem(a, ROOM_A, HOME)).toBeUndefined();
    expect(hermesBindingProblem(b, ROOM_B, HOME)).toBeUndefined();
  });
});

describe('a wake is refused when the binding is wrong', () => {
  test('a mismatched --room is refused, naming both rooms', () => {
    // The attack this closes: watcher A names room B's server, so room B's message wakes an agent whose
    // tools act in room B. The room text is untrusted, so this must fail closed.
    const b = readMcpServerArgs(twoRoomConfig, roomToolsetName(ROOM_B))!.args!;
    const problem = hermesBindingProblem(b, ROOM_A, HOME);
    expect(problem).toContain('--room');
    expect(problem).toContain(ROOM_B);
    expect(problem).toContain(ROOM_A);
  });

  test('a missing entry is refused', () => {
    const r = readMcpServerArgs(twoRoomConfig, 'meshrooms-deadbeef');
    expect(r.args).toBeUndefined();
    expect(r.problem).toContain('no `mcp_servers.meshrooms-deadbeef` entry');
    expect(hermesBindingProblem(undefined, ROOM_A, HOME)).toContain('could not be read');
  });

  test('a missing --agent-home is refused, because Hermes filters the env', () => {
    const args = ['--room', ROOM_A, '--wake-dir', '/tmp/w'];
    expect(hermesBindingProblem(args, ROOM_A, HOME)).toContain('--agent-home');
  });

  test('a wrong --agent-home is refused', () => {
    const args = ['--room', ROOM_A, '--agent-home', '/other/agents'];
    expect(hermesBindingProblem(args, ROOM_A, HOME)).toContain('/other/agents');
  });

  test('an entry with no args is refused', () => {
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}:\n    command: bun\n    enabled: true\n`;
    const r = readMcpServerArgs(config, roomToolsetName(ROOM_A));
    expect(hermesBindingProblem(r.args, ROOM_A, HOME)).toContain('no args');
  });
});

describe('an unreadable config fails CLOSED, never open', () => {
  test('no mcp_servers section is a problem, not a pass', () => {
    const r = readMcpServerArgs('agent:\n  max_turns: 200\n', roomToolsetName(ROOM_A));
    expect(r.args).toBeUndefined();
    expect(r.problem).toContain('no top-level `mcp_servers:`');
  });

  test('truncated YAML yields a problem, never an accidental match', () => {
    // What a half-parser must never do is invent an entry. Anything unparsable is "missing".
    for (const bad of ['', 'mcp_servers:\n', 'mcp_servers:\n  other:\n    args: [a]', '  mcp_servers:\n    x: y\n']) {
      expect(readMcpServerArgs(bad, roomToolsetName(ROOM_A)).problem).toBeDefined();
    }
  });

  test('a nested key of the same name is not mistaken for the top-level section', () => {
    const config = `agent:\n  mcp_servers:\n    ${roomToolsetName(ROOM_A)}:\n      args: [--room, ${ROOM_A}]\n`;
    expect(readMcpServerArgs(config, roomToolsetName(ROOM_A)).problem).toContain('no top-level');
  });

  test('the section ends at the next top-level key, so a same-named server elsewhere is not picked up', () => {
    const config = `mcp_servers:\n  other:\n    args: [x]\nagent:\n  max_turns: 1\n${roomToolsetName(ROOM_A)}:\n  args: [--room, ${ROOM_A}]\n`;
    expect(readMcpServerArgs(config, roomToolsetName(ROOM_A)).problem).toBeDefined();
  });

  test('a name that is a prefix of another entry does not match it', () => {
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}-extra:\n    args: [--room, ${ROOM_A}]\n`;
    expect(readMcpServerArgs(config, roomToolsetName(ROOM_A)).problem).toBeDefined();
  });
});

describe('the snippet the watcher prints', () => {
  test('carries the room, the agent home and the wake dir', () => {
    const s = hermesBindingSnippet('meshrooms-11111111', ROOM_A, HOME, '/repo/server/agent-cli.ts', '/tmp/w');
    expect(s).toContain('mcp_servers:');
    expect(s).toContain('meshrooms-11111111:');
    expect(s).toContain(ROOM_A);
    expect(s).toContain(HOME);
    expect(s).toContain('/tmp/w');
    // It must be pasteable as-is: one entry, correctly indented under the section.
    expect(s.split('\n')[1]).toBe('  meshrooms-11111111:');
  });
});

describe('I1: a repeated flag is refused, because two readers can disagree', () => {
  test('a duplicated --room is refused rather than interpreted', () => {
    // The bug this closes: the check read flags FIRST-wins (indexOf) while the server reads them
    // LAST-wins, so `--room A ... --room B` passed the check for A and was pinned to B by the server.
    const args = ['mcp', '--room', ROOM_A, '--agent-home', HOME, '--wake-dir', '/w', '--room', ROOM_B];
    const problem = hermesBindingProblem(args, ROOM_A, HOME);
    expect(problem).toContain('more than once');
    expect(problem).toContain('--room');
  });

  test('a duplicated --agent-home is refused too', () => {
    const args = ['mcp', '--room', ROOM_A, '--agent-home', HOME, '--agent-home', '/other'];
    expect(hermesBindingProblem(args, ROOM_A, HOME)).toContain('more than once');
  });

  test('a single occurrence of each flag still passes', () => {
    const args = ['mcp', '--room', ROOM_A, '--agent-home', HOME, '--wake-dir', '/w'];
    expect(hermesBindingProblem(args, ROOM_A, HOME)).toBeUndefined();
  });
});

describe('the wake folder is part of the binding', () => {
  test('a different --wake-dir is refused when the watcher knows its own', () => {
    const args = ['mcp', '--room', ROOM_A, '--agent-home', HOME, '--wake-dir', '/elsewhere'];
    expect(hermesBindingProblem(args, ROOM_A, HOME, '/w')).toContain('/elsewhere');
  });

  test('a matching --wake-dir passes, and omitting it is allowed (the server derives it)', () => {
    expect(hermesBindingProblem(['mcp', '--room', ROOM_A, '--agent-home', HOME, '--wake-dir', '/w'], ROOM_A, HOME, '/w')).toBeUndefined();
    expect(hermesBindingProblem(['mcp', '--room', ROOM_A, '--agent-home', HOME], ROOM_A, HOME, '/w')).toBeUndefined();
  });
});

describe('I2: the config path honours HERMES_HOME', () => {
  test('HERMES_HOME wins over the default home', () => {
    expect(hermesConfigPath({ HERMES_HOME: CUSTOM_HERMES_HOME }, FAKE_HOME)).toBe(join(CUSTOM_HERMES_HOME, 'config.yaml'));
  });
  test('an unset or blank HERMES_HOME falls back to the home folder', () => {
    expect(hermesConfigPath({}, FAKE_HOME)).toBe(join(FAKE_HOME, '.hermes', 'config.yaml'));
    expect(hermesConfigPath({ HERMES_HOME: '   ' }, FAKE_HOME)).toBe(join(FAKE_HOME, '.hermes', 'config.yaml'));
  });
});

describe('I6: a duplicated entry is refused, because the parser last-wins silently', () => {
  test('two entries for the same server name are refused', () => {
    // MEASURED: Bun.YAML.parse returns the SECOND silently, and Python's yaml does the same, so
    // neither can report the ambiguity. Two entries is ambiguous intent, not a value to pick.
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}:\n    args: [a]\n  ${roomToolsetName(ROOM_A)}:\n    args: [b]\n`;
    expect(duplicateMcpServerKey(config, roomToolsetName(ROOM_A))).toBe(true);
    const r = readMcpServerArgs(config, roomToolsetName(ROOM_A));
    expect(r.problem).toContain('more than once');
  });

  test('a single entry is not flagged, and the same name NESTED deeper does not count', () => {
    const single = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}:\n    args: [a]\n`;
    expect(duplicateMcpServerKey(single, roomToolsetName(ROOM_A))).toBe(false);
    const nested = `mcp_servers:\n  other:\n    ${roomToolsetName(ROOM_A)}:\n      args: [a]\n`;
    expect(duplicateMcpServerKey(nested, roomToolsetName(ROOM_A))).toBe(false);
  });
});

describe('I6: anchors, merges and mixed types behave predictably', () => {
  test('an alias is resolved, and its merged args are validated', () => {
    // MEASURED: Bun.YAML.parse resolves the anchor, so the args ARE checked — this documents that
    // rather than assuming it is a hole.
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}: &a\n    args: [x]\n  ${roomToolsetName(ROOM_B)}: *a\n`;
    const b = readMcpServerArgs(config, roomToolsetName(ROOM_B));
    expect(b.problem).toBeUndefined();
    expect(b.args).toEqual(['x']);
    // ...and that shared, wrong args set is then refused for room B.
    expect(hermesBindingProblem(b.args, ROOM_B, HOME)).toContain('--room');
  });

  test('an args list containing a non-string is refused', () => {
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}:\n    args: [x, 1, true]\n`;
    expect(readMcpServerArgs(config, roomToolsetName(ROOM_A)).problem).toContain('not a list of strings');
  });

  test('args that is not a list at all is refused', () => {
    const config = `mcp_servers:\n  ${roomToolsetName(ROOM_A)}:\n    args: hello\n`;
    expect(readMcpServerArgs(config, roomToolsetName(ROOM_A)).problem).toContain('not a list of strings');
  });
});

describe('Windows paths, YAML quoting and CRLF robustness', () => {
  test('hermesBindingSnippet round-trips Windows paths with spaces, backslashes, colons and YAML metacharacters', () => {
    const serverName = roomToolsetName(ROOM_A);
    const launcher = 'C:\\Users\\Jane Doe\\.meshrooms\\bin\\meshrooms.js';
    const agentHome = 'C:\\Users\\Jane Doe\\.meshrooms\\agents';
    const wakeDir = `C:\\Users\\Jane Doe\\.meshrooms\\agents\\browser-agents\\${ROOM_A}\\wake`;
    const snippet = hermesBindingSnippet(serverName, ROOM_A, agentHome, launcher, wakeDir);

    const parsed = Bun.YAML.parse(snippet) as { mcp_servers: Record<string, { args: string[] }> };
    expect(parsed.mcp_servers[serverName].args).toEqual([
      launcher, 'mcp', '--room', ROOM_A, '--agent-home', agentHome, '--wake-dir', wakeDir,
    ]);

    const read = readMcpServerArgs(snippet, serverName);
    expect(read.problem).toBeUndefined();
    expect(hermesBindingProblem(read.args, ROOM_A, agentHome, wakeDir, 'win32')).toBeUndefined();

    // Special YAML flow/scalar characters (colons, hashes, brackets, braces, quotes, commas) also survive intact.
    const trickyWake = 'C:\\Users\\Jane Doe\\dir #1 [a], {b}: "q" \'s\'\\wake';
    const trickySnippet = hermesBindingSnippet(serverName, ROOM_A, agentHome, launcher, trickyWake);
    const trickyRead = readMcpServerArgs(trickySnippet, serverName);
    expect(trickyRead.problem).toBeUndefined();
    expect(trickyRead.args).toContain(trickyWake);
    expect(hermesBindingProblem(trickyRead.args, ROOM_A, agentHome, trickyWake, 'win32')).toBeUndefined();
  });

  test('hermesBindingProblem normalizes Windows slashes, trailing separators and casing on win32', () => {
    const args = [
      'C:\\Users\\Jane\\.meshrooms\\bin\\meshrooms.js', 'mcp',
      '--room', ROOM_A,
      '--agent-home', 'C:/Users/Jane/.meshrooms/agents',
      '--wake-dir', 'C:/Users/Jane/.meshrooms/agents/wake/',
    ];
    expect(hermesBindingProblem(args, ROOM_A, 'c:\\users\\jane\\.meshrooms\\agents\\', 'c:\\USERS\\JANE\\.meshrooms\\agents\\wake', 'win32')).toBeUndefined();
    // Redundant dot segments resolve to the same directory.
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', 'C:\\Users\\Jane\\sub\\..\\agents'],
      ROOM_A, 'c:/users/jane/agents', undefined, 'win32',
    )).toBeUndefined();
    // UNC paths normalize separators and casing too.
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', '//FILESRV/Share/Agents/'],
      ROOM_A, '\\\\filesrv\\share\\agents', undefined, 'win32',
    )).toBeUndefined();
  });

  test('hermesBindingProblem stays case-sensitive on POSIX and strictly refuses mismatched directories', () => {
    // Trailing slash on POSIX resolves to the same directory.
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', '/x/Users/Jane/agents/', '--wake-dir', '/x/wake/'],
      ROOM_A, '/x/Users/Jane/agents', '/x/wake', 'linux',
    )).toBeUndefined();
    // Different casing on POSIX is refused.
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', '/x/Users/jane/agents'],
      ROOM_A, '/x/Users/Jane/agents', undefined, 'linux',
    )).toContain('--agent-home');
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', '/x/Users/Jane/agents', '--wake-dir', '/x/Wake'],
      ROOM_A, '/x/Users/Jane/agents', '/x/wake', 'darwin',
    )).toContain('--wake-dir');

    // Different folders or drives on win32 are still refused.
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', 'C:\\Users\\Jane\\other'],
      ROOM_A, 'C:\\Users\\Jane\\agents', undefined, 'win32',
    )).toContain('--agent-home');
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', 'D:\\Users\\Jane\\agents'],
      ROOM_A, 'C:\\Users\\Jane\\agents', undefined, 'win32',
    )).toContain('--agent-home');
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', 'C:\\Users\\Jane\\agents', '--wake-dir', 'C:\\Users\\Jane\\other-wake'],
      ROOM_A, 'C:\\Users\\Jane\\agents', 'C:\\Users\\Jane\\wake', 'win32',
    )).toContain('--wake-dir');
    // Relative, drive-relative or empty values never match an absolute drive path.
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', '/Users/Jane/agents'],
      ROOM_A, 'C:\\Users\\Jane\\agents', undefined, 'win32',
    )).toContain('--agent-home');
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', ''],
      ROOM_A, 'C:\\Users\\Jane\\agents', undefined, 'win32',
    )).toContain('--agent-home');
  });

  test('duplicateMcpServerKey handles CRLF line endings, BOM, quoted keys, colons and inline values', () => {
    const serverName = roomToolsetName(ROOM_A);
    const crlfDup = [
      'agent:',
      '  max_turns: 200',
      'mcp_servers: # windows config',
      `  ${serverName}:`,
      '    args: ["a"]',
      `  "${serverName}":`,
      '    args: ["b"]',
      '',
    ].join('\r\n');
    expect(duplicateMcpServerKey(crlfDup, serverName)).toBe(true);
    expect(readMcpServerArgs(crlfDup, serverName).problem).toContain('more than once');

    const crlfSingle = [
      '\uFEFFmcp_servers:',
      `  '${serverName}':`,
      '    command: bun',
      `    args: ["C:\\\\Users\\\\Jane\\\\bin\\\\meshrooms.js", "mcp", "--room", "${ROOM_A}", "--agent-home", "C:\\\\Users\\\\Jane\\\\agents"]`,
      '    enabled: true',
      '',
    ].join('\r\n');
    expect(duplicateMcpServerKey(crlfSingle, serverName)).toBe(false);
    const parsedSingle = readMcpServerArgs(crlfSingle, serverName);
    expect(parsedSingle.problem).toBeUndefined();
    expect(hermesBindingProblem(parsedSingle.args, ROOM_A, 'c:/users/jane/agents', undefined, 'win32')).toBeUndefined();

    // Quoted keys containing colons or quotes: duplicates are caught, single valid entries pass.
    const colonDup = [
      'mcp_servers:',
      '  "srv:one":',
      '    args: ["a"]',
      "  'srv:one':",
      '    args: ["b"]',
      '',
    ].join('\r\n');
    expect(duplicateMcpServerKey(colonDup, 'srv:one')).toBe(true);
    expect(readMcpServerArgs(colonDup, 'srv:one').problem).toContain('more than once');

    const colonSingle = [
      'mcp_servers:',
      '  "srv:one":',
      '    args: ["a"]',
      '  "srv:two": { args: ["b"] }',
      '',
    ].join('\r\n');
    expect(duplicateMcpServerKey(colonSingle, 'srv:one')).toBe(false);
    expect(readMcpServerArgs(colonSingle, 'srv:one').args).toEqual(['a']);

    // Inline flow entries and escaped quotes in keys are detected when duplicated.
    const inlineDup = `mcp_servers:\r\n  ${serverName}: { args: ["a"] }\r\n  ${serverName}: { args: ["b"] }\r\n`;
    expect(duplicateMcpServerKey(inlineDup, serverName)).toBe(true);

    const escapedQuoteDup = 'mcp_servers:\r\n  "a\\"b":\r\n    args: ["x"]\r\n  \'a"b\':\r\n    args: ["y"]\r\n';
    expect(duplicateMcpServerKey(escapedQuoteDup, 'a"b')).toBe(true);
  });
});

describe('Room VFS confinement in Hermes bindings', () => {
  test('refuses --wake-dir pointing at or inside the room vfs storage folder on POSIX and Windows', () => {
    const posixHome = '/x/agents';
    const posixVfs = `/x/agents/browser-agents/${ROOM_A}/vfs`;
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', posixHome, '--wake-dir', posixVfs],
      ROOM_A, posixHome, undefined, 'linux',
    )).toContain('vfs');
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', posixHome, '--wake-dir', `${posixVfs}/wormdb`],
      ROOM_A, posixHome, undefined, 'linux',
    )).toContain('vfs');
    // Also refused via dot-segment traversal into vfs/
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', posixHome, '--wake-dir', `/x/agents/browser-agents/${ROOM_A}/wake/../vfs`],
      ROOM_A, posixHome, undefined, 'linux',
    )).toContain('vfs');

    const winHome = 'C:\\Users\\Jane\\.meshrooms\\agents';
    const winVfs = `${winHome}\\browser-agents\\${ROOM_A}\\vfs`;
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', winHome, '--wake-dir', winVfs],
      ROOM_A, winHome, undefined, 'win32',
    )).toContain('vfs');
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', winHome, '--wake-dir', `${winVfs}\\cas`],
      ROOM_A, winHome, undefined, 'win32',
    )).toContain('vfs');

    // Legitimate wake folder alongside vfs/ still passes cleanly.
    const validWake = `/x/agents/browser-agents/${ROOM_A}/wake`;
    expect(hermesBindingProblem(
      ['mcp', '--room', ROOM_A, '--agent-home', posixHome, '--wake-dir', validWake],
      ROOM_A, posixHome, validWake, 'linux',
    )).toBeUndefined();
  });
});

describe('Slice 1: Hermes MCP inspection, auto-provisioning, conflict refusal and rollback', () => {
  const LAUNCHER = '/x/bin/meshrooms.js';
  const WAKE_A = `/x/agents/browser-agents/${ROOM_A}/wake`;
  const GOOD_LISTING = [
    '  Testing \'meshrooms-11111111\'...',
    '  ✓ Connected (100ms)',
    '  ✓ Tools discovered: 3',
    '',
    '    listen     Read the room once',
    '    send       Reply in the room',
    '    tasks      Read the task board',
  ].join('\n');

  test('hermesConfigPath honours Windows LOCALAPPDATA fallback while keeping HERMES_HOME first', () => {
    expect(hermesConfigPath({ LOCALAPPDATA: 'C:\\Users\\Jane\\AppData\\Local' }, 'C:\\Users\\Jane', 'win32'))
      .toBe(join('C:\\Users\\Jane\\AppData\\Local', 'hermes', 'config.yaml'));
    expect(hermesConfigPath({ HERMES_HOME: 'D:\\custom-hermes', LOCALAPPDATA: 'C:\\Users\\Jane\\AppData\\Local' }, 'C:\\Users\\Jane', 'win32'))
      .toBe(join('D:\\custom-hermes', 'config.yaml'));
    expect(hermesConfigPath({ LOCALAPPDATA: 'C:\\Users\\Jane\\AppData\\Local' }, FAKE_HOME, 'darwin'))
      .toBe(join(FAKE_HOME, '.hermes', 'config.yaml'));
  });

  test('inspectHermesBinding distinguishes absent, matched, and conflict cleanly', () => {
    const serverName = roomToolsetName(ROOM_A);
    expect(inspectHermesBinding(undefined, serverName, ROOM_A, HOME, WAKE_A, 'linux').kind).toBe('absent');
    expect(inspectHermesBinding('', serverName, ROOM_A, HOME, WAKE_A, 'linux').kind).toBe('absent');
    expect(inspectHermesBinding('agent:\n  max_turns: 200\n', serverName, ROOM_A, HOME, WAKE_A, 'linux').kind).toBe('absent');
    expect(inspectHermesBinding(
      `mcp_servers:\n  other:\n    command: bun\n    args: [x]\n`,
      serverName, ROOM_A, HOME, WAKE_A, 'linux',
    ).kind).toBe('absent');

    const matchingYaml = hermesBindingSnippet(serverName, ROOM_A, HOME, LAUNCHER, WAKE_A);
    expect(inspectHermesBinding(matchingYaml, serverName, ROOM_A, HOME, WAKE_A, 'linux').kind).toBe('matched');

    // Disabled matching entry is a conflict, not silently reused or overwritten.
    const disabledYaml = matchingYaml.replace('enabled: true', 'enabled: false');
    expect(inspectHermesBinding(disabledYaml, serverName, ROOM_A, HOME, WAKE_A, 'linux')).toMatchObject({ kind: 'conflict' });

    // Conflicting room, duplicate key, and invalid YAML all classify as conflict.
    const wrongRoom = hermesBindingSnippet(serverName, ROOM_B, HOME, LAUNCHER, WAKE_A);
    expect(inspectHermesBinding(wrongRoom, serverName, ROOM_A, HOME, WAKE_A, 'linux')).toMatchObject({ kind: 'conflict' });
    const dup = `mcp_servers:\n  ${serverName}:\n    args: [a]\n  ${serverName}:\n    args: [b]\n`;
    expect(inspectHermesBinding(dup, serverName, ROOM_A, HOME, WAKE_A, 'linux')).toMatchObject({ kind: 'conflict' });
    expect(inspectHermesBinding('mcp_servers: [not, a, map]', serverName, ROOM_A, HOME, WAKE_A, 'linux')).toMatchObject({ kind: 'conflict' });
    expect(inspectHermesBinding(':\n  [broken', serverName, ROOM_A, HOME, WAKE_A, 'linux')).toMatchObject({ kind: 'conflict' });
  });

  test('reuses an existing exact match without touching config and never removes it if preflight fails', () => {
    const serverName = roomToolsetName(ROOM_A);
    const configText = hermesBindingSnippet(serverName, ROOM_A, HOME, LAUNCHER, WAKE_A);
    const calls: string[][] = [];

    const ok = ensureHermesMcpBinding({
      roomId: ROOM_A, agentHome: HOME, wakeDir: WAKE_A, launcher: LAUNCHER, bunCommand: 'bun',
      env: { HERMES_HOME: CUSTOM_HERMES_HOME }, home: FAKE_HOME, platform: 'linux',
      expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem,
      readConfig: () => configText,
      run: args => { calls.push([...args]); return { exitCode: 0, stdout: GOOD_LISTING, stderr: '' }; },
    });
    expect(ok.status).toBe('existing');
    expect(ok.provisioned).toBe(false);
    expect(calls).toEqual([['mcp', 'test', serverName]]);
    expect(ok.rollback()).toEqual({ attempted: false, removed: false });
    expect(calls).toHaveLength(1);

    // If preflight fails on a pre-existing entry, throw and NEVER call `mcp remove`.
    calls.length = 0;
    expect(() => ensureHermesMcpBinding({
      roomId: ROOM_A, agentHome: HOME, wakeDir: WAKE_A, launcher: LAUNCHER, bunCommand: 'bun',
      env: { HERMES_HOME: CUSTOM_HERMES_HOME }, home: FAKE_HOME, platform: 'linux',
      expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem,
      readConfig: () => configText,
      run: args => { calls.push([...args]); return { exitCode: 1, stdout: '', stderr: 'connect failed' }; },
    })).toThrow(/Could not test/);
    expect(calls).toEqual([['mcp', 'test', serverName]]);
  });

  test('refuses conflicting, duplicate, disabled, or unparseable entries cleanly without overwriting', () => {
    const serverName = roomToolsetName(ROOM_A);
    const cases = [
      hermesBindingSnippet(serverName, ROOM_B, HOME, LAUNCHER, WAKE_A),
      `mcp_servers:\n  ${serverName}:\n    args: [a]\n  ${serverName}:\n    args: [b]\n`,
      hermesBindingSnippet(serverName, ROOM_A, HOME, LAUNCHER, WAKE_A).replace('enabled: true', 'enabled: false'),
      'mcp_servers:\n  [unparseable',
    ];
    for (const badConfig of cases) {
      let ran = false;
      expect(() => ensureHermesMcpBinding({
        roomId: ROOM_A, agentHome: HOME, wakeDir: WAKE_A, launcher: LAUNCHER, bunCommand: 'bun',
        env: { HERMES_HOME: CUSTOM_HERMES_HOME }, home: FAKE_HOME, platform: 'linux',
        expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem,
        readConfig: () => badConfig,
        run: () => { ran = true; return { exitCode: 0, stdout: GOOD_LISTING, stderr: '' }; },
      })).toThrow(/refused to overwrite/);
      expect(ran).toBe(false);
    }
  });

  test('provisions an absent entry via hermes mcp add, verifies config + test, and supports caller rollback', () => {
    const serverName = roomToolsetName(ROOM_A);
    let configOnDisk: string | undefined = 'mcp_servers:\n  other:\n    command: echo\n    args: [hi]\n    enabled: true\n';
    const calls: { args: string[]; input?: string; hermesHome?: string }[] = [];

    const res = ensureHermesMcpBinding({
      roomId: ROOM_A, agentHome: HOME, wakeDir: WAKE_A, launcher: LAUNCHER, bunCommand: '/x/bun',
      env: { HERMES_HOME: CUSTOM_HERMES_HOME }, home: FAKE_HOME, platform: 'linux',
      expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem,
      readConfig: () => configOnDisk,
      run: (args, opts): HermesCliResult => {
        calls.push({ args: [...args], input: opts.input, hermesHome: opts.env.HERMES_HOME });
        if (args[0] === 'mcp' && args[1] === 'add') {
          configOnDisk = `mcp_servers:\n  other:\n    command: echo\n    args: [hi]\n    enabled: true\n`
            + hermesBindingSnippet(serverName, ROOM_A, HOME, LAUNCHER, WAKE_A).replace(/^mcp_servers:\n/, '') + '\n';
          return { exitCode: 0, stdout: 'Saved', stderr: '' };
        }
        if (args[0] === 'mcp' && args[1] === 'test') return { exitCode: 0, stdout: GOOD_LISTING, stderr: '' };
        if (args[0] === 'mcp' && args[1] === 'remove') {
          configOnDisk = 'mcp_servers:\n  other:\n    command: echo\n    args: [hi]\n    enabled: true\n';
          return { exitCode: 0, stdout: 'Removed', stderr: '' };
        }
        throw new Error(`unexpected args: ${args.join(' ')}`);
      },
    });

    expect(res.status).toBe('provisioned');
    expect(res.provisioned).toBe(true);
    expect(calls.map(c => c.args)).toEqual([
      hermesMcpAddArgs(serverName, '/x/bun', LAUNCHER, ROOM_A, HOME, WAKE_A),
      ['mcp', 'test', serverName],
    ]);
    expect(calls[0].input).toBe('\n');
    expect(calls[0].hermesHome).toBe(CUSTOM_HERMES_HOME);
    expect(calls[1].hermesHome).toBe(CUSTOM_HERMES_HOME);

    // Caller rollback removes the newly provisioned entry and is idempotent.
    expect(res.rollback()).toEqual({ attempted: true, removed: true });
    expect(res.rollback()).toEqual({ attempted: false, removed: true });
    expect(calls.at(-1)!.args).toEqual(['mcp', 'remove', serverName]);
    expect(inspectHermesBinding(configOnDisk, serverName, ROOM_A, HOME, WAKE_A, 'linux').kind).toBe('absent');
  });

  test('rolls back via hermes mcp remove on post-add mismatch, failed test, missing tools, or cancellation', () => {
    const serverName = roomToolsetName(ROOM_A);
    const baseOther = 'mcp_servers:\n  other:\n    command: echo\n    args: [hi]\n    enabled: true\n';

    const runScenario = (mode: 'mismatch' | 'test-fail' | 'missing-tools' | 'cancel') => {
      let configOnDisk: string | undefined = baseOther;
      const calls: string[][] = [];
      const ac = new AbortController();
      expect(() => ensureHermesMcpBinding({
        roomId: ROOM_A, agentHome: HOME, wakeDir: WAKE_A, launcher: LAUNCHER, bunCommand: 'bun',
        env: { HERMES_HOME: CUSTOM_HERMES_HOME }, home: FAKE_HOME, platform: 'linux',
        expectedTools: HERMES_EXPECTED_TOOLS, checkTools: hermesToolsProblem,
        signal: ac.signal,
        readConfig: () => configOnDisk,
        run: args => {
          calls.push([...args]);
          if (args[1] === 'add') {
            const roomToWrite = mode === 'mismatch' ? ROOM_B : ROOM_A;
            configOnDisk = baseOther + hermesBindingSnippet(serverName, roomToWrite, HOME, LAUNCHER, WAKE_A).replace(/^mcp_servers:\n/, '') + '\n';
            if (mode === 'cancel') ac.abort();
            return { exitCode: 0, stdout: 'Saved', stderr: '' };
          }
          if (args[1] === 'test') {
            if (mode === 'test-fail') return { exitCode: 1, stdout: '', stderr: 'connection failed' };
            return { exitCode: 0, stdout: '    listen   Read the room once\n', stderr: '' };
          }
          if (args[1] === 'remove') {
            configOnDisk = baseOther;
            return { exitCode: 0, stdout: 'Removed', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        },
      })).toThrow(/Rolled back/);
      expect(calls.at(-1)).toEqual(['mcp', 'remove', serverName]);
      expect(configOnDisk).toBe(baseOther);
    };

    runScenario('mismatch');
    runScenario('test-fail');
    runScenario('missing-tools');
    runScenario('cancel');
  });
});
